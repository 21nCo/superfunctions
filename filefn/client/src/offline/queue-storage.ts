import {
  type OfflineQueueReclaimResult,
  type OfflineQueueUsage,
  type OfflineQueueDirectoryHandle,
  OfflineQueueError,
  type OfflineQueueStageResult,
  type OfflineQueueEntry,
} from './queue-contract.js';
import type { QueueContext } from './queue-context.js';
import {
  type AfterReturn,
  sha256Hex,
  abortError,
  raceCallerCallback,
  withLinkedSignal,
  type TxRevision,
  revisionToken,
  isQuotaError,
  isAbort,
  LAYOUT_DIR,
  type JournalRecord,
  type JournalRead,
  getFile,
  JOURNAL_FILE,
  JOURNAL_VERSION,
  hasFile,
  cancelMarker,
  BUSY,
  type PartitionMeta,
  PARTITION_META_FILE,
  randomId,
  raiseRevision,
  writeFile,
  REVISION_MARK_PREFIX,
  removeEntry,
  listNames,
  revisionMarkValue,
  snapshot,
  getDir,
  isTerminalPhase,
  decodeJournal, decodePartitionMeta, frameRecord,
} from './queue-support.js';

export async function reclaim(this: QueueContext): Promise<OfflineQueueReclaimResult> {
  return this.disclosing((after) => this.reclaimNow(after));
}

export async function reclaimNow(this: QueueContext, after: AfterReturn): Promise<OfflineQueueReclaimResult> {
  const { result, present, meta } = await this.transact(
    async (root) => {
      const partitionDir = await this.partitionDir(root);
      const reclaimed = await this.reclaimIn(partitionDir, false);
      return {
        result: reclaimed,
        present: new Set((await this.readAllIn(partitionDir)).map((record) => record.entryId)),
        meta: await this.loadMeta(partitionDir),
      };
    },
    { disclose: true },
  );
  after(() => this.forgetAbsent(present, meta.tombstones, meta.lastGeneration));
  return result;
}

export async function usage(this: QueueContext): Promise<OfflineQueueUsage> {
  return this.disclosing(() =>
    this.transact(async (root) => this.measure(await this.partitionDir(root)), { disclose: true }),
  );
}

export function partitionId(this: QueueContext): Promise<string> {
  // A failed hash is not kept: the next call tries again.
  this.state.partitionIdPromise ??= sha256Hex(this.identity).then(
    (hex) => `p_${hex}`,
    (error) => {
      this.state.partitionIdPromise = undefined;
      throw error;
    },
  );
  return this.state.partitionIdPromise;
}

export async function partitionLockName(this: QueueContext): Promise<string> {
  return `filefn-offline-queue:${this.rootDirName}:${await this.partitionId()}`;
}

export async function entryKey(this: QueueContext, entryId: string): Promise<string> {
  return `e_${(await sha256Hex(JSON.stringify(['entry', entryId]))).slice(0, 40)}`;
}

export type TransactionOptions = {
  signal?: AbortSignal;
  /** Cancels root lookup, lock admission and the first principal check before staging. */
  admissionSignal?: AbortSignal;
  disclose?: boolean;
  anyPrincipal?: boolean;
};

/**
 * Runs `fn` under the partition lock, behind a fence checked
 * once the lock is held, right before every file commit or removal `fn`
 * makes, and, with `disclose`, again before what `fn` read is returned.
 * Throws FILEFN_QUEUE_DISPOSED once disposed, an AbortError once `signal`
 * aborts, and FILEFN_QUEUE_PRINCIPAL_MISMATCH when the current principal is
 * not the partition's.
 */
