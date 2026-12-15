import {
  OfflineQueueError,
  type OfflineQueueEvent,
  type OfflineQueueProcessResult,
  type OfflineQueueChannel,
} from './queue-contract.js';
import type { QueueContext } from './queue-context.js';
import type { PendingLocalDescriptor } from '../types.js';
import {
  STALE,
  type PendingRead,
  revisionToken,
  getDir,
  getFile,
  isBefore,
  positionOf,
  raceCallerCallback,
  partitionIdentity,
  normalizeOfflineQueuePartition,
  abortError,
  type AfterReturn,
  isPrincipalMismatch,
  isAbort,
  defaultChannel,
  type JournalRecord,
  absentAt,
  snapshot,
  isTerminalPhase,
  type Tombstone,
  type Position,
  type Waiter,
} from './queue-support.js';

export function dispose(this: QueueContext): void {
  if (this.state.disposed) return;
  this.state.disposed = true;
  this.lifetime.abort();
  if (this.state.observeTimer !== undefined) clearInterval(this.state.observeTimer);
  this.state.observeTimer = undefined;
  // Entries this instance was driving are left to the other tabs.
  if (this.entryControllers.size > 0) this.announceWork();
  for (const { controller } of this.entryControllers.values()) controller.abort();
  this.entryControllers.clear();
  void this.state.posting.then(async () => (await this.state.channelPromise)?.close()).catch(() => {});
  const error = new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
  for (const waiters of this.waiters.values()) {
    for (const waiter of waiters) waiter.reject(error);
  }
  this.waiters.clear();
  this.listeners.clear();
  this.workListeners.clear();
  const disposeListeners = [...this.disposeListeners];
  this.disposeListeners.clear();
  for (const listener of disposeListeners) {
    try {
      listener();
    } catch {
      // A listener error does not affect the disposal.
    }
  }
  for (const { url } of this.objectUrls.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  }
  this.objectUrls.clear();
}

export function subscribe(this: QueueContext, listener: (event: OfflineQueueEvent) => void): () => void {
  this.assertUsable();
  this.listeners.add(listener);
  return () => this.listeners.delete(listener);
}

export function onDispose(this: QueueContext, listener: () => void): () => void {
  if (this.state.disposed) {
    listener();
    return () => {};
  }
  this.disposeListeners.add(listener);
  return () => this.disposeListeners.delete(listener);
}

export function onWork(this: QueueContext, listener: () => void): () => void {
  this.assertUsable();
  this.workListeners.add(listener);
  void this.workChannel();
  return () => this.workListeners.delete(listener);
}

export async function getPendingLocalDescriptor(
  this: QueueContext,
  fileId: string,
): Promise<PendingLocalDescriptor | null> {
  // A read that a later read of this instance overtook (its coordinator or
  // fence returned late) is read again, never returned and never applied.
  for (let attempt = 0; attempt < 5; attempt++) {
    const descriptor = await this.disclosing(
      () => this.readPendingDescriptor(fileId),
      undefined,
      (read) => this.deliverPendingDescriptor(read),
    );
    if (descriptor !== STALE) return descriptor;
  }
  throw new OfflineQueueError('FILEFN_QUEUE_BUSY', 'The local preview kept changing while it was read; try again', {
    fileId,
  });
}

export async function readPendingDescriptor(this: QueueContext, fileId: string): Promise<PendingRead> {
  return this.transact(
    async (root) => {
      const partitionDir = await this.partitionDir(root);
      // Read-only: the revision this transaction read is its place in partition order.
      const revision = revisionToken(this.state.txRevision!);
      const records = (await this.readAllIn(partitionDir)).filter(
        (record) =>
          record.current.fileId === fileId && record.current.phase !== 'published' && !record.current.dataRemoved,
      );
      records.sort((a, b) => b.current.generation - a.current.generation || a.entryId.localeCompare(b.entryId));
      for (const record of records) {
        const dir = await getDir(partitionDir, await this.entryKey(record.entryId));
        const blob = dir ? await getFile(dir, record.current.dataFile) : null;
        if (blob) return { found: { record, data: await blob.arrayBuffer() }, revision };
      }
      return { found: null, revision };
    },
    { disclose: true },
  );
}

