/** A client and the resources owned by one managed generation. */
export interface ManagedDatafnClientAdapter<Client> {
  readonly client: Client;
  /**
   * Optional foreground catch-up, for example by calling client.sync.reconcileNow().
   * Use the generation signal to cancel work or discard stale results before
   * publishing them. Retirement preparation must account for any reconcile
   * work that still uses the adapter's resources after the signal is aborted.
   */
  reconcile?(signal: AbortSignal): void | Promise<void>;
  /**
   * Quiesce writes, wait for admitted work, and either drain pending writes or
   * leave them recoverable in durable storage for this identity. Throw if that
   * cannot be confirmed. The manager keeps the adapter for a retry in that case,
   * so this method must be safe to call again after a failure.
   */
  prepareToRetire(): void | Promise<void>;
  /** Release resources without clearing durable pending writes. Called at most once. */
  dispose(): void | Promise<void>;
}

export interface ManagedDatafnClientOptions<Context, Client> {
  /** Pass a document or a document-like event source for automatic catch-up. */
  visibilitySource?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  /**
   * Create a fresh adapter for an immutable, trusted host context. The host
   * supplies identity, authorization, namespace, storage and transport policy.
   * Use the signal to cancel preparation or ignore stale results, while keeping
   * retirement possible after abort. Clean up any partially created resources
   * if this method rejects before handing ownership to the manager.
   */
  create(
    context: Context,
    signal: AbortSignal,
  ): ManagedDatafnClientAdapter<Client> | Promise<ManagedDatafnClientAdapter<Client>>;
}

export interface ManagedDatafnClientGeneration<Client> {
  readonly client: Client;
  /** Check before starting client work and again before using an asynchronous result. */
  readonly signal: AbortSignal;
}

export interface ManagedDatafnClient<Context, Client> {
  /** Undefined during a transition, after a failed transition, and after disposal. */
  getCurrent(): ManagedDatafnClientGeneration<Client> | undefined;
  /** Observe changes to getCurrent(). Read it inside the listener for the latest value. */
  subscribe(listener: () => void): () => void;
  /**
   * Fence the current generation immediately and serialize retirement and creation.
   * If a successful request is superseded before its promise settles, it
   * fulfills with undefined. Check the generation signal before using a
   * fulfilled result because a later request may have revoked it.
   * Pass null to retire the current client without creating another.
   * Failed retirement preparation can be retried. If adapter teardown fails,
   * later transitions cannot start another client on this manager.
   */
  transition(context: Context | null): Promise<ManagedDatafnClientGeneration<Client> | undefined>;
  /**
   * Catch up the active generation. Overlapping calls share one attempt.
   * Fulfills with undefined when reconcile is unavailable or superseded.
   * Check the returned generation's signal before using it.
   */
  foreground(): Promise<ManagedDatafnClientGeneration<Client> | undefined>;
  /**
   * Fence immediately and retire through the same queue. A preparation failure
   * or visibility listener removal failure can be retried with dispose().
   * A failed adapter teardown is reported without retrying it.
   */
  dispose(): Promise<void>;
}

/**
 * Manage one client generation at a time for a host-selected identity and mode.
 * The host authorizes the context, selects the storage namespace, and provides
 * an adapter that drains or durably preserves its writes during retirement.
 */