export async function transact<T>(
  this: QueueContext,
  fn: (root: OfflineQueueDirectoryHandle) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  this.assertUsable();
  const name = await this.partitionLockName();
  const root = options.admissionSignal
    ? await raceCallerCallback(() => this.getRoot!(), [options.admissionSignal, this.lifetime.signal])
    : await this.getRoot!();
  const signal = options.signal;
  let entered = false;
  let recovering = false; // a pending action is recovered behind the principal check, also when the transaction is exempt
  const fence = async (signal = options.signal) => {
    this.assertUsable();
    if (signal?.aborted) throw abortError();
    // Only `withdrawDispatch` skips the principal (see there).
    if (!options.anyPrincipal || recovering) await this.assertPrincipal(signal ?? this.lifetime.signal);
    this.assertUsable();
    if (signal?.aborted) throw abortError();
  };
  try {
    // A stopped call (its pass or caller signal) stops waiting for the lock
    // as a disposal does, without taking it.
    return await withLinkedSignal([signal, options.admissionSignal, this.lifetime.signal], (waiting) =>
      this.coordinator!.request(name, { signal: waiting }, async () => {
        entered = true;
        await fence(options.admissionSignal ? waiting : signal);
        // Every transaction reads the partition revision first (see
        // `seenRevision`); a change raises it before its first write.
        const partitionDir = await this.partitionDir(root);
        const read = await this.readRevision(partitionDir);
        const tx: TxRevision = { partitionDir, epoch: read.epoch, value: read.value, bumped: false, marks: read.marks };
        this.state.seenRevision = revisionToken(tx);
        this.state.txFence = fence;
        this.state.txRevision = tx;
        try {
          await recoverAction.call(this, partitionDir, () => (recovering = true)).then(() => (recovering = false)); // before `fn` reads anything
          const value = await fn(root);
          if (options.disclose) await fence();
          return value;
        } finally {
          this.state.txFence = undefined;
          this.state.txRevision = undefined;
        }
      }),
    );
  } catch (error) {
    // Web Locks can reject with any signal reason before granting the lock.
    const abortedWhileWaiting = !entered && (signal?.aborted || options.admissionSignal?.aborted || this.lifetime.signal.aborted);
    if (this.state.disposed && (abortedWhileWaiting || isAbort(error))) {
      throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
    }
    if (abortedWhileWaiting) throw abortError();
    throw error;
  }
}

export async function partitionDir(
  this: QueueContext,
  root: OfflineQueueDirectoryHandle,
): Promise<OfflineQueueDirectoryHandle> {
  const queueRoot = await root.getDirectoryHandle(this.rootDirName, { create: true });
  const layout = await queueRoot.getDirectoryHandle(LAYOUT_DIR, { create: true });
  return layout.getDirectoryHandle(await this.partitionId(), { create: true });
}

/** Reads a journal, returning null for a missing, unreadable, newer-version or foreign one. */
/** The journal, or null. A cancelled generation (see `cancelMarker`) reads as absent. */
export async function readJournal(this: QueueContext, dir: OfflineQueueDirectoryHandle): Promise<JournalRecord | null> {
  const read = await this.inspectJournal(dir);
  return read.state === 'ok' && !read.cancelled ? read.record : null;
}

/**
 * Classifies a journal. OPFS commits a write only when it closes, so a
 * journal that does not parse (empty, or cut short) never held a committed
 * state: it is the remains of a first staging that crashed (`corrupt`), and
 * safe to remove. A newer layout or another binding is `foreign` and never
 * touched. Only content that was read and fails to parse is `corrupt`: a
 * read that fails (a transient NotReadableError, say) says nothing about
 * what is committed, so the error propagates and nothing is removed,
 * rebuilt or reused on the strength of it.
 */
export async function inspectJournal(this: QueueContext, dir: OfflineQueueDirectoryHandle): Promise<JournalRead> {
  const blob = await getFile(dir, JOURNAL_FILE);
  const read = await decodeJournal(blob ? await blob.text() : null, await this.partitionId(), this.identity);
  // A published generation is never read as cancelled: its result stays.
  const cancelled = read.state === 'ok' && read.record.current.phase !== 'published' && (await hasFile(dir, cancelMarker(read.record.current.operationId)));
  return cancelled ? { ...read, cancelled } : read;
}