/**
 * The last step of a preview read, synchronous, after its outermost fence.
 * The read is STALE (read again) when any later transaction of this
 * instance (a listing, a pass, a lookup, another preview read: anything
 * whose result may already have been applied) read the partition at
 * another revision than it did, whatever entries either saw. Otherwise its
 * entry's preview URL is reused, or replaced when the generation changed.
 */
export function deliverPendingDescriptor(
  this: QueueContext,
  read: PendingRead,
): PendingLocalDescriptor | null | typeof STALE {
  if (read.revision !== this.state.seenRevision) return STALE;
  if (read.found && (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function')) {
    const error = new Error('Local preview unavailable') as Error & { code?: string };
    error.code = 'FILEFN_OFFLINE_PREVIEW_UNSUPPORTED';
    throw error;
  }
  if (!read.found) return null;
  const { record, data } = read.found;
  if (!isBefore(positionOf(record), this.applied.get(record.entryId)))
    this.applied.set(record.entryId, positionOf(record));
  const cur = record.current;
  let cached = this.objectUrls.get(record.entryId);
  if (!cached || cached.operationId !== cur.operationId) {
    this.revokeObjectUrl(record.entryId);
    cached = { operationId: cur.operationId, url: URL.createObjectURL(new Blob([data], { type: cur.mimeType })) };
    this.objectUrls.set(record.entryId, cached);
  }
  return {
    fileId: cur.fileId,
    uploadSessionId: cur.operationId,
    state: 'pending-local',
    source: { ...cur.localSource, url: cached.url },
  };
}

export function assertUsable(this: QueueContext): void {
  if (this.state.disposed) {
    throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
  }
  const capability = this.capabilities();
  if (!capability.durable) {
    throw capability.reason === 'locks-unavailable'
      ? new OfflineQueueError(
          'FILEFN_QUEUE_LOCKS_UNAVAILABLE',
          'Web Locks are unavailable and no coordinator was supplied',
        )
      : new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', 'OPFS is unavailable');
  }
}

/**
 * Whether the credentials in use act for this partition's principal right
 * now. Every principal check of the queue goes through here, so the first
 * one that fails (any fence, `principalIsCurrent`, an event or waiter
 * delivery) revokes every preview URL this instance issued: a switched tab
 * keeps no `blob:` URL that still serves the old principal's bytes.
 */
export async function principalMatches(this: QueueContext, signal: AbortSignal): Promise<boolean> {
  let matches: boolean;
  try {
    // Raced with the caller's signal and the queue's lifetime: a check that
    // never settles cannot keep the lock it runs under after a disposal.
    const principal = await raceCallerCallback(
      (raced) => this.options.currentPrincipal(raced),
      [signal, this.lifetime.signal],
    );
    matches =
      Boolean(principal) &&
      partitionIdentity(
        normalizeOfflineQueuePartition({ serviceId: this.partition.serviceId, principal: principal! }),
      ) === this.identity;
  } catch {
    // Stopped, not answered: no mismatch was observed, so nothing is revoked.
    if (signal.aborted || this.lifetime.signal.aborted) return false;
    matches = false;
  }
  if (!matches) this.revokeAllObjectUrls();
  return matches;
}

/**
 * The fence a public result carrying entry data passes after the last
 * callback (listener, work listener, waiter) its call ran: throws
 * FILEFN_QUEUE_DISPOSED, an AbortError once `signal` aborted, or
 * FILEFN_QUEUE_PRINCIPAL_MISMATCH, so a callback that switched the account
 * or stopped the call gets no entry of the old principal returned.
 */
export async function discloseFence(this: QueueContext, signal?: AbortSignal): Promise<void> {
  this.assertUsable();
  if (signal?.aborted) throw abortError();
  await this.assertPrincipal(signal ?? this.lifetime.signal);
  this.assertUsable();
  if (signal?.aborted) throw abortError();
}

/**
 * The outermost boundary of every public queue call that reads or writes
 * the journal: `run`'s result, or the error it threw (a conflict error may
 * name the current generation or attempt), reaches the caller only after
 * `discloseFence` passes, after every coordinator and transaction `run`
 * awaited (a lock coordinator may hand control back long after the work
 * inside it). On a principal mismatch the caller gets `onMismatch()` (or
 * FILEFN_QUEUE_PRINCIPAL_MISMATCH) and nothing `run` read; a disposal
 * throws FILEFN_QUEUE_DISPOSED. What `run` journaled stays with its owner.
 * Waiters `run` would settle (`after`) settle only once the fence passed,
 * after the call returned, behind a fresh principal check. `deliver`, when
 * given, turns `run`'s result into the returned one synchronously after the
 * fence, so nothing awaited comes between its checks and the return.
 *
 * Wrapped: `stage`, `stageAdmitted`, `abortStaged`, `hold`, `release`,
 * `list`, `get`, `cancel`,
 * `reconcile`, `process` (whose pipeline results also pass `disclosePass`),
 * `processAll`, `reclaim`, `usage`, `getPendingLocalDescriptor`,
 * `listLegacyUploads` and `migrateLegacyUpload`. `whenSettled` waiters
 * settle only behind a fresh principal check (`settleAfterReturn`,
 * `observeFenced`).
 *
 * With `signal`, the fence is raced with it, also when it aborted before
 * the fence: a call stopped by its signal settles at once even while
 * `currentPrincipal` stalls, returning `onAbort()` (an entry-free result)
 * or throwing an AbortError, never `run`'s result.
 */
export async function disclosing<T, R = T>(
  this: QueueContext,
  run: (after: AfterReturn) => Promise<T>,
  onMismatch?: () => R,
  deliver?: (value: T) => R,
  signal?: AbortSignal,
  onAbort?: () => R,
): Promise<R> {
  const deferred: Array<() => void> = [];
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await run((settle) => deferred.push(settle)) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    // A mismatch or an abort carries no entry data: thrown without another
    // principal check (one that stalls cannot hold up a stopped call).
    if (!outcome.ok && (isPrincipalMismatch(outcome.error) || isAbort(outcome.error))) throw outcome.error;
    // Raced with the call's signal, also once it aborted (the fence then
    // fails at once): a stopped call never waits on a stalled principal
    // check and never returns what `run` read without one.
    await this.discloseFence(signal);
  } catch (fenceError) {
    if (onMismatch && isPrincipalMismatch(fenceError)) return onMismatch();
    // Disposal (checked first by `assertUsable`) still throws FILEFN_QUEUE_DISPOSED.
    if (onAbort && signal?.aborted && isAbort(fenceError)) {
      this.assertUsable();
      return onAbort();
    }
    throw fenceError;
  }
  if (!outcome.ok) {
    for (const settle of deferred) this.settleAfterReturn(settle);
    throw outcome.error;
  }
  // `deliver` is the result's last step, synchronous, after every await.
  const value = deliver ? deliver(outcome.value) : (outcome.value as unknown as R);
  for (const settle of deferred) this.settleAfterReturn(settle);
  return value;
}

