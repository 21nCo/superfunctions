import { KV_RESOURCE_NAME, parseDatafnRequest } from "@datafn/core";
import { snapshotReadPayload } from "./remote/rate-limit-retry.js";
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
export type DispatchDirectWrite = ((
  write: DirectWrite, complete?: CompleteSave, eventPayload?: unknown, retries?: Promise<void>,
) => Promise<unknown>) & { preparing(active: boolean): void };

export function hasDebounceKey(payload: unknown): boolean {
  const key = (payload as DfqlMutation | null)?.debounceKey;
  return typeof key === "string" && key.length > 0;
}

function recordObject(value: unknown): value is Record<string, unknown> {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}

function editable(payload: unknown): payload is DfqlMutation {
  return recordObject(payload) && payload.operation === "merge" && hasDebounceKey(payload) &&
    typeof payload.id === "string" && typeof payload.resource === "string" && payload.resource !== KV_RESOURCE_NAME &&
    recordObject(payload.record) && payload.if === undefined &&
    payload.clientId === undefined && payload.mutationId === undefined;
}

function canJoin(a: unknown, b: unknown): boolean {
  try {
    return editable(a) && editable(b) && [...Object.keys(a), ...Object.keys(b)].every(
      (key) => key === "record" || Object.is(a[key], b[key]) ||
        (typeof a[key] === "object" && typeof b[key] === "object" && JSON.stringify(a[key]) === JSON.stringify(b[key])),
    );
  } catch { return false; }
}
function mergeEditRecords(earlier: unknown, later: unknown): DfqlMutation {
  const edit = earlier as DfqlMutation;
  const changes = Object.entries((later as DfqlMutation).record!).filter(([, value]) => value !== undefined);
  return { ...edit, record: { ...edit.record, ...Object.fromEntries(changes) } };
}

const maxBatchSize = 500;
const singleErrorCodes = ["CONFLICT", "NOT_FOUND", "DFQL_INVALID", "RELATION_RESTRICTED"];
function namesSameRecord(left: unknown, right: unknown): boolean {
  const writes = (input: unknown): DfqlMutation[] => {
    const steps = (input as { steps?: { mutation?: DfqlMutation; query?: DfqlMutation }[] } | null)?.steps;
    return (Array.isArray(steps) ? steps.map((step) => step?.mutation ?? step?.query ?? step) : Array.isArray(input) ? input : [input]) as DfqlMutation[];
  };
  const id = (write: DfqlMutation) => write.id ?? (write.filters as { id?: unknown } | undefined)?.id;
  const targets = (write: DfqlMutation) => [write.targetId, ...Object.values(write.relations ?? {}).flat()]
    .map((item) => typeof item === "string" ? item : (item as { $ref?: string } | null)?.$ref).filter(Boolean);
  return writes(left).some((a) => a && writes(right).some((b) => b &&
    ((a.resource === b.resource && (id(a) === id(b) || !a.operation && typeof id(a) !== "string" || !b.operation && typeof id(b) !== "string")) ||
      targets(a).includes(id(b) as string) || targets(b).some((target) => target === id(a) || targets(a).includes(target)))));
}
type DirectJob = {
  sequence: number;
  preparing: boolean;
  original: unknown;
  write?: DirectWrite;
  preparedAt?: number;
  due?: number;
  eventPayload?: unknown;
  complete?: CompleteSave;
  retries?: Promise<void>;
  finish?: ((reply: Promise<unknown>) => void)[];
};