/** Runs `fn` while holding the entry's own lock, or returns BUSY when another tab or call holds it. */
export async function withEntryLock<T>(
  this: QueueContext,
  entryId: string,
  fn: () => Promise<T>,
): Promise<T | typeof BUSY> {
  this.assertUsable();
  const lockName = `${await this.partitionLockName()}:entry:${await this.entryKey(entryId)}`;
  return this.coordinator!.request(lockName, { ifAvailable: true }, async (lock) => (lock ? fn() : BUSY));
}

/** The verified meta: only a missing one with no queue evidence starts at zero; any other fails closed, never rebuilt. */
export async function loadMeta(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle): Promise<PartitionMeta> {
  const partitionId = await this.partitionId();
  const journals: Record<string, JournalRead> = {};
  for (const name of await listNames(partitionDir, 'directory')) {
    const dir = await getDir(partitionDir, name);
    if (dir) journals[name] = await this.inspectJournal(dir);
  }
  const blob = await getFile(partitionDir, PARTITION_META_FILE);
  const read = await decodePartitionMeta(blob ? await blob.text() : null, partitionId, journals);
  if (read.state === 'ok') return read.meta;
  if (read.state !== 'missing') throw unrecoverable(read.state === 'unrecoverable' ? read.reason : `Partition metadata is ${read.state}`);
  // A new epoch: no revision an earlier read saw is ever matched again.
  return {
    journalVersion: JOURNAL_VERSION,
    partitionId,
    lastGeneration: 0,
    migrated: [],
    migratedKeys: [],
    tombstones: [],
    revision: 0,
    epoch: randomId('rev'),
  };
}

export async function writeMeta(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  meta: PartitionMeta,
): Promise<void> {
  const tx = this.state.txRevision;
  // The transaction's partition revision travels with every meta write:
  // raised by the first change of the transaction, kept by later ones.
  if (tx?.bumped) {
    meta.epoch = tx.epoch;
    meta.revision = tx.value;
  } else if (tx) {
    raiseRevision(tx, meta);
  }
  await writeFile(partitionDir, PARTITION_META_FILE, await frameRecord(meta), this.state.txFence);
  if (tx && !tx.bumped) this.noteRevision(tx, meta);
  if (tx) await this.clearRevisionMarks(tx);
}

/**
 * Raises the partition revision once per transaction, before its first
 * journal write or removal commits (see `PartitionMeta.revision`): a read
 * that comes later in partition order always sees a higher revision than
 * any read that missed the change.
 */
export async function bumpRevision(this: QueueContext, markWhenFull = true): Promise<void> {
  const tx = this.state.txRevision;
  if (!tx || tx.bumped) return;
  const meta = await this.loadMeta(tx.partitionDir);
  raiseRevision(tx, meta);
  try {
    await writeFile(tx.partitionDir, PARTITION_META_FILE, await frameRecord(meta), this.state.txFence);
  } catch (error) {
    if (!isQuotaError(error) || !markWhenFull) throw error;
    // Out of storage: raised by an empty revision mark instead, above every
    // revision read so far (the transaction read every mark), so no read
    // after this change shares a token with one before it. If even the mark
    // cannot be created, the quota error propagates and nothing changed.
    // The marks it supersedes go, so at most one is left while the disk is full.
    const value = Math.max(tx.value + 1, meta.revision);
    await this.state.txFence?.();
    await tx.partitionDir.getFileHandle(`${REVISION_MARK_PREFIX}${value}`, { create: true });
    tx.value = value;
    tx.bumped = true;
    this.state.seenRevision = revisionToken(tx);
    await this.clearRevisionMarks(tx);
    tx.marks.push(`${REVISION_MARK_PREFIX}${value}`);
    return;
  }
  this.noteRevision(tx, meta);
  await this.clearRevisionMarks(tx);
}