/** `discloseFence` for a pass result: one with entry data becomes `stopped` when the fence fails. */
export async function disclosePass(
  this: QueueContext,
  result: OfflineQueueProcessResult,
  signal: AbortSignal | undefined,
): Promise<OfflineQueueProcessResult> {
  if (!('entry' in result)) return result;
  try {
    await this.discloseFence(signal);
  } catch (error) {
    // The fence's abort (raced with the pass signal and the queue's
    // lifetime) stays a stop, as before.
    this.assertUsable();
    if (isAbort(error)) return { status: 'stopped', reason: 'aborted' };
    const stopped = this.stoppedResult(error, signal);
    if (stopped) return stopped;
    throw error;
  }
  return result;
}

export async function assertPrincipal(this: QueueContext, signal: AbortSignal): Promise<void> {
  if (!(await this.principalMatches(signal))) {
    // A check stopped by a disposal or an abort is that, not a mismatch.
    this.assertUsable();
    if (signal.aborted) throw abortError();
    throw new OfflineQueueError('FILEFN_QUEUE_PRINCIPAL_MISMATCH', "The current principal is not this queue's");
  }
}

/**
 * The `assertPrincipal` given to uploaders and hooks: also rejects once
 * their step ended (its controller is aborted on release) or was stopped,
 * or the queue is disposed, before or during the check.
 */