export function createManagedDatafnClient<Context, Client>(
  options: ManagedDatafnClientOptions<Context, Client>,
): ManagedDatafnClient<Context, Client> {
  let current: ManagedDatafnClientGeneration<Client> | undefined;
  let requested: AbortController | undefined;
  let owned: { adapter: ManagedDatafnClientAdapter<Client>; teardown?: Promise<void> } | undefined;
  let queue = Promise.resolve();
  let disposeRequested = false;
  let disposal: Promise<void> | undefined;
  let catchingUp: Promise<ManagedDatafnClientGeneration<Client> | undefined> | undefined;
  const listeners = new Set<() => void>();
  const visibility = options.visibilitySource;
  let visibilityToDetach = visibility;

  function enqueue<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = queue.then(work);
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function retire(): Promise<void> {
    if (!owned) return;
    const retiring = owned;
    if (!retiring.teardown) {
      await retiring.adapter.prepareToRetire();
      retiring.teardown = Promise.resolve().then(() => retiring.adapter.dispose());
    }
    await retiring.teardown;
    owned = undefined;
  }

  function reportError(message: string, error: unknown) {
    try {
      console.error(message, error);
    } catch {
      // A failing logger must not interrupt lifecycle work.
    }
  }

  function reportListenerError(error: unknown) {
    reportError("[datafn] Managed client listener failed:", error);
  }

  function notify() {
    const notified = current;
    for (const listener of [...listeners]) {
      // A reentrant fence has already notified listeners of the withdrawal.
      if (current !== notified) break;
      if (!listeners.has(listener)) continue;
      try {
        void Promise.resolve(listener()).catch(reportListenerError);
      } catch (error) {
        reportListenerError(error);
      }
    }
  }

  function fence(previous: AbortController | undefined) {
    const hadCurrent = current !== undefined;
    current = undefined;
    catchingUp = undefined;
    previous?.abort();
    if (hadCurrent) notify();
  }

  function foreground(): Promise<ManagedDatafnClientGeneration<Client> | undefined> {
    const generation = current;
    const adapter = owned?.adapter;
    if (!generation || !adapter) return Promise.resolve(undefined);
    if (catchingUp) return catchingUp;

    // Register the attempt before invoking host code, which can reenter the manager.
    const attempt = Promise.resolve().then(async () => {
      if (generation !== current) return undefined;
      const reconcile = adapter.reconcile;
      if (!reconcile || generation !== current) return undefined;
      await reconcile.call(adapter, generation.signal);
      return generation;
    }).then(
      (result) => {
        if (generation !== current) return undefined;
        catchingUp = undefined;
        return result;
      },
      (error: unknown) => {
        if (generation !== current) return undefined;
        catchingUp = undefined;
        throw error;
      },
    );
    catchingUp = attempt;
    return attempt;
  }

  function onVisibilityChange() {
    if (visibility?.visibilityState !== "visible" || !current || catchingUp) return;
    const generation = current;
    void foreground().catch((error: unknown) => {
      if (generation === current) reportError("[datafn] Managed client foreground catch-up failed:", error);
    });
  }

  visibility?.addEventListener("visibilitychange", onVisibilityChange);

  return {
    getCurrent: () => current,
    subscribe(listener) {
      if (!disposeRequested) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    transition(context) {
      if (disposeRequested) {
        return Promise.reject(new Error("Managed DataFn client is disposed"));
      }

      const previous = requested;
      const request = new AbortController();
      requested = request;

      // Enqueue before notifying listeners, which may request another transition.
      const result = enqueue(async () => {
        if (request.signal.aborted) return undefined;
        await retire();
        if (request.signal.aborted || context === null) return undefined;

        let adapter: ManagedDatafnClientAdapter<Client>;
        try {
          adapter = await options.create(context, request.signal);
        } catch (error) {
          request.abort();
          throw error;
        }
        owned = { adapter };
        if (!request.signal.aborted) {
          let client: Client;
          try {
            client = adapter.client;
          } catch (error) {
            request.abort();
            await retire();
            throw error;
          }
          // Reading the client can invoke host code and supersede this request.
          if (!request.signal.aborted) {
            const generation = Object.freeze({ client, signal: request.signal });
            current = generation;
            notify();
            return generation;
          }
        }

        await retire();
        return undefined;
      });
      fence(previous);
      return result.then((generation) => request.signal.aborted ? undefined : generation);
    },
    foreground,
    dispose() {
      if (disposal) return disposal;
      disposeRequested = true;
      const previous = requested;
      requested = undefined;
      disposal = enqueue(async () => {
        // An abort handler can request disposal before the outer fence notifies.
        listeners.clear();
        let removalFailure: { error: unknown } | undefined;
        try {
          if (visibilityToDetach) {
            visibilityToDetach.removeEventListener("visibilitychange", onVisibilityChange);
            visibilityToDetach = undefined;
          }
        } catch (error) {
          removalFailure = { error };
        }
        try {
          await retire();
        } catch (error) {
          if (removalFailure) {
            throw new AggregateError([removalFailure.error, error], "Managed DataFn client disposal failed");
          }
          throw error;
        }
        if (removalFailure) throw removalFailure.error;
      }).catch((error: unknown) => {
        // Allow pending cleanup to retry. Once teardown starts its outcome is final.
        if (visibilityToDetach || !owned?.teardown) disposal = undefined;
        throw error;
      });
      fence(previous);
      return disposal;
    },
  };
}
