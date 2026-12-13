import type { PendingLocalSourceMetadata } from '../preprocessing/types.js';
import {
  type OfflineQueuePhase,
  type OfflineQueuePending,
  type OfflineQueuePartition,
  type OfflineQueueEntry,
  type OfflineQueueProcessResult,
  OfflineQueueError,
  type OfflineQueueLockCoordinator,
  type OfflineQueueDirectoryHandle,
  type OfflineQueueChannel,
  type OfflineQueueErrorCode,
} from './queue-contract.js';
import type { UploadResult } from '../types.js';
import { OPFSStore, type PendingUpload } from './opfs-store.js';
import { isConfirmedSessionEnd, isReplayScope, isValidIdempotencyKey } from '../upload-manager.js';

/**
 * Durable, principal-scoped offline queue.
 *
 * Each queue instance is bound to one partition (a service and a principal or
 * guest namespace) for its whole life. Every journal write, replay claim and
 * cleanup runs under one exclusive lock per partition, shared by every tab of
 * the origin. Each entry is processed under its own exclusive lock, taken only
 * when free, so two tabs never drive one entry at once and a tab that closes
 * releases it to the next. See the FileFn offline documentation for the full
 * contract.
 */
export const JOURNAL_VERSION = 1;

export const JOURNAL_FILE = 'journal.json';

export const PARTITION_META_FILE = 'partition.json';

export const LAYOUT_DIR = 'v1';

export const ID_MAX_LENGTH = 512;

export interface GenerationState {
  generation: number;
  operationId: string;
  dataFile: string;
  dataRemoved?: boolean;
  fileId: string;
  policy: string;
  fileName: string;
  mimeType: string;
  size: number;
  metadata?: Record<string, unknown>;
  localSource: PendingLocalSourceMetadata;
  /**
   * `scope`: the account scope of every replay of the generation, under any
   * key, journaled with the claim of its first upload step before any request
   * (see `OfflineQueueUploader.replayScope`). Never changed afterwards.
   */
  replay: { idempotencyKey: string; retiredKeys: string[]; scope?: string };
  /**
   * Hooks this generation needs: recorded when it is staged, and joined by
   * the writing instance's hooks with every write while it is not final (see
   * writeRecord), so no instance skips a step another one requires.
   */
  requires: { verify: boolean; publish: boolean };
  /** Set with each move to `publishing`; manual outcomes must name it. */
  publicationAttempt?: string;
  attempts: number;
  phase: OfflineQueuePhase;
  claim?: { instanceId: string; at: string };
  /**
   * Set in the transaction of the upload's guard (`assertPrincipal`) that
   * first admits a request of the generation, immediately before that request
   * goes out (after its credentials resolved; `checkPrincipal` never sets it);
   * never cleared. An `uploadFile` abort removes only a generation without
   * it (see `abortStaged`).
   */
  dispatched?: true;
  upload?: UploadResult;
  /**
   * `byHook`: a verify hook decided it. A generation verified without one
   * (none was required then) is verified again by the hook before publication
   * once an instance with a verifier joins its requirements.
   */
  verification?: { verified: boolean; reason?: string; byHook?: boolean };
  publication?: { result?: unknown };
  pending?: OfflineQueuePending;
  error?: { code?: string; message: string };
}

export interface JournalRecord {
  journalVersion: typeof JOURNAL_VERSION;
  binding: OfflineQueuePartition & { partitionId: string };
  entryId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  current: GenerationState;
  /**
   * `admission`: the staging hold of an `uploadFile` call, owned by the Web
   * Lock that call holds (`admissionLockName`). Once that lock is free (the
   * call returned, its queue was disposed, its tab closed or crashed) the
   * hold no longer applies and the next plan removes it (`planStep`).
   */
  holds: Array<{ holdId: string; generation: number; operationId: string; admission?: true }>;
  /** The admission (see `LegacyClaim`) that wrote this migrated generation. */
  migrationAdmission?: string;
  /**
   * The legacy upload this generation was migrated from, as its hashed
   * legacy root and upload ID (never inherited by a later generation).
   */
  migratedFrom?: string;
  /** The legacy replay key this generation took over, if any. */
  migratedKey?: string;
}

/** A published generation whose journal was removed, kept so waiters in other tabs still see it published. */
export interface Tombstone {
  entryId: string;
  generation: number;
  removedAt: string;
  entry: OfflineQueueEntry;
}

/**
 * Partition-wide state: the last generation handed out (so a removed entry's
 * numbers are never reused), legacy uploads whose migrated entry was removed
 * (so they are never admitted again), and tombstones of removed published
 * generations.
 */
export interface PartitionMeta {
  journalVersion: typeof JOURNAL_VERSION;
  partitionId: string;
  lastGeneration: number;
  migrated: string[];
  /**
   * Legacy replay keys that are never taken over again: those of migrated
   * generations that are gone since (each key is taken over once; keys of
   * present generations are in their journals), and keys several legacy
   * uploads shared.
   */
  migratedKeys: string[];
  tombstones: Tombstone[];
  /**
   * The partition revision: raised once by every transaction that changes the
   * partition, before its first journal write or removal, and read by every
   * transaction. The partition lock serializes transactions, so it orders
   * every read of the partition, whatever entries it saw (see
   * `seenRevision`).
   */
  revision: number;
  /**
   * Names the revision sequence. A meta rebuilt after its content was lost
   * starts a new epoch, so a revision number reused after the rebuild never
   * matches one an earlier read saw (revisions are compared as
   * `epoch:revision` tokens). Absent in a meta written before epochs: ''.
   */
  epoch?: string;
  /** The one recovery slot (docs/queue-recovery.md): only its kind's completion or rollback at `key`, where a create or abort may find the generation it replaces. A journal sits beside its tombstone only during its removal. */
  action?: { kind: 'create' | 'abort' | 'remove' | 'cleanup'; key: string; entryId: string; operationId: string; generation: number };
}