/**
 * Removes the revision marks a committed write now covers (its revision is
 * at or above them). A mark left behind (a switch or disposal fenced the
 * removal, or it failed) only keeps the revision at or below the committed one.
 */
export async function clearRevisionMarks(this: QueueContext, tx: TxRevision): Promise<void> {
  for (const mark of tx.marks.splice(0)) {
    try {
      await this.state.txFence?.();
      await removeEntry(tx.partitionDir, mark);
    } catch {
      // A mark left behind only keeps the revision at or below the meta's.
    }
  }
}

export function noteRevision(this: QueueContext, tx: TxRevision, meta: PartitionMeta): void {
  tx.epoch = meta.epoch ?? '';
  tx.value = meta.revision;
  tx.bumped = true;
  this.state.seenRevision = revisionToken(tx);
}

/**
 * The partition revision as committed. Only a missing meta is revision 0
 * (nothing was ever changed). A read that fails propagates: the
 * transaction writes nothing on the strength of it. A meta whose content
 * does not parse is `corrupt`: its token is unique, so it matches no other
 * read, and the transaction rebuilds it under a new epoch.
 */
export async function readRevision(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
): Promise<{ epoch: string; value: number; marks: string[]; corrupt?: true }> {
  // Revision marks (see `REVISION_MARK_PREFIX`) raise the meta's revision.
  const marks: string[] = [];
  let marked = 0;
  for (const name of await listNames(partitionDir, 'file')) {
    const value = revisionMarkValue(name);
    if (value === undefined) continue;
    marks.push(name);
    marked = Math.max(marked, value);
  }
  const blob = await getFile(partitionDir, PARTITION_META_FILE);
  if (!blob) return { epoch: '', value: marked, marks };
  const read = await decodePartitionMeta(await blob.text(), await this.partitionId(), {});
  if (read.state !== 'ok') return { epoch: randomId('unread'), value: marked, marks, corrupt: true };
  const meta = read.meta;
  return {
    epoch: typeof meta.epoch === 'string' ? meta.epoch : '',
    value: Math.max(Number.isSafeInteger(meta.revision) ? meta.revision! : 0, marked),
    marks,
  };
}

/** Removes a file or directory once the transaction's fence passes. */
export async function removePath(
  this: QueueContext,
  dir: OfflineQueueDirectoryHandle,
  name: string,
  recursive = false,
): Promise<void> {
  await this.state.txFence?.();
  await this.bumpRevision(); // durable first (a mark when full): a read before the removal is never delivered after it
  // Fenced directly before the destructive call: a switch or dispose while
  // the revision write closed keeps the bytes for their principal.
  await this.state.txFence?.();
  await removeEntry(dir, name, recursive);
}

/**
 * Written before journals are removed or replaced by a new generation: a
 * tombstone for each published generation (so waiters in other tabs still
 * see it published), and the legacy source and taken-over key of each
 * migrated generation (so neither is admitted or taken over again).
 */
export async function noteRemoval(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  records: JournalRecord[],
): Promise<void> {
  const published = records.filter((record) => record.current.phase === 'published');
  const migrated = records.flatMap((record) => (record.migratedFrom ? [record.migratedFrom] : []));
  const migratedKeys = records.flatMap((record) => (record.migratedKey ? [record.migratedKey] : []));
  if (published.length === 0 && migrated.length === 0) return;
  const meta = await this.loadMeta(partitionDir);
  const now = Date.now();
  const removedAt = new Date(now).toISOString();
  meta.migrated = [...new Set([...meta.migrated, ...migrated])];
  meta.migratedKeys = [...new Set([...meta.migratedKeys, ...migratedKeys])];
  const kept = meta.tombstones.filter(
    (tombstone) =>
      now - Date.parse(tombstone.removedAt) < this.terminalRetentionMs &&
      !published.some(
        (record) => record.entryId === tombstone.entryId && record.current.generation === tombstone.generation,
      ),
  );
  // Never evicted within the retention: a waiter reads the generation published, never cancelled.
  meta.tombstones = [
    ...kept,
    ...published.map((record) => ({
      entryId: record.entryId,
      generation: record.current.generation,
      removedAt,
      entry: snapshot(record),
    })),
  ];
  await this.writeMeta(partitionDir, meta);
}