export async function guardPrincipal(this: QueueContext, signal: AbortSignal): Promise<void> {
  if (signal.aborted || this.state.disposed) throw abortError();
  await this.assertPrincipal(signal);
  if (signal.aborted || this.state.disposed) throw abortError();
}

/** The partition's work channel, opened on first use (to listen or to announce). */
export function workChannel(this: QueueContext): Promise<OfflineQueueChannel | undefined> {
  this.state.channelPromise ??= this.partitionLockName()
    .then((name) => {
      const channel = (this.options.channel ?? defaultChannel)(`${name}:work`);
      channel?.addEventListener('message', (event) => {
        const data = event?.data as { type?: unknown; from?: unknown } | undefined;
        if (data?.type === 'work' && data.from !== this.instanceId) this.notifyLocal();
      });
      return channel;
    })
    .catch(() => undefined);
  return this.state.channelPromise;
}

/** Tells the other tabs' queues of the partition that work may be runnable. Carries no entry data. */
export function announceWork(this: QueueContext): void {
  this.state.posting = this.state.posting.then(async () => {
    const channel = await this.workChannel();
    try {
      channel?.postMessage({ type: 'work', from: this.instanceId });
    } catch {
      // A closed channel: the other tabs' idle polls find the work.
    }
  });
}

export function notifyWork(this: QueueContext): void {
  if (this.state.disposed) return;
  this.notifyLocal();
  this.announceWork();
}

export function notifyLocal(this: QueueContext): void {
  if (this.state.disposed) return;
  for (const listener of [...this.workListeners]) {
    try {
      listener();
    } catch {
      // A listener error does not affect the queue.
    }
  }
}

/** Reads one entry (or its tombstone) and settles its waiters from what it finds. */
/** Reads the entry and settles its waiters from it, behind a principal check. */
export async function lookup(this: QueueContext, entryId: string): Promise<void> {
  const found = await this.read(entryId);
  this.settleAfterReturn(found.settle);
}

/**
 * The entry as journaled, and how to settle its waiters from that read.
 * Arms (see `Waiter.from`) the entry's waiters registered before the read,
 * at the position it read, under the partition lock.
 */
export async function read(
  this: QueueContext,
  entryId: string,
): Promise<{ record: JournalRecord | null; settle: () => void }> {
  const { record, meta } = await this.transact(
    async (root) => {
      const found = await this.readEntry(root, entryId);
      const meta = await this.loadMeta(await this.partitionDir(root));
      const record = found?.record ?? null;
      const position = record ? positionOf(record) : absentAt(meta.lastGeneration);
      for (const waiter of this.waiters.get(entryId) ?? []) waiter.from ??= position;
      return { record, meta };
    },
    { disclose: true },
  );
  return {
    record,
    settle: () =>
      record ? this.observe(record, meta.tombstones) : this.settleAbsent(entryId, meta.tombstones, meta.lastGeneration),
  };
}

/**
 * Settles waiters (`whenSettled`) from a read only after the public call
 * that read it has returned its result, and only behind a fresh principal
 * check. A waiter's callback runs user code that may switch the account:
 * run after the result was fenced and returned, it can never make that
 * call hand the old principal's entry to the new one, and a switch before
 * it leaves the waiters pending for a read under their own principal.
 */
export function settleAfterReturn(this: QueueContext, settle: () => void): void {
  queueMicrotask(() => {
    void (async () => {
      if (this.state.disposed) return;
      if (!(await this.principalMatches(this.lifetime.signal))) return;
      if (this.state.disposed) return;
      settle();
    })().catch(() => {});
  });
}