export const MAX_TOMBSTONES = 64;

export type JournalRead =
  // `cancelled`: the generation's cancellation is recorded (see `cancelIn`). `missing`: absent or empty.
  { state: 'ok'; record: JournalRecord; cancelled?: true } | { state: 'missing' | 'corrupt' | 'foreign' | 'invalid' };

/** Frames a record as its payload's SHA-256 on one line, then the exact UTF-8 JSON payload. */
export const frameRecord = (value: unknown): Promise<string> => ((payload: string) => sha256Hex(payload).then((sum) => `${sum}\n${payload}`))(JSON.stringify(value));

/** Verifies the frame before parsing: `undefined` when absent or empty, `null` when damaged. */
async function readRecord(text: string | null): Promise<unknown> {
  if (!text) return undefined;
  if (text[64] !== '\n' || (await sha256Hex(text.slice(65))) !== text.slice(0, 64)) return null;
  try { return JSON.parse(text.slice(65)) as unknown; } catch { return null; }
}

const isCounter = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= ID_MAX_LENGTH;
const isStoredHold = (hold: OfflineQueueEntry['holds'][number]): boolean => Boolean(hold && isId(hold.holdId) && isCounter(hold.generation, 1));
const QUEUE_PHASES: ReadonlySet<unknown> = new Set<OfflineQueuePhase>([
  'staged', 'uploading', 'uploaded', 'verifying', 'verified', 'publishing', 'published', 'rejected', 'failed']);

function hasEntryFields(entry: Partial<OfflineQueueEntry>): boolean {
  return isId(entry.operationId) && isId(entry.fileId) && typeof entry.policy === 'string' &&
    typeof entry.fileName === 'string' && typeof entry.mimeType === 'string' && isCounter(entry.size) && isCounter(entry.attempts);
}

const hasStoredUpload = ({ fileId, upload }: Pick<OfflineQueueEntry, 'upload' | 'fileId'>): boolean =>
  upload?.fileId === fileId && typeof upload?.versionId === 'string' && upload.versionId.length > 0;

export async function decodeJournal(text: string | null, partitionId: string, identity: string): Promise<JournalRead> {
  const record = await readRecord(text) as Partial<JournalRecord> | null | undefined;
  if (!record || typeof record.journalVersion !== 'number') return { state: record === undefined ? 'missing' : 'corrupt' };
  if (record.journalVersion !== JOURNAL_VERSION || record.binding?.partitionId !== partitionId) return { state: 'foreign' };
  try { if (partitionIdentity(normalizeOfflineQueuePartition(record.binding)) !== identity) return { state: 'foreign' }; } catch { return { state: 'foreign' }; }
  const cur = record.current;
  if (!isId(record.entryId) || !isCounter(record.revision) || !cur || !isCounter(cur.generation, 1) || !hasEntryFields(cur) ||
      cur.dataFile !== `g${cur.generation}.bin` || !QUEUE_PHASES.has(cur.phase) || cur.localSource?.opfsDataFile !== cur.dataFile ||
      ((cur.phase === 'publishing' || cur.publicationAttempt !== undefined) && !isId(cur.publicationAttempt)) || ![undefined, true].includes(cur.dispatched) || ![undefined, true, false].includes(cur.dataRemoved) ||
      typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string' || publicationResult(cur.publication) === NOT_JSON ||
      !Array.isArray(record.holds) || !record.holds.every((hold) => isStoredHold(hold) &&
        hold.generation === cur.generation && hold.operationId === cur.operationId && [undefined, true].includes(hold.admission)) ||
      !isValidIdempotencyKey(cur.replay?.idempotencyKey) || (cur.replay.scope !== undefined && !isReplayScope(cur.replay.scope)) ||
      !Array.isArray(cur.replay.retiredKeys) || !cur.replay.retiredKeys.every((key) => isValidIdempotencyKey(key) && key !== cur.replay.idempotencyKey) ||
      ((cur.upload !== undefined || ['uploaded', 'verifying', 'verified', 'publishing', 'published'].includes(cur.phase)) && !hasStoredUpload(cur)) ||
      (['verified', 'publishing', 'published'].includes(cur.phase) && cur.verification?.verified !== true) || (cur.verification !== undefined &&
        (typeof cur.verification?.verified !== 'boolean' || ![undefined, true, false].includes(cur.verification.byHook) || !['undefined', 'string'].includes(typeof cur.verification.reason))) ||
      (cur.requires !== undefined && (typeof cur.requires?.verify !== 'boolean' || typeof cur.requires.publish !== 'boolean'))) return { state: 'invalid' };
  cur.requires ??= { verify: true, publish: true };
  return { state: 'ok', record: record as JournalRecord };
}

export type PartitionMetaRead = { state: 'ok'; meta: PartitionMeta } | { state: 'missing' | 'corrupt' | 'foreign' | 'invalid' }
  | { state: 'unrecoverable'; reason: string };