export async function readEntry(
  this: QueueContext,
  root: OfflineQueueDirectoryHandle,
  entryId: string,
  withCancelled = false,
): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true } | null> {
  const dir = await getDir(await this.partitionDir(root), await this.entryKey(entryId));
  if (!dir) return null;
  const read = await this.inspectJournal(dir);
  if (read.state !== 'ok' || read.record.entryId !== entryId || (read.cancelled && !withCancelled)) return null;
  return { dir, record: read.record, ...(read.cancelled ? { cancelled: true as const } : {}) };
}

export async function requireRecord(
  this: QueueContext,
  root: OfflineQueueDirectoryHandle,
  entryId: string,
): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true }> {
  const found = await this.readEntry(root, entryId);
  if (!found) throw new OfflineQueueError('FILEFN_QUEUE_NOT_FOUND', 'Entry not found', { entryId });
  return found;
}

export async function readAll(this: QueueContext, root: OfflineQueueDirectoryHandle): Promise<JournalRecord[]> {
  return this.readAllIn(await this.partitionDir(root));
}

export async function readAllIn(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
): Promise<JournalRecord[]> {
  return (await this.scanIn(partitionDir)).records;
}

/**
 * Every journal of the partition: `records`, and in `cancelled` the
 * generations whose cancellation is recorded but not finished. Those are
 * read as absent, yet their migration source, key and generation number
 * still count until the removal that records them (see `finishCancelled`).
 */
export async function scanIn(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
): Promise<{ records: JournalRecord[]; cancelled: JournalRecord[] }> {
  const records: JournalRecord[] = [];
  const cancelled: JournalRecord[] = [];
  for (const name of await listNames(partitionDir, 'directory')) {
    const dir = await getDir(partitionDir, name);
    const read = dir ? await this.inspectJournal(dir) : null;
    if (read?.state !== 'ok' || name !== (await this.entryKey(read.record.entryId))) continue;
    (read.cancelled ? cancelled : records).push(read.record);
  }
  return { records, cancelled };
}

/**
 * Finishes a recorded cancellation: the data goes first (out of storage,
 * the journal writes below need the room it frees), then the tombstone and
 * migration marks are written, and the entry goes last. A crash or a full
 * disk at any step leaves it cancelled, for a later cancel, staging or
 * reclamation to finish. Returns the bytes freed.
 */
export async function finishCancelled(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  dir: OfflineQueueDirectoryHandle,
  name: string,
  record: JournalRecord,
  tally: OfflineQueueReclaimResult = { removedEntries: 0, removedFiles: 0, freedBytes: 0 },
): Promise<void> {
  for (const file of await listNames(dir, 'file')) {
    if (file === JOURNAL_FILE || file === cancelMarker(record.current.operationId)) continue;
    const size = (await getFile(dir, file))?.size ?? 0;
    await this.removePath(dir, file);
    tally.freedBytes += size;
    tally.removedFiles += 1;
  }
  await removeRecorded.call(this, partitionDir, name, record);
  tally.removedEntries += 1;
}