export class DirectWriteQueue {
  private jobs: DirectJob[] = [];
  private drains: { resolve: () => void; includeHooks: boolean }[] = [];
  private sequence = 0;
  private flushThrough = 0;
  private active = 0;
  private ordered = false;
  private pageState?: "hidden" | "closing";
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly remote: DatafnRemoteAdapter) {}

  sendDirectWrite(write: DirectWrite, keepalive = false): Promise<unknown> {
    return keepalive && this.remote.sendKeepalive
      ? this.remote.sendKeepalive(write.payload, write.kind) : this.remote[write.kind](write.payload);
  }

  run<T>(original: unknown, work: (dispatch: DispatchDirectWrite) => Promise<T>): Promise<T> {
    const sequence = ++this.sequence;
    const job: DirectJob | undefined = this.ordered || this.drains.length || editable(original)
      ? { original: recordObject(original) ? { ...original } : original, sequence, preparing: false } : undefined;
    if (job) {
      this.jobs.push(job);
      this.ordered = true;
      this.advance();
    }
    const dispatch = (write: DirectWrite, complete?: CompleteSave, eventPayload = write.payload, retries?: Promise<void>) => {
      if (!job) {
        const reply = this.send(write, false, retries);
        return complete?.(eventPayload, reply) ?? reply;
      }
      job.eventPayload = snapshotReadPayload(eventPayload);
      job.write = { ...write, payload: snapshotReadPayload(write.payload) };
      job.complete = complete;
      job.retries = retries;
      if (editable(job.original) && editable(write.payload)) {
        const ms = write.payload.debounceMs;
        job.preparedAt = Date.now();
        job.due = job.preparedAt + (typeof ms === "number" && Number.isFinite(ms) ? Math.max(1, ms) : 1500);
      }
      return new Promise<unknown>((resolve, reject) => {
        job.finish = [(reply) => void reply.then(resolve, reject)];
        this.advance();
      });
    };
    return work(Object.assign(dispatch, { preparing: (active: boolean) => { if (job) { job.preparing = active; if (active && this.drains.length) this.advance(); } } })).finally(() => {
      if (job && !job.write) {
        this.jobs.splice(this.jobs.indexOf(job), 1);
        this.advance();
      }
    });
  }

  flush(includeHooks = false): Promise<void> {
    this.flushThrough = this.sequence;
    return new Promise((resolve) => { this.drains.push({ resolve, includeHooks }); this.advance(); });
  }

  pageChanged(state?: "hidden" | "closing"): void {
    this.pageState = this.jobs.length ? state : undefined;
    this.advance();
  }
  private async send(write: DirectWrite, keepalive = false, retries = Promise.resolve()): Promise<unknown> {
    this.active++;
    try { return await this.sendDirectWrite(write, keepalive); }
    finally { void retries.then(() => { this.active--; this.advance(); }); }
  }

  private advance(): void {
    if (this.active) return;
    clearTimeout(this.timer);
    if (!this.jobs.length) { this.ordered = false; this.pageState = undefined; }
    const index = this.jobs.findIndex((job, i) => job.write && this.jobs.slice(0, i).every((earlier) =>
      (earlier.write || earlier.preparing) &&
      !namesSameRecord(earlier.write?.payload ?? earlier.original, job.write?.payload),
    ));
    const first = this.jobs[index];
    if (!first?.write) {
      this.drains = this.drains.filter(({ resolve, includeHooks }) => {
        if (this.jobs.length && (includeHooks || !this.jobs.some((job) => job.preparing))) return true;
        resolve();
        return false;
      });
      return;
    }
    const force = first.sequence <= this.flushThrough;
    while (first.due !== undefined) {
      const next = this.jobs[index + 1];
      if (!next?.write || next.due === undefined || next.preparedAt! > first.due ||
          next.sequence !== first.sequence + 1 || !canJoin(first.original, next.original) ||
          !canJoin(first.write.payload, next.write.payload)) break;
      first.write.payload = mergeEditRecords(first.write.payload, next.write.payload);
      first.eventPayload = mergeEditRecords(first.eventPayload, next.eventPayload);
      first.finish!.push(...next.finish!);
      first.due = next.due;
      first.sequence = next.sequence;
      this.jobs.splice(index + 1, 1);
    }

    const next = this.jobs[index + 1];
    const wait = (first.due ?? 0) - Date.now();
    const preparingMatch = next && !next.write &&
      next.sequence === first.sequence + 1 && canJoin(first.original, next.original);
    if (first.due !== undefined && this.drains.length && preparingMatch && !next?.preparing) return;
    if (wait > 0 && !force && !this.drains.length && !this.pageState && (!next || preparingMatch)) {
      this.timer = setTimeout(() => this.advance(), wait);
      return;
    }
    if (this.pageState === "closing" && index === 0 && this.remote.sendKeepalive) return this.sendClosingWrites();
    this.jobs.splice(index, 1);
    this.complete(first, this.send(first.write, !!this.pageState, first.retries));
  }
  private complete(job: DirectJob, reply: Promise<unknown>): void {
    const result = job.complete?.(job.eventPayload, reply) ?? reply;
    for (const finish of job.finish!) finish(result);
  }
  private sendClosingWrites(): void {
    const batchable = (entry?: DirectJob) => entry?.write?.kind === "mutation" &&
      recordObject(entry.write.payload) && parseDatafnRequest("mutation", entry.write.payload).ok &&
      (!["insert", "merge", "replace"].includes(String(entry.write.payload.operation)) || recordObject(entry.write.payload.record));
    for (let job = this.jobs[0]; job?.write; job = this.jobs[0]) {
      const barrier = job.write.kind === "mutation" && !batchable(job);
      if (barrier && this.active) return;
      if (!batchable(job) || !batchable(this.jobs[1])) {
        this.jobs.shift();
        this.complete(job, this.send(job.write, true, job.retries));
        if (barrier) return;
        continue;
      }
      const jobs = [];
      while (batchable(this.jobs[0]) && jobs.length < maxBatchSize) jobs.push(this.jobs.shift()!);
      const reply = this.send({ kind: "mutation", payload: jobs.map((entry) => entry.write!.payload) }, true)
        .then((raw) => unwrapRemoteSuccess<{ ok: boolean; errors?: { code: string; message: string; path: string; retryable?: boolean }[] }[]>(raw));
      jobs.forEach((entry, index) => this.complete(entry, reply.then((results) => {
        const result = Array.isArray(results) && results.length === jobs.length && results[index];
        if (!result) throw new Error("Incomplete mutation batch response");
        const error = !result.ok && result.errors?.[0];
        return error && singleErrorCodes.includes(error.code)
          ? { ok: false, error: { code: error.code, message: error.message, details: { path: error.path, retryable: error.retryable } } }
          : { ok: true, result };
      })));
      if (jobs.length === maxBatchSize) return;
    }
  }
}