// Pass every journal read under the partition lock by key, and `established` if any queue evidence exists. Never rebuild after a failed read.
export async function decodePartitionMeta(text: string | null, partitionId: string,
  journals: Readonly<Record<string, JournalRead>>, established = false): Promise<PartitionMetaRead> {
  const unrecoverable = (reason: string): PartitionMetaRead => ({ state: 'unrecoverable', reason });
  const meta = await readRecord(text) as Partial<PartitionMeta> | null | undefined;
  if (meta === undefined) return established || Object.keys(journals).length ? unrecoverable('Partition metadata is missing with existing queue evidence') : { state: 'missing' };
  if (!meta || typeof meta.partitionId !== 'string') return { state: 'corrupt' };
  if (meta.partitionId !== partitionId || ![undefined, JOURNAL_VERSION].includes(meta.journalVersion)) return { state: 'foreign' };
  let { lastGeneration } = meta;
  const { revision = 0, action } = meta;
  if (!isCounter(lastGeneration) || !isCounter(revision) || (meta.epoch !== undefined && typeof meta.epoch !== 'string') ||
      ![meta.migrated, meta.migratedKeys].every((ids) => ids === undefined || (Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) ||
      (action !== undefined && !(action && ['create', 'abort', 'remove', 'cleanup'].includes(action.kind) && isId(action.key) && isId(action.entryId) &&
        isId(action.operationId) && isCounter(action.generation, 1)))) return { state: 'invalid' };
  if (meta.tombstones !== undefined && !Array.isArray(meta.tombstones)) return unrecoverable('Partition tombstones are unreadable');
  const storedTombstones = meta.tombstones ?? [];
  const evidence = action ? [action.generation] : [], keyed = new Set<string>();
  for (const row of storedTombstones) {
    const own = [row?.generation, row?.entry?.generation].filter((generation) => isCounter(generation, 1));
    if (!own.length) return unrecoverable('Cannot establish generation history from a tombstone');
    for (const generation of [...own, ...(Array.isArray(row.entry?.holds) ? row.entry.holds.map((hold) => hold?.generation) : [])]) if (isCounter(generation, 1)) evidence.push(generation);
  }
  const snapshots = storedTombstones.filter((tombstone) =>
    isId(tombstone.entryId) && isCounter(tombstone.generation, 1) &&
    tombstone.entry?.entryId === tombstone.entryId && tombstone.entry.generation === tombstone.generation &&
    typeof tombstone.removedAt === 'string' && typeof tombstone.entry.createdAt === 'string' &&
    typeof tombstone.entry.updatedAt === 'string' && hasEntryFields(tombstone.entry) &&
    tombstone.entry.verification?.verified === true && ['undefined', 'string'].includes(typeof tombstone.entry.verification.reason) && hasStoredUpload(tombstone.entry) &&
    publicationResult(tombstone.entry.publication) !== NOT_JSON && tombstone.entry.phase === 'published' && tombstone.entry.state === 'published' &&
    Array.isArray(tombstone.entry.holds) && tombstone.entry.holds.every((hold) => isStoredHold(hold) && hold.generation === tombstone.generation));
  // A row whose outer and entry fields agree retires its generation for every operation; the operation only tells disagreeing rows apart.
  const removed = new Set(storedTombstones.flatMap(({ entryId, generation, entry }) => (entryId === entry?.entryId && generation === entry?.generation
    ? [[entryId, null, generation]] : isId(entry?.operationId) ? [[entryId, entry.operationId, generation], [entry.entryId, entry.operationId, entry.generation]] : []).map((id) => JSON.stringify(id))));
  const isRetired = (entryId: unknown, operationId: unknown, generation: unknown) => [operationId, null].some((id) => removed.has(JSON.stringify([entryId, id, generation])));
  if (action && ['create', 'abort'].includes(action.kind) && isRetired(action.entryId, action.operationId, action.generation)) return unrecoverable('A pending action names a retired generation');
  const entries: Array<Pick<OfflineQueueEntry, 'entryId' | 'operationId' | 'generation' | 'fileId' | 'upload'>> = snapshots.map(({ entry }) => entry);
  for (const [key, journal] of Object.entries(journals)) {
    const pending = action?.key === key && action.kind !== 'cleanup' ? action : undefined;
    if (pending && journal.state === 'missing') continue;
    const record = journal.state === 'ok' && journal.record.binding.partitionId === partitionId ? journal.record : undefined;
    const { generation = 0, operationId } = record?.current ?? {};
    const exact = action?.entryId === record?.entryId && action?.operationId === operationId && action?.generation === generation;
    const retired = isRetired(record?.entryId, operationId, generation);
    if (!record || keyed.size === keyed.add(record.entryId).size || (pending ? (exact ? pending.kind !== 'remove' && retired : retired || pending.kind === 'remove' ||
        pending.entryId !== record.entryId || generation >= pending.generation) : exact || retired || action?.key === key ||
        (action?.entryId === record.entryId && (action.kind !== 'cleanup' || generation <= action.generation)))) return unrecoverable('Cannot establish generation history from an unverified journal');
    entries.push({ ...record.current, entryId: record.entryId });
  }
  const generations = new Map<number, string>();
  for (const { generation, entryId, operationId, fileId, upload } of entries) {
    const owner = JSON.stringify([entryId, operationId, fileId, upload?.versionId]);
    if ((generations.has(generation) && generations.get(generation) !== owner) ||
        (action?.generation === generation && (action.entryId !== entryId || action.operationId !== operationId))) return unrecoverable(`Conflicting identities for generation ${generation}`);
    generations.set(generation, owner);
    evidence.push(generation);
  }
  lastGeneration = evidence.reduce((max, generation) => Math.max(max, generation), lastGeneration);
  if (lastGeneration === Number.MAX_SAFE_INTEGER) return unrecoverable('Queue generation counter is exhausted');
  return { state: 'ok', meta: { journalVersion: JOURNAL_VERSION, partitionId, lastGeneration,
    migrated: meta.migrated ?? [], migratedKeys: meta.migratedKeys ?? [], tombstones: snapshots, revision, epoch: meta.epoch ?? '', ...(action && { action }) } };
}

/**
 * An empty file in an entry's directory recording that the generation with
 * this operation is cancelled. Written when storage is too full for the
 * journal writes of a cancellation, before any of its bytes go: it takes no
 * room, survives rewrites of the journal, and names one generation only.
 */
export function cancelMarker(operationId: string): string {
  return `cancelled.${operationId}`;
}

/**
 * An empty file in the partition directory, `revision.<n>`, that raises the
 * partition revision to at least `n` when storage is too full for the meta
 * write (see `bumpRevision`): it takes no room, and the revision read is the
 * highest of the meta's and these. A later meta write above them clears them.
 */
export const REVISION_MARK_PREFIX = 'revision.';

export function revisionMarkValue(name: string): number | undefined {
  if (!name.startsWith(REVISION_MARK_PREFIX)) return undefined;
  const value = Number(name.slice(REVISION_MARK_PREFIX.length));
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export type StepKind = 'upload' | 'verify' | 'publish' | 'reconcile-publication';

export type Plan =
  | { kind: 'done'; result: OfflineQueueProcessResult }
  | { kind: 'continue' }
  /** The upload step needs the uploader's current replay scope (resolved outside the lock): plan again with it. */
  | { kind: 'resolve-scope'; generation: number; operationId: string }
  /** A step started: `running` is its upload or hook, invoked right after its claim was journaled. */
  | {
      kind: StepKind;
      record: JournalRecord;
      controller: AbortController;
      release: () => void;
      running: Promise<unknown>;
    };

/**
 * Checked right before every durable effect of a transaction (a journal,
 * meta or data file commit, or a removal) and before a read is returned:
 * throws FILEFN_QUEUE_DISPOSED, an AbortError when the pass's signal aborted,
 * or FILEFN_QUEUE_PRINCIPAL_MISMATCH.
 */
export type Fence = () => Promise<void>;

export function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > ID_MAX_LENGTH) {
    throw new OfflineQueueError(
      'FILEFN_QUEUE_INVALID_INPUT',
      `${field} must be a non-empty string of at most ${ID_MAX_LENGTH} characters`,
      { field },
    );
  }
  return value;
}