export async function writeRecord(
  this: QueueContext,
  dir: OfflineQueueDirectoryHandle,
  record: JournalRecord,
): Promise<void> {
  // Every write of a generation that is not final journals this instance's
  // hooks as requirements in the same write (steps, manual reconcile, holds,
  // cleanup alike), so no path that moves or reopens it lets a later
  // instance without one of those hooks skip its step.
  const hooks = this.options.hooks;
  if (!isTerminalPhase(record.current.phase)) {
    record.current.requires.verify ||= Boolean(hooks?.verify);
    record.current.requires.publish ||= Boolean(hooks?.publish);
  }
  await this.bumpRevision();
  record.revision += 1;
  record.updatedAt = new Date().toISOString();
  await writeFile(dir, JOURNAL_FILE, await frameRecord(record), this.state.txFence);
}

/** `target` is the entry being staged: reclamation never removes it, so the new generation keeps its directory. */
export async function ensureCapacity(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  addEntries: number,
  addBytes: number,
  target: string,
): Promise<Extract<OfflineQueueStageResult, { reason: 'capacity' }> | null> {
  const fits = (usage: OfflineQueueUsage) =>
    usage.entries + addEntries <= this.limits.maxEntries && usage.bytes + addBytes <= this.limits.maxBytes;
  let usage = await this.measure(partitionDir);
  if (fits(usage)) return null;
  await this.reclaimIn(partitionDir, true, target);
  usage = await this.measure(partitionDir);
  if (fits(usage)) return null;
  const limit = usage.entries + addEntries > this.limits.maxEntries ? 'entries' : 'bytes';
  return { status: 'refused', reason: 'capacity', limit, usage, limits: this.limits };
}

/** Entries are directories; bytes are every data file present, orphans included. */
export async function measure(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
): Promise<OfflineQueueUsage> {
  let entries = 0;
  let bytes = 0;
  for (const name of await listNames(partitionDir, 'directory')) {
    const dir = await getDir(partitionDir, name);
    if (!dir) continue;
    entries += 1;
    for (const file of await listNames(dir, 'file')) {
      if (file === JOURNAL_FILE) continue;
      bytes += (await getFile(dir, file))?.size ?? 0;
    }
  }
  return { entries, bytes };
}

/**
 * Removes, under the partition lock: entry directories without a journal
 * (a staging that never committed), data files the journal does not name,
 * the data of a published generation, and published entries past their
 * retention (any age under `pressure`; a tombstone keeps reporting them
 * published). A journal that never committed (`corrupt`) counts as no
 * journal. Provisional entries and journals of another binding or layout
 * are never removed. Of `protect` (the entry being staged), only data
 * files its journal does not name are removed (all of them when it has no
 * committed journal): its journal and current data stay. A published
 * entry's data is removed before its tombstone is written, so the
 * tombstone write fits in the room the data frees.
 */