/**
 * Reports a journaled state to listeners, unless the queue or the pass that
 * wrote it has stopped. The principal is checked before each delivery, so
 * a listener that switches the account (or stops the pass, or disposes the
 * queue) ends the fan-out: no later listener sees the old principal's entry.
 */
export async function emitFor(this: QueueContext, record: JournalRecord, signal?: AbortSignal): Promise<void> {
  if (this.state.disposed || signal?.aborted) return;
  const entry = snapshot(record);
  const event: OfflineQueueEvent =
    entry.state === 'published' ? { type: 'published', entry } : { type: 'provisional', entry };
  if (event.type === 'provisional' && !entry.pending && !isTerminalPhase(entry.phase)) return;
  for (const listener of [...this.listeners]) {
    if (!this.listeners.has(listener)) continue;
    if (this.state.disposed || signal?.aborted || !(await this.principalMatches(signal ?? this.lifetime.signal))) return;
    if (this.state.disposed || signal?.aborted) return;
    try {
      listener(event);
    } catch {
      // A listener error does not affect the queue.
    }
  }
}

/**
 * `observe` after a fresh principal check: a listener (or anything else)
 * that switched the account since the state was read leaves the waiters
 * unsettled, for a read under their own principal, so no waiter receives
 * the old principal's entry under the new one (and the failed check
 * revoked every preview).
 */
export async function observeFenced(
  this: QueueContext,
  record: JournalRecord,
  tombstones?: Tombstone[],
  signal?: AbortSignal,
): Promise<void> {
  if (this.state.disposed || signal?.aborted) return;
  // Raced with the pass signal and the lifetime (`principalMatches`).
  if (!(await this.principalMatches(signal ?? this.lifetime.signal))) return;
  if (this.state.disposed || signal?.aborted) return;
  this.observe(record, tombstones);
}

/**
 * Admits an observation of `entryId` at `position`: false (discard it
 * whole) when an observation of a newer position was applied, else records
 * it as the newest. Its caller delivers in the same synchronous block.
 */
export function admit(this: QueueContext, entryId: string, position: Position): boolean {
  if (this.state.disposed || isBefore(position, this.applied.get(entryId))) return false;
  this.applied.set(entryId, position);
  return true;
}

/** The waiters armed at or before `position`: only those may be settled from it. */
export function takeWaiters(
  this: QueueContext,
  entryId: string,
  position: Position,
  settles: (waiter: Waiter) => boolean,
): Waiter[] {
  const list = this.waiters.get(entryId);
  if (!list) return [];
  const taken: Waiter[] = [];
  const remaining: Waiter[] = [];
  for (const waiter of list) {
    if (waiter.from && !isBefore(position, waiter.from) && settles(waiter)) taken.push(waiter);
    else remaining.push(waiter);
  }
  if (remaining.length > 0) this.waiters.set(entryId, remaining);
  else this.waiters.delete(entryId);
  return taken;
}

/**
 * Applies a journal state (see `admit`): drops a preview the entry no
 * longer needs (published, data removed, or of another generation), and
 * settles waiters armed at or before it. A waiter of a newer generation
 * than the one read stays pending. A waiter of an older generation is
 * settled only with the partition's `tombstones` at hand: it resolves if
 * its generation was published (and since replaced or removed), else it
 * was superseded. Without them it stays for a read that has them.
 */