/**
 * Validates and copies a partition into a frozen object, so neither later
 * changes to the caller's object nor changes to the copy (exposed as
 * `queue.partition` and to hooks) can redirect the queue's binding.
 */
export function normalizeOfflineQueuePartition(partition: OfflineQueuePartition): OfflineQueuePartition {
  if (!partition || typeof partition !== 'object' || !partition.principal || typeof partition.principal !== 'object') {
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'partition needs a serviceId and a principal', {
      field: 'partition',
    });
  }
  const serviceId = requireId(partition.serviceId, 'serviceId');
  const principal = partition.principal;
  if (principal.kind === 'user') {
    return Object.freeze({
      serviceId,
      principal: Object.freeze({
        kind: 'user' as const,
        principalId: requireId(principal.principalId, 'principal.principalId'),
        ...(principal.tenantId !== undefined ? { tenantId: requireId(principal.tenantId, 'principal.tenantId') } : {}),
      }),
    });
  }
  if (principal.kind === 'guest') {
    return Object.freeze({
      serviceId,
      principal: Object.freeze({
        kind: 'guest' as const,
        namespace: requireId(principal.namespace, 'principal.namespace'),
      }),
    });
  }
  throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', "principal.kind must be 'user' or 'guest'", {
    field: 'principal.kind',
  });
}

/** Unambiguous identity of a partition: each part is a separate JSON array item. */
export function partitionIdentity(partition: OfflineQueuePartition): string {
  const p = partition.principal;
  return JSON.stringify([
    'filefn-offline-queue',
    partition.serviceId,
    p.kind,
    p.kind === 'user' ? p.principalId : p.namespace,
    p.kind === 'user' ? (p.tenantId ?? null) : null,
  ]);
}

export async function sha256Hex(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', 'crypto.subtle is required for the offline queue');
  }
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  } catch (error) {
    throw new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', 'crypto.subtle could not hash a queue name', {
      reason: error instanceof Error ? error.name : 'unknown',
    });
  }
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hasSecureRandom(): boolean {
  const cryptoApi = globalThis.crypto;
  return typeof cryptoApi?.randomUUID === 'function' || typeof cryptoApi?.getRandomValues === 'function';
}

// Mints operation, hold and idempotency identifiers, so only a
// cryptographically secure generator is used. Without one the queue reports
// itself not durable (see `capabilities`) and its durable operations refuse.
export function randomId(prefix: string): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return `${prefix}_${cryptoApi.randomUUID().replaceAll('-', '')}`;
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  throw new OfflineQueueError(
    'FILEFN_QUEUE_STORAGE_UNAVAILABLE',
    'A secure random generator (crypto) is required for the offline queue',
  );
}

