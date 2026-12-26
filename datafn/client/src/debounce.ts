import type { DatafnRemoteAdapter } from "./client.js";
import { unwrapRemoteSuccess } from "./remote/unwrap.js";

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

export type DirectWrite = { kind: "mutation" | "transact"; payload: unknown };
type CompleteSave = (payload: unknown, reply: Promise<unknown>) => Promise<unknown>;
export type DispatchDirectWrite = (
  write: DirectWrite, complete?: CompleteSave, eventPayload?: unknown,
) => Promise<unknown>;

export function hasDebounceKey(payload: unknown): boolean {
  const key = (payload as DfqlMutation | null)?.debounceKey;
  return typeof key === "string" && key.length > 0;
}

function recordObject(value: unknown): value is Record<string, unknown> {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}

function editable(payload: unknown): payload is DfqlMutation {
  return recordObject(payload) && payload.operation === "merge" && hasDebounceKey(payload) &&
    typeof payload.id === "string" && typeof payload.resource === "string" &&
    recordObject(payload.record) && payload.if === undefined &&
    payload.clientId === undefined && payload.mutationId === undefined;
}

function canJoin(a: unknown, b: unknown): boolean {
  return editable(a) && editable(b) && [...Object.keys(a), ...Object.keys(b)].every(
    (key) => key === "record" || Object.is(a[key], b[key]),
  );
}

function mergeEditRecords(earlier: unknown, later: unknown): DfqlMutation {
  const edit = earlier as DfqlMutation;
  const changes = Object.entries((later as DfqlMutation).record!).filter(([, value]) => value !== undefined);
  return { ...edit, record: { ...edit.record, ...Object.fromEntries(changes) } };
}

type DirectJob = {
  original: unknown;
  write?: DirectWrite;
  preparedAt?: number;
  due?: number;
  eventPayload?: unknown;
  complete?: CompleteSave;
  finish?: ((reply: Promise<unknown>) => void)[];
  failed?: boolean;
};

export class DirectWriteQueue {
  private jobs: DirectJob[] = [];
  private calls = new Set<Promise<unknown>>();
  private active = 0;
  private ordered = false;
  private flushing = 0;
  private closingPage = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly remote: DatafnRemoteAdapter) {}

  sendDirectWrite(write: DirectWrite, keepalive = false): Promise<unknown> {
    const send = keepalive && this.remote[`${write.kind}Keepalive`];
    if (send) return send.call(this.remote, write.payload);
    return this.remote[write.kind](write.payload);
  }

  run<T>(original: unknown, work: (dispatch: DispatchDirectWrite) => Promise<T>): Promise<T> {
    const edit = editable(original) ? { ...original } : undefined;
    const job: DirectJob | undefined = this.ordered || this.flushing || edit ? { original: edit } : undefined;
    if (job) {
      this.ordered = true;
      this.jobs.push(job);
      this.advance();
    }

    const call = work((write, complete, eventPayload = write.payload) => {
      if (!job) {
        const reply = this.send(write);
        return complete ? complete(eventPayload, reply) : reply;
      }
      job.write = write;
      job.eventPayload = eventPayload;
      job.complete = complete;
      if (edit && editable(write.payload)) {
        const ms = write.payload.debounceMs;
        job.preparedAt = Date.now();
        job.due = job.preparedAt + (typeof ms === "number" && Number.isFinite(ms) ? Math.max(1, ms) : 1500);
      }
      return new Promise((resolve, reject) => {
        job.finish = [(reply) => void reply.then(resolve, reject)];
        this.advance();
      });
    });
    this.calls.add(call);
    const settled = () => {
      this.calls.delete(call);
      if (job && !job.write) {
        job.failed = true;
        this.advance();
      }
    };
    void call.then(settled, settled);
    return call;
  }

  async flush(): Promise<void> {
    this.flushing++;
    try {
      this.advance();
      while (this.calls.size) await Promise.allSettled(this.calls);
    } finally {
      this.flushing--;
    }
  }

  pageHide(): void {
    if (!this.jobs.length) return;
    this.closingPage = true;
    this.advance();
  }

  private async send(write: DirectWrite, keepalive = false): Promise<unknown> {
    this.active++;
    try {
      return await this.sendDirectWrite(write, keepalive);
    } finally {
      this.active--;
      this.advance();
    }
  }

  private advance(): void {
    if (this.active && (!this.closingPage || this.remote.mutationKeepalive)) return;
    clearTimeout(this.timer);
    while (this.jobs[0]?.failed) this.jobs.shift();
    const first = this.jobs[0];
    if (!first) {
      this.ordered = this.closingPage = false;
      return;
    }
    if (!first.write) return;

    while (first.due !== undefined) {
      const next = this.jobs[1];
      if (!next?.write || next.due === undefined || next.preparedAt! > first.due ||
          !canJoin(first.original, next.original) ||
          !canJoin(first.write.payload, next.write.payload)) break;
      first.write.payload = mergeEditRecords(first.write.payload, next.write.payload);
      first.eventPayload = mergeEditRecords(first.eventPayload, next.eventPayload);
      first.finish!.push(...next.finish!);
      first.due = next.due;
      this.jobs.splice(1, 1);
    }

    const next = this.jobs[1];
    const wait = (first.due ?? 0) - Date.now();
    const preparingMatch = next && !next.write && !next.failed && canJoin(first.original, next.original);
    if (first.due !== undefined && this.flushing && preparingMatch) return;
    if (wait > 0 && !this.flushing && !this.closingPage && (!next || preparingMatch)) {
      this.timer = setTimeout(() => this.advance(), wait);
      return;
    }
    if (this.closingPage) return this.sendClosingWrites();
    this.jobs.shift();
    this.complete(first, this.send(first.write));
  }

  private complete(job: DirectJob, reply: Promise<unknown>): void {
    const result = job.complete?.(job.eventPayload, reply) ?? reply;
    for (const finish of job.finish!) finish(result);
  }

  private sendClosingWrites(): void {
    for (let job = this.jobs[0]; job?.write; job = this.jobs[0]) {
      const batchable = (entry: DirectJob) => entry.write?.kind === "mutation" &&
        recordObject(entry.write.payload) &&
        (entry.write.payload.operation !== "merge" || recordObject(entry.write.payload.record));
      if (!this.remote.mutationKeepalive || !batchable(job)) {
        this.jobs.shift();
        this.complete(job, this.send(job.write, true));
        continue;
      }
      const jobs = [];
      while (this.jobs[0] && batchable(this.jobs[0])) jobs.push(this.jobs.shift()!);
      const reply = this.send({ kind: "mutation", payload: jobs.map((entry) => entry.write!.payload) }, true).then((raw) => {
        const results = unwrapRemoteSuccess<unknown[]>(raw);
        if (!Array.isArray(results) || results.length !== jobs.length) throw new Error("Incomplete mutation batch response");
        return results;
      });
      jobs.forEach((entry, index) => this.complete(entry, reply.then((results) => ({ ok: true, result: results[index] }))));
    }
  }
}