export async function reclaimIn(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  pressure: boolean,
  protect?: string,
): Promise<OfflineQueueReclaimResult> {
  const result: OfflineQueueReclaimResult = { removedEntries: 0, removedFiles: 0, freedBytes: 0 };
  const unfinished: Array<{ dir: OfflineQueueDirectoryHandle; name: string; record: JournalRecord }> = [];
  const now = Date.now();
  for (const name of await listNames(partitionDir, 'directory')) {
    const dir = await getDir(partitionDir, name);
    if (!dir) continue;
    const files = await listNames(dir, 'file');
    const dataBytes = async (file: string) => (await getFile(dir, file))?.size ?? 0;
    const read = await this.inspectJournal(dir);
    if (read.state === 'ok' && read.cancelled) {
      // Out of storage, its bytes are freed and its removal is retried once
      // the rest of the partition has been reclaimed (that may make room).
      try {
        await this.finishCancelled(partitionDir, dir, name, read.record, result);
      } catch (error) {
        if (!isQuotaError(error)) throw error;
        unfinished.push({ dir, name, record: read.record });
      }
      continue;
    }
    if (name === protect) {
      if (read.state === 'foreign') continue;
      // Without a committed journal (a first staging that crashed before
      // it), no file of the entry is named by anything: all its data goes,
      // so the restage that follows is not refused for its own remains.
      const named = read.state === 'ok' ? read.record.current.dataFile : undefined;
      for (const file of files) {
        if (file === JOURNAL_FILE || file === named) continue;
        result.freedBytes += await dataBytes(file);
        await this.removePath(dir, file);
        result.removedFiles += 1;
      }
      continue;
    }
    if (read.state === 'missing' || read.state === 'corrupt') {
      for (const file of files) if (file !== JOURNAL_FILE) result.freedBytes += await dataBytes(file);
      await this.removePath(partitionDir, name, true);
      result.removedEntries += 1;
      continue;
    }
    if (read.state !== 'ok') continue;
    const record = read.record;
    const cur = record.current;
    if (cur.phase === 'published' && (pressure || now - Date.parse(record.updatedAt) >= this.terminalRetentionMs)) {
      // Its data goes first: out of storage, the tombstone write below
      // needs the room the data frees. A crash in between leaves a
      // published journal without data, which nothing reads and the next
      // reclamation removes the same way.
      for (const file of files) {
        if (file === JOURNAL_FILE) continue;
        result.freedBytes += await dataBytes(file);
        await this.removePath(dir, file);
      }
      await removeRecorded.call(this, partitionDir, name, record);
      result.removedEntries += 1;
      continue;
    }
    let changed = false;
    for (const file of files) {
      if (file === JOURNAL_FILE) continue;
      const keep = file === cur.dataFile && cur.phase !== 'published';
      if (keep) continue;
      result.freedBytes += await dataBytes(file);
      await this.removePath(dir, file);
      result.removedFiles += 1;
      if (file === cur.dataFile) {
        cur.dataRemoved = true;
        changed = true;
      }
    }
    if (changed) await this.writeRecord(dir, record);
  }
  for (const { dir, name, record } of unfinished) {
    try {
      await this.finishCancelled(partitionDir, dir, name, record, result);
    } catch (error) {
      // Still recorded as cancelled: the next reclamation finishes it.
      if (!isQuotaError(error)) throw error;
    }
  }
  return result;
}

// ---- recovery actions (docs/queue-recovery.md) ----
type QueueAction = NonNullable<PartitionMeta['action']>;
type Dir = OfflineQueueDirectoryHandle;
const unrecoverable = (reason: string) => new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', reason, { reason: 'recovery' });

/** Removes an entry's directory under a remove action committed before its tombstone and migration marks. */
async function removeRecorded(this: QueueContext, partitionDir: Dir, name: string, record: JournalRecord) {
  const action: QueueAction = { kind: 'remove', key: name, entryId: record.entryId, operationId: record.current.operationId, generation: record.current.generation };
  const meta = await this.loadMeta(partitionDir);
  if (meta.action && (['kind', 'key', 'entryId', 'operationId', 'generation'] as const).some((field) => meta.action![field] !== action[field])) throw unrecoverable('Another recovery action is pending');
  await this.writeMeta(partitionDir, { ...meta, action });
  await this.noteRemoval(partitionDir, [record]);
  await this.removePath(partitionDir, name, true);
  await clearAction.call(this, partitionDir, action);
}

/** Clears `action` (any kind of its operation) once the data it removes is gone: the generation's bytes in `kept` (beside a replaced journal), else its directory. */
async function clearAction(this: QueueContext, partitionDir: Dir, action: QueueAction, kept?: Dir) {
  if (kept ? await getFile(kept, `g${action.generation}.bin`) : await getDir(partitionDir, action.key)) throw unrecoverable('Recovery could not remove its data');
  const { action: pending, ...meta } = await this.loadMeta(partitionDir);
  if (pending && (['key', 'entryId', 'operationId', 'generation'] as const).some((field) => pending[field] !== action[field])) throw unrecoverable('Another recovery action is pending');
  if (pending) await this.writeMeta(partitionDir, meta);
}

