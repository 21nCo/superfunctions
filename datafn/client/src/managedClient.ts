/** A client and the resources owned by one managed generation. */
export interface ManagedDatafnClientAdapter<Client> {
  readonly client: Client;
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
   * Fence immediately and retire through the same queue. A preparation failure
   * can be retried with dispose(); a failed teardown is reported without retrying it.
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
  const listeners = new Set<() => void>();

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

  function reportListenerError(error: unknown) {
    try {
      console.error("[datafn] Managed client listener failed:", error);
    } catch {
      // A failing logger must not interrupt notification or reject the error handler.
    }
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
    previous?.abort();
    if (hadCurrent) notify();
  }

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
    dispose() {
      if (disposal) return disposal;
      disposeRequested = true;
      const previous = requested;
      requested = undefined;
      disposal = enqueue(() => {
        // An abort handler can request disposal before the outer fence notifies.
        listeners.clear();
        return retire();
      }).catch((error: unknown) => {
        // Allow retrying preparation. Once teardown starts its outcome is final.
        if (!owned?.teardown) disposal = undefined;
        throw error;
      });
      fence(previous);
      return disposal;
    },
  };
}
