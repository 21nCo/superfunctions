/**
 * DebouncerMap for per-record-key mutation debouncing (DEB-001)
 *
 * Coalesces rapid mutations with the same debounceKey within a debounce window.
 * Debounce eligibility is selected by the mutation executor.
 */

export interface DfqlMutation {
  resource: string;
  operation: string;
  id: string;
  record?: Record<string, unknown>;
  relations?: Record<string, unknown>;
  mutationId?: string;
  clientId?: string;
  debounceKey?: string;
  debounceMs?: number;
  [key: string]: unknown;
}

interface PendingMutation {
  timer: ReturnType<typeof setTimeout>;
  due: number;
  mutation: DfqlMutation;
  executor: (m: DfqlMutation) => Promise<void>;
  resolve: (value: void) => void;
  reject: (error: unknown) => void;
}

export class DebouncerMap {
  private pending = new Map<string, PendingMutation>();
  private executing = new Map<Promise<void>, string>();
  private pendingWork = Promise.resolve();

  withPending<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.pendingWork.then(work);
    this.pendingWork = operation.then(() => {}, () => {});
    return operation;
  }

  private execute(key: string, mutation: PendingMutation): Promise<void> {
    const task = Promise.resolve().then(() => mutation.executor(mutation.mutation));
    this.executing.set(task, key);
    void task.then(
      () => { this.executing.delete(task); mutation.resolve(); },
      (error) => { this.executing.delete(task); mutation.reject(error); },
    );
    return task;
  }

  mergeMutation(
    existingMutation: DfqlMutation,
    nextMutation: DfqlMutation,
  ): DfqlMutation {
    const record = nextMutation.record
      ? { ...(existingMutation.record ?? {}), ...nextMutation.record }
      : existingMutation.record;
    const relations = nextMutation.relations
      ? { ...(existingMutation.relations ?? {}), ...nextMutation.relations }
      : existingMutation.relations;

    return {
      ...existingMutation,
      ...nextMutation,
      record,
      relations,
      mutationId: existingMutation.mutationId,
    };
  }

  pendingMutation(key: string, now: number): DfqlMutation | undefined {
    const pending = this.pending.get(key);
    if (pending && pending.due <= now) {
      void this.flushPending(key).catch(() => {});
      return undefined;
    }
    return pending?.mutation;
  }

  /**
   * Set a debounced mutation.
   * If a mutation with the same key is already pending, merge the records and reset the timer.
   *
   * @param key - Debounce key (typically record ID)
   * @param mutation - The mutation to debounce
   * @param delayMs - Debounce delay in milliseconds
   * @param executor - Async function to execute the mutation after debounce
   * @returns Promise that resolves when the mutation is executed
   */
  set(
    key: string,
    mutation: DfqlMutation,
    delayMs: number,
    executor: (m: DfqlMutation) => Promise<void>,
  ): Promise<void> {
    // If key already pending, clear existing timer and merge records
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);

      // REL-004: Resolve the old caller's Promise before replacing.
      // Data was merged into the new mutation, so the original caller's mutation is not lost.
      existing.resolve();
      existing.mutation = this.mergeMutation(existing.mutation, mutation);
    }

    return new Promise<void>((resolve, reject) => {
      const item: PendingMutation = {
        mutation: existing?.mutation ?? mutation,
        due: Date.now() + Math.max(1, delayMs),
        executor,
        resolve,
        reject,
        timer: setTimeout(() => {
          void this.withPending(async () => {
            if (this.pending.get(key) === item) void this.startFlush(key)?.catch(() => {});
          }).catch(() => {});
        }, delayMs),
      };
      this.pending.set(key, item);
    });
  }

  /**
   * Flush a specific debounced mutation immediately.
   *
   * @param key - The debounce key to flush. If undefined, does nothing.
   * @returns Promise that resolves when the flushed mutation completes
   */
  async flush(key?: string): Promise<void> {
    if (key === undefined) return;
    // The executors run outside the queue: one may write again and must
    // find the queue free.
    const tasks = await this.withPending(async () => {
      const prior = [...this.executing].filter(([, executingKey]) => executingKey === key).map(([task]) => task);
      const started = this.startFlush(key);
      return started ? [...prior, started] : prior;
    });
    await Promise.all(tasks);
  }

  async flushPending(key: string): Promise<void> {
    await this.startFlush(key);
  }

  /** Takes the pending edit for `key` and starts publishing it. */
  private startFlush(key: string): Promise<void> | undefined {
    const pending = this.pending.get(key);
    if (!pending) return undefined;
    clearTimeout(pending.timer);
    this.pending.delete(key);
    return this.execute(key, pending);
  }

  /**
   * Flush all pending debounced mutations immediately.
   *
   * @returns Promise that resolves when all mutations complete
   */
  async flushAll(): Promise<void> {
    const tasks = await this.withPending(async () => {
      for (const key of [...this.pending.keys()]) void this.startFlush(key)?.catch(() => {});
      return [...this.executing.keys()];
    });
    await Promise.allSettled(tasks);
  }

  /** Drops pending edits without publishing them, for a client whose storage was cleared. */
  discard(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("The debounced edit was discarded"));
    }
    this.pending.clear();
  }

  /**
   * Destroy the debouncer, clearing all timers without executing.
   * Used for cleanup when the client is torn down abruptly.
   */
  destroy(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
    }
    this.pending.clear();
  }
}