export function webLocksCoordinator(): OfflineQueueLockCoordinator | undefined {
  const locks =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { locks?: { request?: (...args: unknown[]) => Promise<unknown> } }).locks
      : undefined;
  if (!locks || typeof locks.request !== 'function') {
    return undefined;
  }
  return {
    request: <T>(
      name: string,
      options: { ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: unknown) => Promise<T>,
    ) => {
      // Web Locks refuse ifAvailable together with a signal.
      const lockOptions = options.ifAvailable
        ? { mode: 'exclusive', ifAvailable: true }
        : { mode: 'exclusive', ...(options.signal ? { signal: options.signal } : {}) };
      return locks.request!(name, lockOptions, callback) as Promise<T>;
    },
  };
}

export function opfsRootProvider(): (() => Promise<OfflineQueueDirectoryHandle>) | undefined {
  if (!OPFSStore.isSupported()) {
    return undefined;
  }
  return async () =>
    (await (navigator.storage as StorageManager).getDirectory()) as unknown as OfflineQueueDirectoryHandle;
}

export function defaultChannel(name: string): OfflineQueueChannel | undefined {
  if (typeof BroadcastChannel !== 'function') return undefined;
  const channel = new BroadcastChannel(name);
  // Never keeps a Node process alive on its own.
  (channel as unknown as { unref?: () => void }).unref?.();
  return channel as unknown as OfflineQueueChannel;
}

export const LEGACY_CLAIMS_DIR = 'filefn-offline-legacy-claims';

/**
 * Written (shared by every queue root, partition and tab of the legacy
 * directory) before a legacy upload's entry: the one destination that
 * admits it. A retry at that destination recovers this admission (its entry
 * ID); any other destination is refused as already-migrated.
 */
export interface LegacyClaim {
  v: 2;
  partitionId: string;
  /** The queue's `rootDir`: the same partition under another root is another destination. */
  queueRoot: string;
  entryId: string;
  uploadSessionId: string;
  admissionId: string;
  /**
   * The legacy record this admission took (`legacyIncarnation`). A record
   * rewritten under the same upload ID since is another incarnation: it is
   * never admitted under this claim and never removed by its cleanup.
   */
  incarnation: string;
}

/**
 * Identifies one incarnation of a legacy record: its metadata (the retry
 * count, which the legacy SDK bumps in place, aside) and its bytes.
 */
export async function legacyIncarnation(upload: PendingUpload): Promise<string> {
  const { retryCount: _retryCount, fileData, ...metadata } = upload;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', 'crypto.subtle is required for the offline queue');
  }
  const data = Array.from(new Uint8Array(await subtle.digest('SHA-256', fileData)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  // Code-unit order, as the fingerprint has always used (not locale order).
  const fields = Object.keys(metadata)
    .sort((x, y) => Number(x > y) - Number(x < y))
    .map((name) => [name, (metadata as Record<string, unknown>)[name]]);
  return sha256Hex(JSON.stringify([fields, data]));
}

export function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error.name === 'NotFoundError' || error.name === 'TypeMismatchError');
}

