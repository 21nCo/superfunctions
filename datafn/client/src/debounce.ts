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
type Sent = { reply: Promise<unknown>; saved?: DfqlMutation } | { joined: Promise<unknown> };
export type DispatchDirectWrite = (write: DirectWrite, local?: unknown) => Promise<Sent>;
const MAX_TIMER_DELAY = 2_147_483_647;

function directEdit(payload: unknown): payload is DfqlMutation {
  const edit = payload as DfqlMutation | null;
  return edit?.operation === "merge" && typeof edit.id === "string" && !!edit.record && !Array.isArray(edit.record) &&
    typeof edit.record === "object" && typeof edit.debounceKey === "string" && !!edit.debounceKey &&
    edit.resource !== KV_RESOURCE_NAME && edit.if === undefined &&
    edit.clientId === undefined && edit.mutationId === undefined;
}

type Save = {
  write: DirectWrite;
  local?: DfqlMutation;
  readyAt: number;
  due?: number;
  done: Promise<unknown>;
  resolve(send: Sent): void;
};

function compatible(a: DfqlMutation, b: DfqlMutation): boolean {
  try {
    return [...Object.keys(a), ...Object.keys(b)].every(
      (key) => key === "record" || Object.is(a[key], b[key]) ||
        (typeof a[key] === "object" && typeof b[key] === "object" && JSON.stringify(a[key]) === JSON.stringify(b[key])),
    );
  } catch { return false; }
}

function mergeDirectRecord(held: DfqlMutation, next: DfqlMutation): void {
  const changes = Object.entries(next.record!).filter(([, value]) => value !== undefined);
  held.record = { ...held.record, ...Object.fromEntries(changes) };
}

export class DirectWriteQueue {
  private jobs: { payload: unknown; save?: Save }[] = [];
  private drains: (() => void)[] = [];
  private active = 0;
  private ordered = false;
  private page?: "hidden" | "closing";
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly remote: DatafnRemoteAdapter) {}

  sendDirectWrite(write: DirectWrite, keepalive = false): Promise<unknown> {
    return keepalive && this.remote.sendKeepalive
      ? this.remote.sendKeepalive(write.payload, write.kind) : this.remote[write.kind](write.payload);
  }

  async run<T>(write: DirectWrite, work: (payload: unknown, dispatch: DispatchDirectWrite) => Promise<T>): Promise<T> {
    unwrapRemoteSuccess(parseDatafnRequest(write.kind, write.payload));
    const queued = this.ordered || this.drains.length || directEdit(write.payload);
    const payload = queued ? snapshotReadPayload(write.payload) : write.payload;
    const job: { payload: unknown; save?: Save } = { payload };
    if (queued) {
      this.jobs.push(job);
      this.ordered = true;
    }
    const done: Promise<T> = Promise.resolve().then(() => work(payload, async (prepared, local) => {
      if (!queued) return { reply: this.send(prepared, done) };
      const readyAt = Date.now();
      const ms = (prepared.payload as DfqlMutation | null)?.debounceMs;
      const due = directEdit(prepared.payload) ? readyAt + (Number.isFinite(ms) ? Math.max(1, ms!) : 1500) : undefined;
      const localEdit = local !== prepared.payload ? local as DfqlMutation | undefined : undefined;
      return new Promise<Sent>((resolve) => {
        job.save = { write: prepared, local: localEdit, readyAt, due, done, resolve };
        this.advance();
      });
    })).finally(() => {
      if (queued && !job.save) {
        this.jobs.splice(this.jobs.indexOf(job), 1);
        this.advance();
      }
    });
    return done;
  }

  flush(): Promise<void> {
    return new Promise((resolve) => { this.drains.push(resolve); this.advance(); });
  }

  pageChanged(state?: "hidden" | "closing"): void {
    if (state === "hidden" && this.page === "closing") return;
    this.page = this.jobs.length ? state : undefined;
    this.advance();
  }

  private async send(write: DirectWrite, done: Promise<unknown>): Promise<unknown> {
    this.active++;
    const release = () => { this.active--; this.advance(); };
    try { return await this.sendDirectWrite(write, !!this.page); }
    finally { void done.then(release, release); }
  }

  private advance(): void {
    if (this.active) return;
    clearTimeout(this.timer);
    if (!this.jobs.length) {
      this.ordered = false;
      this.page = undefined;
      for (const resolve of this.drains.splice(0)) resolve();
      return;
    }
    if (!this.jobs[0].save) return;
    const group: Save[] = [];
    do {
      const first = this.jobs[0].save!;
      let next = this.jobs[1]?.save;
      while (first.due !== undefined && next?.due !== undefined && next.readyAt <= first.due &&
             compatible(first.write.payload as DfqlMutation, next.write.payload as DfqlMutation)) {
        mergeDirectRecord(first.write.payload as DfqlMutation, next.write.payload as DfqlMutation);
        if (first.local && next.local) mergeDirectRecord(first.local, next.local);
        first.due = next.due;
        next.resolve({ joined: first.done });
        this.jobs.splice(1, 1);
        next = this.jobs[1]?.save;
      }
      const wait = (first.due ?? 0) - Date.now();
      if (!group.length && wait > 0 && !next) {
        const following = this.jobs[1];
        const canJoin = directEdit(following?.payload) && compatible(first.write.payload as DfqlMutation, following.payload);
        if (canJoin || (!following && !this.drains.length && !this.page)) {
          this.timer = setTimeout(() => this.advance(), Math.min(wait, MAX_TIMER_DELAY));
          return;
        }
      }
      group.push(this.jobs.shift()!.save!);
    } while (this.page === "closing" && this.remote.sendKeepalive && group.length < 500 &&
      batchable(group[0]) && batchable(this.jobs[0]?.save));
    const batch = group.length > 1;
    const reply = this.send(batch ? { kind: "mutation", payload: group.map((save) => save.write.payload) } : group[0].write, group[0].done);
    group.forEach((save, index) => save.resolve({
      reply: batch ? reply.then((raw) => batchReply(unwrapRemoteSuccess(raw), index, group.length)) : reply,
      saved: save.due === undefined ? undefined : save.local ?? save.write.payload as DfqlMutation,
    }));
  }
}

function batchable(save?: Save): boolean {
  if (save?.write.kind !== "mutation" || Array.isArray(save.write.payload)) return false;
  const { operation, record } = save.write.payload as DfqlMutation;
  return typeof operation === "string" && (!["insert", "merge", "replace"].includes(operation) ||
    !!record && typeof record === "object" && !Array.isArray(record));
}

function batchReply(results: unknown[], index: number, count: number): unknown {
  type Reply = { ok: boolean; errors?: { code: string; message: string; path: string; retryable?: boolean }[] };
  const result = Array.isArray(results) && results.length === count && results[index] as Reply | undefined;
  if (!result) throw new Error("Incomplete mutation batch response");
  const error = !result.ok && result.errors?.[0];
  return error && ["CONFLICT", "NOT_FOUND", "DFQL_INVALID", "RELATION_RESTRICTED"].includes(error.code)
    ? { ok: false, error: { code: error.code, message: error.message, details: { path: error.path, retryable: error.retryable } } }
    : { ok: true, result };
}