export function observe(this: QueueContext, record: JournalRecord, tombstones?: Tombstone[]): void {
  const position = positionOf(record);
  if (!this.admit(record.entryId, position)) return;
  const cur = record.current;
  const cached = this.objectUrls.get(record.entryId);
  if (cached && (cur.phase === 'published' || cur.dataRemoved || cached.operationId !== cur.operationId)) {
    this.revokeObjectUrl(record.entryId);
  }
  const settles = (waiter: Waiter): boolean =>
    waiter.generation === cur.generation
      ? isTerminalPhase(cur.phase) || cur.pending?.reason === 'retry-limit'
      : waiter.generation < cur.generation && tombstones !== undefined;
  for (const waiter of this.takeWaiters(record.entryId, position, settles)) {
    if (waiter.generation < cur.generation) {
      const tombstone = tombstones!.find((t) => t.entryId === record.entryId && t.generation === waiter.generation);
      if (tombstone) {
        waiter.resolve({ ...tombstone.entry });
        continue;
      }
      waiter.reject(
        new OfflineQueueError('FILEFN_QUEUE_SUPERSEDED', 'A newer generation replaced this one', {
          entryId: record.entryId,
          generation: waiter.generation,
          currentGeneration: cur.generation,
        }),
      );
    } else if (cur.phase === 'published') {
      waiter.resolve(snapshot(record));
    } else if (cur.phase === 'rejected' || cur.phase === 'failed') {
      const error = new OfflineQueueError(
        cur.phase === 'rejected' ? 'FILEFN_QUEUE_REJECTED' : 'FILEFN_QUEUE_FAILED',
        cur.phase === 'rejected' ? 'Verification rejected the generation' : (cur.error?.message ?? 'Upload failed'),
        { entryId: record.entryId, generation: cur.generation, ...(cur.error?.code ? { cause: cur.error.code } : {}) },
      );
      waiter.reject(error);
    } else {
      waiter.reject(
        new OfflineQueueError('FILEFN_QUEUE_RETRY_LIMIT', cur.pending?.message ?? 'Upload attempts reached the limit', {
          entryId: record.entryId,
          generation: cur.generation,
        }),
      );
    }
  }
}

/**
 * Applies an entry found absent when the partition's last generation was
 * `lastGeneration` (see `admit`): its preview goes, and each waiter armed
 * at or before then resolves if its generation's tombstone shows it
 * published, else is cancelled.
 */
export function settleAbsent(
  this: QueueContext,
  entryId: string,
  tombstones: Tombstone[],
  lastGeneration: number,
): void {
  const position = absentAt(lastGeneration);
  if (!this.admit(entryId, position)) return;
  this.revokeObjectUrl(entryId);
  for (const waiter of this.takeWaiters(entryId, position, () => true)) {
    const tombstone = tombstones.find((t) => t.entryId === entryId && t.generation === waiter.generation);
    if (tombstone) waiter.resolve({ ...tombstone.entry });
    else waiter.reject(new OfflineQueueError('FILEFN_QUEUE_CANCELLED', 'Entry was removed', { entryId }));
  }
}

/**
 * Applies, through `settleAbsent`, the absence of every entry this instance
 * knows (waiters, previews, an applied observation) that a partition-wide
 * read did not find.
 */
export function forgetAbsent(
  this: QueueContext,
  present: Set<string>,
  tombstones: Tombstone[],
  lastGeneration: number,
): void {
  const known = new Set([...this.waiters.keys(), ...this.objectUrls.keys(), ...this.applied.keys()]);
  for (const entryId of known) if (!present.has(entryId)) this.settleAbsent(entryId, tombstones, lastGeneration);
}

/**
 * Re-reads entries with waiters on an interval while any exist, so a
 * generation another tab publishes, rejects or removes settles them too.
 */
export function startObserving(this: QueueContext): void {
  if (this.state.observeTimer !== undefined || this.state.disposed || !(this.observeIntervalMs > 0)) return;
  let running = false;
  this.state.observeTimer = setInterval(() => {
    if (this.state.disposed || this.waiters.size === 0) {
      clearInterval(this.state.observeTimer);
      this.state.observeTimer = undefined;
      return;
    }
    if (running) return;
    running = true;
    const entryIds = [...this.waiters.keys()];
    void Promise.all(entryIds.map((entryId) => this.lookup(entryId).catch(() => {}))).finally(() => {
      running = false;
    });
  }, this.observeIntervalMs);
  (this.state.observeTimer as { unref?: () => void }).unref?.();
}

export function revokeAllObjectUrls(this: QueueContext): void {
  for (const entryId of [...this.objectUrls.keys()]) this.revokeObjectUrl(entryId);
}

export function revokeObjectUrl(this: QueueContext, entryId: string): void {
  const cached = this.objectUrls.get(entryId);
  if (!cached) return;
  this.objectUrls.delete(entryId);
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(cached.url);
}