export function isQuotaError(error: unknown): boolean {
  return error instanceof Error && error.name === 'QuotaExceededError';
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function abortError(): Error {
  return new DOMException('Aborted', 'AbortError');
}

export async function getDir(
  parent: OfflineQueueDirectoryHandle,
  name: string,
): Promise<OfflineQueueDirectoryHandle | null> {
  try {
    return await parent.getDirectoryHandle(name);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function getFile(dir: OfflineQueueDirectoryHandle, name: string): Promise<Blob | null> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function writeFile(
  dir: OfflineQueueDirectoryHandle,
  name: string,
  data: ArrayBuffer | string,
  fence?: Fence,
): Promise<void> {
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  try {
    await writable.write(data);
    // Checked after every preparatory await: a stopped or switched pass never commits.
    await fence?.();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
  // OPFS commits a writable atomically on close: readers see the old or the new content.
  await writable.close();
}

export async function hasFile(dir: OfflineQueueDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

export async function removeEntry(dir: OfflineQueueDirectoryHandle, name: string, recursive = false): Promise<void> {
  try {
    await dir.removeEntry(name, { recursive });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export async function listNames(dir: OfflineQueueDirectoryHandle, kind: 'file' | 'directory'): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of dir.values()) {
    if (entry.kind === kind) names.push(entry.name);
  }
  return names;
}

/**
 * Runs `fn` with one signal that aborts once any of `signals` does
 * (`AbortSignal.any` where it exists, else a linked controller whose
 * listeners are removed when `fn` settles).
 */
export async function withLinkedSignal<T>(
  signals: ReadonlyArray<AbortSignal | undefined>,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const live = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (live.length === 1) return fn(live[0]!);
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return fn(any.call(AbortSignal, live));
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (live.some((signal) => signal.aborted)) controller.abort();
  else for (const signal of live) signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn(controller.signal);
  } finally {
    for (const signal of live) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Settles with `promise`, or rejects with AbortError once `signal` aborts, so a
 * disposed or cancelled entry stops waiting on an upload or hook that ignores
 * its signal. Whatever that work returns later is never written.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      // Its outcome is discarded; a rejection is never left unhandled.
      promise.catch(() => {});
      return onAbort();
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Runs app code that the queue awaits before any effect (no request sent, no
 * hook started), raced with every given signal: the first abort rejects with
 * AbortError at once, aborts the signal handed to `fn`, and discards whatever
 * `fn` settles with later. So a callback that ignores its signal and never
 * settles cannot keep the partition lock (another tab's work) or the entry
 * lock after a disposal or an abort.
 *
 * The one path for every such callback:
 * - `currentPrincipal`, in every principal check (`principalMatches`: the
 *   fences under the partition and entry locks, waiter and event delivery);
 * - `uploader.replayScope` (the client's `offline.replayAccount`), in
 *   `resolveReplayScope`;
 * - `offline.getAuthHeaders`, before each request of the built-in replay
 *   uploader (`replayUploader` in the client).
 * Uploads and hooks that may already have taken effect are not covered: their
 * step keeps the entry lock until they settle (raced only to stop waiting).
 */
export function raceCallerCallback<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  signals: ReadonlyArray<AbortSignal | undefined>,
): Promise<T> {
  const controller = new AbortController();
  const live = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (live.some((signal) => signal.aborted)) {
    controller.abort();
    return Promise.reject(abortError());
  }
  const onAbort = () => controller.abort();
  for (const signal of live) signal.addEventListener('abort', onAbort, { once: true });
  return raceAbort(
    invoke(() => fn(controller.signal)),
    controller.signal,
  ).finally(() => {
    for (const signal of live) signal.removeEventListener('abort', onAbort);
  });
}

export function toJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

export function errorInfo(error: unknown): { code?: string; message: string } {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return code ? { code, message } : { message };
}

export type UploadFailure =
  | { code?: unknown; status?: unknown; retryable?: unknown; details?: { retryable?: unknown } }
  | undefined;

/**
 * The session of the recorded key ended for good: an `upload/init` replay of
 * the key found it aborted or expired (the server reports a session with a
 * live completion as in progress). Nothing more can be sent under that key;
 * the generation starts again under a fresh one.
 */
export function isSessionEnded(error: unknown): boolean {
  // Only a confirmation the upload manager (or a custom uploader through
  // createUploadSessionEndedError) made: a server refusal carrying the code
  // proves nothing.
  return isConfirmedSessionEnd(error);
}

/**
 * Outcomes a replay under the same key settles: another tab completed, or is
 * completing, the same session; the server lost track of it; or a request
 * other than `upload/init` saw it expired or aborted, which a live completion
 * or a completion by another request can still overtake. The replay's
 * `upload/init` reports the session as it is: completed (reconciled), or
 * ended (then a fresh key is journaled).
 */
export const REPLAYABLE_CODES = new Set([
  // The replay's credentials resolve to another account than the scope its
  // first init pinned, or the server confirmed none: nothing was sent, and
  // the right account's replay under the same key settles it.
  'FILEFN_REPLAY_SCOPE_MISMATCH',
  'FILEFN_REPLAY_SCOPE_UNCONFIRMED',
  'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS',
  'FILEFN_UPLOAD_ALREADY_COMPLETED',
  'FILEFN_UPLOAD_INCOMPLETE',
  'FILEFN_SESSION_NOT_FOUND',
  'FILEFN_UPLOAD_EXPIRED',
  'FILEFN_UPLOAD_ABORTED',
  // The client's own code: a response that names it confirmed nothing (only
  // the upload manager's own confirmation retires a key), and the replay
  // under the same key settles it.
  'FILEFN_UPLOAD_SESSION_ENDED',
]);

/**
 * Statuses that say nothing final about the upload: authentication and
 * authorization (the credentials may belong to another account for a moment),
 * timeouts, locks, early data and rate limits.
 */
export const TRANSIENT_STATUSES = new Set([401, 403, 408, 423, 425, 429]);

/**
 * A failure that no replay with the same input can fix: a client-side input
 * error or FileFn's own 4xx refusal of the request (a FileFn error code).
 * Anything the server marks retryable, a replayable conflict, a transient
 * status, a 5xx, a network error, and a 4xx without a FileFn code (a signed
 * storage URL's 404 once FileFn completed or swept the session, a proxy's
 * answer) is not: it cannot settle the FileFn session, so the outcome stays
 * unknown until `upload/init` replays the same key.
 */
export function isPermanentUploadError(error: unknown): boolean {
  const failure = error as UploadFailure;
  if (failure?.code === 'FILEFN_CLIENT_FILE_ID_MISMATCH' || failure?.code === 'FILEFN_INVALID_FILE_ID') return true;
  if (failure?.retryable === true || failure?.details?.retryable === true) return false;
  if (typeof failure?.code !== 'string' || !failure.code.startsWith('FILEFN_')) return false;
  if (REPLAYABLE_CODES.has(failure.code)) return false;
  const status = failure?.status;
  if (typeof status === 'number') {
    return status >= 400 && status < 500 && !TRANSIENT_STATUSES.has(status);
  }
  return false;
}

/**
 * The replay uploader had no credentials for the queue's principal while the
 * principal still matched: this generation waits (`scope-unconfirmed`, no
 * attempt used) under the same key; the pass goes on with other entries.
 */
export const CREDENTIALS_UNAVAILABLE_ERROR = 'FILEFN_QUEUE_CREDENTIALS_UNAVAILABLE' satisfies OfflineQueueErrorCode;

export function isCredentialsUnavailable(error: unknown): boolean {
  return error instanceof OfflineQueueError && error.code === CREDENTIALS_UNAVAILABLE_ERROR;
}

export function isPrincipalMismatch(error: unknown): boolean {
  return error instanceof OfflineQueueError && error.code === 'FILEFN_QUEUE_PRINCIPAL_MISMATCH';
}

export function isHeld(error: unknown): boolean {
  return error instanceof OfflineQueueError && error.code === 'FILEFN_QUEUE_HELD';
}

export const NOT_JSON: unique symbol = Symbol('not-json');

/**
 * Whether `value` is JSON data that a JSON round trip keeps exactly: null,
 * booleans, strings, finite numbers, dense arrays and plain objects of such
 * values. Anything JSON.stringify would drop, convert or call (undefined
 * members, functions, symbols and symbol keys, NaN, Infinity and -0, a toJSON
 * method, class instances such as Date or Map, accessors, cycles) is not.
 */
export function isExactJson(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  // -0 would come back as 0.
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object') return false;
  if (seen.has(value) || seen.size >= 256) return false; // a cycle, or nesting too deep to check without exhausting the stack
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return false;
      const keys = Reflect.ownKeys(value);
      // Dense, and nothing but its indexes and length.
      if (keys.length !== value.length + 1) return false;
      for (let i = 0; i < value.length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (!descriptor || !('value' in descriptor) || !isExactJson(descriptor.value, seen)) return false;
      }
      return true;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!descriptor.enumerable || !('value' in descriptor)) return false;
      if (key === 'toJSON' || !isExactJson(descriptor.value, seen)) return false;
    }
    return true;
  } finally {
    seen.delete(value);
  }
}

/**
 * `value` as stored in a journal, or NOT_JSON when a JSON round trip would
 * change it in any way (see `isExactJson`): such a value confirms nothing.
 */
export function strictJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (!isExactJson(value, new Set())) return NOT_JSON;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Whether an outcome envelope (a publication hook's resolved value, a
 * reconcile hook's check, a manual publication outcome) is a plain object of
 * own, enumerable data properties with string keys. A Date, Map, array, class
 * instance or an object with accessors or symbol keys is not, so it confirms
 * nothing.
 */
export function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !('value' in descriptor)) return false;
  }
  return true;
}

/**
 * What a verify hook's resolved value decides: only a plain `{ verified: true }`
 * or `{ verified: false, reason? }` (a string reason) envelope decides; any
 * other value or key (`{ verified: true, ok: false }`, a class instance with
 * `verified: true`, ...) decides nothing (null).
 */
export function verificationOutcome(value: unknown): { verified: true } | { verified: false; reason: string } | null {
  if (!isPlainEnvelope(value)) return null;
  if (value.verified === true) return hasOnlyKeys(value, ['verified']) ? { verified: true } : null;
  if (value.verified !== false || !hasOnlyKeys(value, ['verified', 'reason'])) return null;
  if (value.reason !== undefined && typeof value.reason !== 'string') return null;
  return { verified: false, reason: value.reason ?? '' };
}

/** Whether a plain envelope has no own key outside `allowed`. */
export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/**
 * What a publication hook's resolved value confirms: published with its
 * JSON result, or nothing (NOT_JSON) for any value outside the contract.
 * Only `undefined` or a plain `{ result? }` envelope confirms; an optional
 * `published` flag must be `true`. Any other key (`{ published: false }`,
 * `{ ok: false }`, ...) confirms nothing, so the attempt stays provisional.
 */
export function publicationResult(value: unknown): { result?: unknown } | typeof NOT_JSON {
  if (value === undefined) return {};
  if (!isPlainEnvelope(value) || !hasOnlyKeys(value, ['result', 'published'])) return NOT_JSON;
  if ('published' in value && value.published !== true) return NOT_JSON;
  const result = strictJson(value.result);
  if (result === NOT_JSON) return NOT_JSON;
  return result === undefined ? {} : { result };
}

/**
 * Whether a plain envelope is a publication check: `{ published: true,
 * result? }` or `{ published: false }`, plus `extra` keys. Any other key, or
 * a `result` on an unpublished check, makes it no check at all.
 */
export function isPublicationCheck(value: Record<string, unknown>, extra: readonly string[] = []): boolean {
  if (value.published === true) return hasOnlyKeys(value, ['published', 'result', ...extra]);
  if (value.published === false) return hasOnlyKeys(value, ['published', ...extra]);
  return false;
}

/** A caller's key prefix: it must reach the server unchanged in a header. */
export function assertQueueKeyPrefix(key: string): void {
  if (!isValidIdempotencyKey(key, 200)) {
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'idempotencyKey must be 1-200 visible ASCII characters', {
      field: 'idempotencyKey',
    });
  }
}

/**
 * The key a new generation sends: unique to it, so no other generation (of
 * this entry or another, before or after a cancel or reclaim) can replay its
 * session. A migrated legacy upload may take over its own key instead (see
 * `stageBytes`).
 */
export function replayKey(prefix: string | undefined, operationId: string): string {
  return prefix ? `${prefix}:${operationId}` : randomId('idem');
}

/** Calls `fn` now, turning a synchronous throw into a rejection. */
export function invoke<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function isTerminalPhase(phase: OfflineQueuePhase): boolean {
  return phase === 'published' || phase === 'rejected' || phase === 'failed';
}

export function snapshot(record: JournalRecord): OfflineQueueEntry {
  const cur = record.current;
  return {
    entryId: record.entryId,
    generation: cur.generation,
    operationId: cur.operationId,
    fileId: cur.fileId,
    policy: cur.policy,
    fileName: cur.fileName,
    mimeType: cur.mimeType,
    size: cur.size,
    ...(cur.metadata !== undefined ? { metadata: cur.metadata } : {}),
    phase: cur.phase,
    state: cur.phase === 'published' ? 'published' : 'provisional',
    ...(cur.publicationAttempt ? { publicationAttemptId: cur.publicationAttempt } : {}),
    // An admission hold is the staging call's own, never one of the app's.
    holds: record.holds
      .filter((hold) => hold.operationId === cur.operationId && !hold.admission)
      .map(({ holdId, generation }) => ({ holdId, generation })),
    attempts: cur.attempts,
    ...(cur.upload ? { upload: { ...cur.upload } } : {}),
    ...(cur.verification
      ? {
          verification: {
            verified: cur.verification.verified,
            ...(cur.verification.reason !== undefined ? { reason: cur.verification.reason } : {}),
          },
        }
      : {}),
    ...(cur.publication ? { publication: { ...cur.publication } } : {}),
    ...(cur.pending ? { pending: { ...cur.pending } } : {}),
    ...(cur.error ? { error: { ...cur.error } } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export const MISMATCH_REFUSAL = (): { status: 'refused'; reason: 'principal-mismatch' } => ({
  status: 'refused',
  reason: 'principal-mismatch',
});

export const STOPPED_MISMATCH = (): OfflineQueueProcessResult => ({ status: 'stopped', reason: 'principal-mismatch' });

export const STOPPED_ABORTED = (): OfflineQueueProcessResult => ({ status: 'stopped', reason: 'aborted' });

/** Defers a waiter settlement until the public call returned (see `disclosing`). */
export type AfterReturn = (settle: () => void) => void;

/** A preview read that a newer read overtook: read again, never applied. */
export const STALE: unique symbol = Symbol('stale');

/** The partition revision of a running transaction (see `PartitionMeta.revision`). */
export interface TxRevision {
  partitionDir: OfflineQueueDirectoryHandle;
  epoch: string;
  value: number;
  bumped: boolean;
  /** The revision marks present, cleared once a meta write commits above them. */
  marks: string[];
}

/** A revision as compared: the same number in another epoch is another revision. */
export function revisionToken(tx: { epoch: string; value: number }): string {
  return `${tx.epoch}:${tx.value}`;
}

/**
 * Sets `meta` (as loaded in this transaction) to the next revision. It never
 * goes backwards: within one epoch it is above both the revision the
 * transaction read and the one committed; a rebuilt meta keeps its new epoch.
 */
export function raiseRevision(tx: TxRevision, meta: PartitionMeta): void {
  const epoch = meta.epoch ?? '';
  meta.epoch = epoch;
  meta.revision = (epoch === tx.epoch ? Math.max(tx.value, meta.revision) : meta.revision) + 1;
}

/** A preview read: the eligible generation found (if any), at the partition revision it read. */
export type PendingRead = {
  found: { record: JournalRecord; data: ArrayBuffer } | null;
  revision: string;
};

/**
 * The uploader's replay scope, or why there is none, resolved for one
 * generation and operation (`for`): it applies to no other.
 */
export type ScopeResolution = ({ scope: string } | { error: unknown }) & {
  for: { generation: number; operationId: string };
};

/** Returned by `withEntryLock` when another tab or call holds the entry. */
export const BUSY: unique symbol = Symbol('busy');

/** Returned by `finishStep` when the step's generation was replaced or removed meanwhile: plan the entry again. */
export const REPLAN: unique symbol = Symbol('replan');

/** Thrown by an upload's guard when its generation is no longer the entry's current one. */
export function generationGone(entryId: string, generation: number): OfflineQueueError {
  return new OfflineQueueError('FILEFN_QUEUE_SUPERSEDED', 'The generation was replaced or removed', {
    entryId,
    generation,
  });
}

export function isGenerationGone(error: unknown): boolean {
  return error instanceof OfflineQueueError && error.code === 'FILEFN_QUEUE_SUPERSEDED';
}

/**
 * A durable point in one entry's history, the only order of observations: its
 * generation (handed out once per partition, never reused), then its journal
 * revision (raised by every write). An entry found absent by a read made when
 * the partition's last generation was L is at (L, Infinity): after every
 * generation it ever had then, before any staged since.
 */
export interface Position {
  generation: number;
  revision: number;
}

export function positionOf(record: JournalRecord): Position {
  return { generation: record.current.generation, revision: record.revision };
}

export function absentAt(lastGeneration: number): Position {
  return { generation: lastGeneration, revision: Number.POSITIVE_INFINITY };
}

/** Whether `a` is older than `b` (never, when there is no `b`). */
export function isBefore(a: Position, b: Position | undefined): boolean {
  return b !== undefined && (a.generation < b.generation || (a.generation === b.generation && a.revision < b.revision));
}

export interface Waiter {
  generation: number;
  /**
   * The entry's position read (under the partition lock) by the first read
   * after the waiter was registered. Until then no observation settles it;
   * after, only one at or after this position.
   */
  from?: Position;
  resolve: (entry: OfflineQueueEntry) => void;
  reject: (error: Error) => void;
}