/**
 * Publishes a create whose journal committed, staged with intact bytes (retiring the publication it replaced);
 * rolls any other create or abort back, keeping a replaced journal and the reservation;
 * finishes a remove once its journal is verified. Anything else fails closed.
 */
async function recoverAction(this: QueueContext, partitionDir: Dir, strict: () => void): Promise<void> {
  const meta = await this.loadMeta(partitionDir);
  const action = meta.action;
  if (!action) return;
  strict();
  await this.state.txFence!();
  if (action.key !== (await this.entryKey(action.entryId))) throw unrecoverable('A pending action names another entry key');
  const dir = await getDir(partitionDir, action.key);
  const read: JournalRead = dir ? await this.inspectJournal(dir) : { state: 'missing' };
  const record = read.state === 'ok' && read.record.entryId === action.entryId ? read.record : undefined;
  const cur = record?.current, file = `g${action.generation}.bin`, rollback = action.kind === 'create' || action.kind === 'abort';
  const exact = cur?.operationId === action.operationId && cur.generation === action.generation;
  const names = dir ? await listNames(dir, 'file') : [];
  if (dir && ((await listNames(dir, 'directory')).length || names.some((name) => name !== JOURNAL_FILE && name !== cancelMarker(action.operationId) && !(Number(/^g(\d+)\.bin$/.exec(name)?.[1]) <= action.generation)))) throw unrecoverable('Unexpected files in a recovered entry'); // only the journal, the operation's cancel marker and bytes up to its generation
  const roomy = (write: () => Promise<unknown>) => write().catch(async (error) => { // on a full disk, bytes no record needs (published, cancelled, unnamed) go, then one retry
    if (!isQuotaError(error)) throw error;
    for (const key of await listNames(partitionDir, 'directory')) { const other = (await getDir(partitionDir, key))!, read = await this.inspectJournal(other);
      if (read.state === 'ok') for (const name of await listNames(other, 'file')) if (/^g\d+\.bin$/.test(name) && (read.cancelled || read.record.current.phase === 'published' || name !== read.record.current.dataFile)) await this.removePath(other, name); }
    await write();
  });
  if (action.kind === 'create' && exact) {
    const { retires } = action as { retires?: OfflineQueueEntry };
    if (cur!.phase !== 'staged' || cur!.dispatched || (read.state === 'ok' && read.cancelled) || (await getFile(dir!, file))?.size !== cur!.size || (retires &&
        (retires.entryId !== action.entryId || retires.phase !== 'published' || !(retires.generation < action.generation)))) throw unrecoverable('A committed staging cannot be verified');
    const tombstones = retires ? [...meta.tombstones.filter((t) => t.entryId !== retires.entryId || t.generation !== retires.generation),
      { entryId: retires.entryId, generation: retires.generation, removedAt: new Date().toISOString(), entry: retires }] : meta.tombstones;
    for (const name of names) if (name !== file && name.endsWith('.bin')) await this.removePath(dir!, name); // the replaced bytes make room
    delete meta.action;
    await roomy(() => this.writeMeta(partitionDir, { ...meta, tombstones }));
    return;
  }
  if (rollback ? exact || (read.state === 'ok' ? !(cur && cur.generation < action.generation) : read.state !== 'missing')
      : action.kind !== 'remove' || (read.state === 'ok' ? !exact : read.state !== 'missing')) throw unrecoverable(`A pending ${action.kind} action does not match its journal`);
  for (const name of names) if (rollback ? name === file : name !== JOURNAL_FILE) await this.removePath(dir!, name); // no exact journal can publish these (the lock is held): freed before any metadata write
  if (action.kind === 'remove' && record) await roomy(() => this.noteRemoval(partitionDir, [record]));
  const kept = rollback && record ? dir! : undefined;
  if (!kept && dir) await this.removePath(partitionDir, action.key, true);
  await roomy(() => clearAction.call(this, partitionDir, action, kept));
}
