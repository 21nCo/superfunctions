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
  private executing = new Set<Promise<void>>();

  private execute(mutation: PendingMutation): Promise<void> {
    const task = Promise.resolve().then(() => mutation.executor(mutation.mutation));
    this.executing.add(task);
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
      void this.flush(key).catch(() => {});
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
          this.pending.delete(key);
          void this.execute(item).catch(() => {});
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
    if (key === undefined) {
      return;
    }
    
    const pending = this.pending.get(key);
    if (!pending) {
      return; // Nothing to flush
    }
    
    // Clear the timer and remove from pending
    clearTimeout(pending.timer);
    this.pending.delete(key);
    
    await this.execute(pending);
  }

  /**
   * Flush all pending debounced mutations immediately.
   *
   * @returns Promise that resolves when all mutations complete
   */
  async flushAll(): Promise<void> {
    const entries = Array.from(this.pending.entries());
    this.pending.clear();
    
    // Clear all timers first
    for (const [, pending] of entries) {
      clearTimeout(pending.timer);
    }
    
    for (const [, pending] of entries) void this.execute(pending).catch(() => {});
    await Promise.allSettled(this.executing);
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
