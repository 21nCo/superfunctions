import type { QueueContext, QueueContextMismatches } from './queue-context.js';
import {
  type OfflineQueuePartition,
  type OfflineQueueLockCoordinator,
  type OfflineQueueCapabilities,
  type OfflineQueueDirectoryHandle,
  type OfflineQueueLimits,
  type OfflineQueueEvent,
  type OfflineQueueChannel,
  type OfflineQueueOptions,
  OfflineQueueError,
  DEFAULT_OFFLINE_QUEUE_LIMITS,
  DEFAULT_TERMINAL_RETENTION_MS,
  DEFAULT_MAX_UPLOAD_ATTEMPTS,
  DEFAULT_OBSERVE_INTERVAL_MS,
  type OfflineQueueStageInput,
  type OfflineQueueStageResult,
  type OfflineQueueHoldResult,
  type OfflineQueueEntry,
  type OfflineQueuePublicationOutcome,
  type OfflineQueueProcessResult,
  type OfflineQueueProcessAllItem,
  type OfflineQueueReclaimResult,
  type OfflineQueueUsage,
  type LegacyPendingUploadSummary,
  type OfflineQueueOperationContext,
} from './queue-contract.js';
import {
  hasSecureRandom,
  randomId,
  type GenerationState,
  type Waiter,
  type Fence,
  type TxRevision,
  type Position,
  normalizeOfflineQueuePartition,
  partitionIdentity,
  webLocksCoordinator,
  opfsRootProvider,
  type AfterReturn,
  type PendingRead,
  type STALE,
  type JournalRecord,
  type JournalRead,
  type BUSY,
  type PartitionMeta,
  type Tombstone,
  type ScopeResolution,
  type Plan,
  type REPLAN,
  type LegacyClaim,
} from './queue-support.js';
import {
  dispose,
  subscribe,
  onDispose,
  onWork,
  getPendingLocalDescriptor,
  readPendingDescriptor,
  deliverPendingDescriptor,
  assertUsable,
  principalMatches,
  discloseFence,
  disclosing,
  disclosePass,
  assertPrincipal,
  guardPrincipal,
  workChannel,
  announceWork,
  notifyWork,
  notifyLocal,
  lookup,
  read,
  settleAfterReturn,
  emitFor,
  observeFenced,
  admit,
  takeWaiters,
  observe,
  settleAbsent,
  forgetAbsent,
  startObserving,
  revokeAllObjectUrls,
  revokeObjectUrl,
} from './queue-lifecycle.js';
import {
  stage,
  stageAdmitted,
  abortStaged,
  abortStagedIn,
  endAdmission,
  admissionLockName,
  admissionLive,
  stageWith,
  hold,
  release,
  list,
  listIn,
  get,
  whenSettled,
  cancel,
  cancelIn,
  reconcile,
  reconcileIn,
  stageBytes,
  stageIn,
} from './queue-entries.js';
import {
  process,
  processIn,
  processAll,
  processAllIn,
  guardUpload,
  withdrawDispatch,
  runPipeline,
  resolveReplayScope,
  stoppedResult,
  stepController,
  operationContext,
  planStep,
  finishStep,
  recordFailure,
  commit,
} from './queue-replay.js';
import {
  reclaim,
  reclaimNow,
  usage,
  partitionId,
  partitionLockName,
  entryKey,
  transact,
  partitionDir,
  readJournal,
  inspectJournal,
  withEntryLock,
  loadMeta,
  writeMeta,
  bumpRevision,
  clearRevisionMarks,
  noteRevision,
  readRevision,
  removePath,
  noteRemoval,
  readEntry,
  requireRecord,
  readAll,
  readAllIn,
  scanIn,
  finishCancelled,
  writeRecord,
  ensureCapacity,
  measure,
  reclaimIn,
} from './queue-storage.js';
import type { PendingLocalDescriptor } from '../types.js';
import {
  listLegacyUploads,
  migrateLegacyUpload,
  readLegacyForMigration,
  withLegacyLock,
  legacyStore,
} from './queue-migration.js';
import type { OPFSStore, PendingUpload } from './opfs-store.js';
import type { PendingLocalSourceMetadata } from '../preprocessing/types.js';

export {
  DEFAULT_OFFLINE_QUEUE_LIMITS,
  DEFAULT_TERMINAL_RETENTION_MS,
  DEFAULT_MAX_UPLOAD_ATTEMPTS,
  DEFAULT_OBSERVE_INTERVAL_MS,
  type OfflineQueuePrincipal,
  type OfflineQueuePartition,
  type OfflineQueueLockCoordinator,
  type OfflineQueueDirectoryHandle,
  type OfflineQueueFileHandle,
  type OfflineQueueLimits,
  type OfflineQueueUploader,
  type OfflineQueueOperationContext,
  type OfflineQueueVerification,
  type OfflineQueuePublicationCheck,
  type OfflineQueuePublicationOutcome,
  type OfflineQueueHooks,
  type OfflineQueueCurrentPrincipal,
  type OfflineQueueOptions,
  type OfflineQueueChannel,
  type OfflineQueueCapabilities,
  type OfflineQueuePhase,
  type OfflineQueuePending,
  type OfflineQueueEntry,
  type OfflineQueueStageInput,
  type OfflineQueueUsage,
  type OfflineQueueStageResult,
  type OfflineQueueProcessResult,
  type OfflineQueueProcessAllItem,
  type OfflineQueueEvent,
  type OfflineQueueHoldResult,
  type OfflineQueueReclaimResult,
  type LegacyPendingUploadSummary,
  type OfflineQueueErrorCode,
  OfflineQueueError,
} from './queue-contract.js';
export { normalizeOfflineQueuePartition, raceCallerCallback, CREDENTIALS_UNAVAILABLE_ERROR } from './queue-support.js';

const MAX_OBSERVE_INTERVAL_MS = 2_147_483_647;

function resolveNumericOption(
  value: number | undefined,
  defaultValue: number,
  field: string,
  integer = false,
): number {
  if (value === undefined) return defaultValue;
  const valid = integer ? Number.isInteger(value) : Number.isFinite(value);
  if (!valid || value < 0) {
    const expected = integer ? 'a non-negative integer' : 'a non-negative finite number';
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', `${field} must be ${expected}`, { field });
  }
  return value;
}

export class OfflineQueue {
  readonly partition: OfflineQueuePartition;
  private readonly identity: string;
  // Only tells this instance's own broadcasts and claims apart; no durable
  // operation runs without a secure generator (see `capabilities`).
  private readonly instanceId = hasSecureRandom() ? randomId('q') : 'q_unidentified';
  private readonly rootDirName: string;
  private readonly legacyRootDirName: string;
  private readonly coordinator: OfflineQueueLockCoordinator | undefined;
  private readonly lockSource: OfflineQueueCapabilities['locks'];
  private readonly getRoot: (() => Promise<OfflineQueueDirectoryHandle>) | undefined;
  private readonly storageSource: OfflineQueueCapabilities['storage'];
  private readonly limits: Required<OfflineQueueLimits>;
  private readonly terminalRetentionMs: number;
  private readonly maxUploadAttempts: number;
  private readonly observeIntervalMs: number;
  private observeTimer: ReturnType<typeof setInterval> | undefined;
  private readonly lifetime = new AbortController();
  /** The running step of each entry, with the operation (generation) it belongs to. */
  private readonly entryControllers = new Map<string, { operationId: string; controller: AbortController }>();
  /**
   * Per upload step (its planned generation state): admissions still running,
   * whether one passed its final check (its request may have gone out), and
   * the journal revision of the dispatched mark one of them wrote. The last
   * running admission to refuse withdraws that mark, unless one passed.
   */
  private readonly stepAdmissions = new WeakMap<GenerationState, { active: number; passed: boolean; mark?: number }>();
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly listeners = new Set<(event: OfflineQueueEvent) => void>();
  private readonly workListeners = new Set<() => void>();
  private readonly disposeListeners = new Set<() => void>();
  /** The fence of the transaction this instance is running (the partition lock serializes them). */
  private txFence: Fence | undefined;
  /** The partition revision of the transaction this instance is running (see `PartitionMeta.revision`). */
  private txRevision: TxRevision | undefined;
  /**
   * The partition revision of the last transaction this instance ran (the
   * partition lock orders them): what its newest read of the partition saw.
   * A preview read made at another revision was overtaken by a later read of
   * this instance, whatever entries either saw, and is read again.
   */
  private seenRevision: string | undefined;
  private readonly objectUrls = new Map<string, { operationId: string; url: string }>();
  /**
   * Per entry, the newest durable position (see `Position`) an observation
   * applied. An observation older than it is discarded whole: it settles no
   * waiter and revokes no preview. The check and what it delivers run in one
   * synchronous block, after the read's last await. Preview reads are
   * ordered partition-wide instead (`seenRevision`).
   */
  private readonly applied = new Map<string, Position>();
  private partitionIdPromise: Promise<string> | undefined;
  private channelPromise: Promise<OfflineQueueChannel | undefined> | undefined;
  private posting: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: OfflineQueueOptions) {
    this.partition = normalizeOfflineQueuePartition(options.partition);
    if (typeof options.currentPrincipal !== 'function') {
      throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'currentPrincipal is required', {
        field: 'currentPrincipal',
      });
    }
    this.identity = partitionIdentity(this.partition);
    this.rootDirName = options.rootDir ?? 'filefn-offline-queue';
    // As OPFSStore resolves it, so the store, its claims and its lock name one directory.
    this.legacyRootDirName = options.legacyRootDir || 'filefn-pending-uploads';
    const webLocks = webLocksCoordinator();
    this.coordinator = webLocks ?? options.coordinator;
    this.lockSource = webLocks ? 'web-locks' : options.coordinator ? 'coordinator' : 'unavailable';
    this.getRoot = options.getRoot ?? opfsRootProvider();
    this.storageSource = options.getRoot ? 'custom' : this.getRoot ? 'opfs' : 'unavailable';
    this.limits = {
      maxEntries: resolveNumericOption(
        options.limits?.maxEntries, DEFAULT_OFFLINE_QUEUE_LIMITS.maxEntries, 'limits.maxEntries', true,
      ),
      maxBytes: resolveNumericOption(
        options.limits?.maxBytes, DEFAULT_OFFLINE_QUEUE_LIMITS.maxBytes, 'limits.maxBytes', true,
      ),
    };
    this.terminalRetentionMs = resolveNumericOption(
      options.terminalRetentionMs, DEFAULT_TERMINAL_RETENTION_MS, 'terminalRetentionMs',
    );
    this.maxUploadAttempts = resolveNumericOption(
      options.maxUploadAttempts, DEFAULT_MAX_UPLOAD_ATTEMPTS, 'maxUploadAttempts', true,
    );
    this.observeIntervalMs = resolveNumericOption(
      options.observeIntervalMs, DEFAULT_OBSERVE_INTERVAL_MS, 'observeIntervalMs',
    );
    // Timer delays beyond the signed 32-bit range can turn into rapid polling.
    if (this.observeIntervalMs > MAX_OBSERVE_INTERVAL_MS) {
      throw new OfflineQueueError(
        'FILEFN_QUEUE_INVALID_INPUT',
        `observeIntervalMs must be at most ${MAX_OBSERVE_INTERVAL_MS}`,
        { field: 'observeIntervalMs' },
      );
    }
  }

  /** What this environment supports. Durable operations fail closed when `durable` is false. */
  capabilities(): OfflineQueueCapabilities {
    const base = { storage: this.storageSource, locks: this.lockSource };
    // Partition and entry names are SHA-256 digests, so durable storage needs crypto.subtle too.
    if (this.storageSource === 'unavailable' || !hasSecureRandom() || typeof globalThis.crypto?.subtle?.digest !== 'function')
      return { durable: false, ...base, reason: 'storage-unavailable' };
    if (this.lockSource === 'unavailable') return { durable: false, ...base, reason: 'locks-unavailable' };
    return { durable: true, ...base };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Whether this queue may still act and report for its partition: it is not
   * disposed and `currentPrincipal` reports the partition's principal now.
   * `OfflineSync` checks it before each callback, so a callback that switches
   * the account receives nothing more about the old principal's entries.
   * `currentPrincipal` is raced with `signal` (and the queue's lifetime): once
   * it aborts, the check settles at once with false.
   */
  async principalIsCurrent(signal?: AbortSignal): Promise<boolean> {
    if (this.disposed) return false;
    const matches = await this.principalMatches(signal ?? this.lifetime.signal);
    return matches && !this.disposed;
  }

  /**
   * Invalidates this instance: new calls reject with FILEFN_QUEUE_DISPOSED,
   * in-flight uploads and hooks are aborted, and their late results are never
   * written. Staged data stays in storage for the next instance of the same
   * partition.
   */
  dispose(): void {
    return dispose.call(queueContext(this));
  }

  /**
   * Reports confirmed publications and provisional outcomes. The principal is
   * checked before each delivery: once the account switched (even inside an
   * earlier listener), no further listener receives the event.
   */
  subscribe(listener: (event: OfflineQueueEvent) => void): () => void {
    return subscribe.call(queueContext(this), listener);
  }

  /**
   * Called once when this queue is disposed (at once, synchronously, if it
   * already is). `OfflineSync` uses it to dispose itself together with the
   * queue it drives: its online listener and timers go at once.
   */
  onDispose(listener: () => void): () => void {
    return onDispose.call(queueContext(this), listener);
  }

  /**
   * Called when work becomes runnable: a generation staged, a hold released
   * or an entry reconciled, by this instance or (through the partition's
   * work channel, see `OfflineQueueOptions.channel`) by a queue in another
   * tab, and when another tab's queue is disposed while driving entries.
   * `OfflineSync` uses it to start a pass at once.
   */
  onWork(listener: () => void): () => void {
    return onWork.call(queueContext(this), listener);
  }

  /**
   * Stages a new generation of an entry. Returns a refusal, never throws, for
   * missing locks or storage, a full partition, a generation conflict or a
   * current principal that is not the partition's.
   */
  stage(input: OfflineQueueStageInput): Promise<OfflineQueueStageResult> {
    return stage.call(queueContext(this), input);
  }

  /**
   * Stages a generation held by an admission that lasts only as long as this
   * call: the hold is owned by a Web Lock (or coordinator lock) the call
   * holds, so a generation whose call returned, was disposed, or whose tab
   * closed or crashed before it was let go is runnable again for its
   * principal (the hold is dropped by the next plan). The staging call
   * decides release or cancellation in the one partition-lock transaction
   * that ends the hold: `signal` is read there, and an abort removes the
   * generation (`cancelled`) without it ever being runnable; otherwise the
   * hold is released and only that committed release announces work. An
   * abort after that release (while this call is still returning) requests
   * `abortStaged` at once, until this call has returned (its outer fence
   * included): it is ordered against the first upload request the guard
   * admits (the transaction that marks the generation dispatched) by the
   * partition lock, removes the generation only if no request was admitted,
   * and otherwise throws FILEFN_QUEUE_UPLOAD_STARTED with the
   * generation kept. A committed staging that a principal switch refused
   * (`principal-mismatch`) stays runnable for its principal. An abort that
   * comes after the queue was disposed or its principal changed cannot be
   * journaled. The result and errors pass the outer disclosing fence.
   */
  stageAdmitted(
    input: Omit<OfflineQueueStageInput, 'hold'>,
    signal: AbortSignal,
  ): Promise<OfflineQueueStageResult | { status: 'cancelled'; entryId: string; generation: number }> {
    return stageAdmitted.call(queueContext(this), input, signal);
  }

  /**
   * The abort of an `uploadFile` call whose generation was already let go:
   * in one partition-lock transaction, removes the generation (and stops its
   * upload step) if no request of it was ever admitted (`true`; `false` when
   * it is gone or was replaced). A claimed upload step whose guard has not
   * admitted its first request yet sends nothing: its guard finds the
   * generation gone. Once the guard admitted a request (here or in another
   * tab), nothing is removed: its journal, replay key and bytes stay,
   * provisional and reconcilable, and FILEFN_QUEUE_UPLOAD_STARTED is thrown.
   */
  abortStaged(entryId: string, generation: number): Promise<boolean> {
    return abortStaged.call(queueContext(this), entryId, generation);
  }

  private abortStagedIn(entryId: string, generation: number, after: AfterReturn): Promise<boolean> {
    return abortStagedIn.call(queueContext(this), entryId, generation, after);
  }

  private endAdmission(
    entryId: string,
    generation: number,
    holdId: string,
    aborted: () => boolean,
  ): Promise<'released' | 'cancelled' | 'gone'> {
    return endAdmission.call(queueContext(this), entryId, generation, holdId, aborted);
  }

  private admissionLockName(holdId: string): Promise<string> {
    return admissionLockName.call(queueContext(this), holdId);
  }

  private admissionLive(holdId: string): Promise<boolean> {
    return admissionLive.call(queueContext(this), holdId);
  }

  private stageWith(
    input: OfflineQueueStageInput,
    admissionHoldId: string | undefined,
  ): Promise<OfflineQueueStageResult> {
    return stageWith.call(queueContext(this), input, admissionHoldId);
  }

  /**
   * Holds the given generation: it is not uploaded further, verified or
   * published until released. Refused once its publication has started or it
   * is final: a hold can no longer stop it then.
   */
  hold(entryId: string, generation: number): Promise<OfflineQueueHoldResult> {
    return hold.call(queueContext(this), entryId, generation);
  }

  /** Releases one hold. A hold of another generation, or an unknown hold, is left as it is. */
  release(entryId: string, generation: number, holdId: string): Promise<boolean> {
    return release.call(queueContext(this), entryId, generation, holdId);
  }

  /**
   * The partition's entries. Entries of other partitions and unscoped legacy
   * uploads are never listed. Throws FILEFN_QUEUE_PRINCIPAL_MISMATCH while the
   * current principal is not the partition's.
   */
  list(): Promise<OfflineQueueEntry[]> {
    return list.call(queueContext(this));
  }

  private listIn(after: AfterReturn, signal?: AbortSignal): Promise<OfflineQueueEntry[]> {
    return listIn.call(queueContext(this), after, signal);
  }

  get(entryId: string): Promise<OfflineQueueEntry | null> {
    return get.call(queueContext(this), entryId);
  }

  /**
   * Settles when the generation is published (resolves), or is rejected,
   * fails, is superseded, cancelled or the queue is disposed (rejects). A
   * provisional generation keeps it pending. A published generation whose
   * entry was removed since still resolves.
   */
  whenSettled(entryId: string, generation: number): Promise<OfflineQueueEntry> {
    return whenSettled.call(queueContext(this), entryId, generation);
  }

  /**
   * Removes the entry and its data, if it is still at `generation` (when given).
   * An unconfirmed publication must be reconciled first.
   */
  cancel(entryId: string, generation?: number): Promise<boolean> {
    return cancel.call(queueContext(this), entryId, generation);
  }

  private cancelIn(entryId: string, generation: number | undefined, after: AfterReturn): Promise<boolean> {
    return cancelIn.call(queueContext(this), entryId, generation, after);
  }

  /**
   * Resolves a provisional generation. With `publication`, records the
   * verified outcome of the publication attempt it names (`published: false`
   * makes it safe to publish again, under a new attempt). Without it, clears
   * the retry limit and ambiguity so the next `process` retries the current
   * step with the recorded identity. A final generation is returned as it is.
   * Throws FILEFN_QUEUE_BUSY while any tab is processing the entry, so it never
   * races a running publication hook.
   */
  reconcile(
    entryId: string,
    generation: number,
    publication?: OfflineQueuePublicationOutcome,
  ): Promise<OfflineQueueEntry> {
    return reconcile.call(queueContext(this), entryId, generation, publication);
  }

  private reconcileIn(
    entryId: string,
    generation: number,
    publication?: OfflineQueuePublicationOutcome,
  ): Promise<OfflineQueueEntry> {
    return reconcileIn.call(queueContext(this), entryId, generation, publication);
  }

  /**
   * Advances one entry as far as it can go: upload, verification, publication
   * and cleanup. Returns `busy` when another tab or instance is processing it.
   * With `signal` aborted (or the queue disposed), nothing more is journaled
   * and no new upload or hook starts; an aborted call settles at once with
   * `{ status: 'stopped', reason: 'aborted' }` and no entry data, also
   * while `currentPrincipal` stalls. The entry stays claimed until an upload
   * or hook already started settles, even after the call has returned.
   */
  process(entryId: string, options: { signal?: AbortSignal } = {}): Promise<OfflineQueueProcessResult> {
    return process.call(queueContext(this), entryId, options);
  }

  private processIn(entryId: string, options: { signal?: AbortSignal }): Promise<OfflineQueueProcessResult> {
    return processIn.call(queueContext(this), entryId, options);
  }

  /**
   * Processes every entry of the partition that is not held or final, and
   * finishes the cleanup of published ones. An error in one entry (a storage
   * failure, say) is returned for that entry and the pass goes on. Disposal
   * and a principal mismatch (of the listing or of any entry) stop the pass
   * and throw (FILEFN_QUEUE_DISPOSED, FILEFN_QUEUE_PRINCIPAL_MISMATCH), so no
   * entry data of the pass is returned. An abort stops the pass: the call
   * settles at once, also while `currentPrincipal` stalls, and returns an
   * empty list (no principal check passed after the results so far; their
   * outcomes stay journaled for the next pass or `list`). Held entries are
   * returned as `held` without being processed.
   */
  processAll(options: { signal?: AbortSignal } = {}): Promise<OfflineQueueProcessAllItem[]> {
    return processAll.call(queueContext(this), options);
  }

  private processAllIn(options: { signal?: AbortSignal }): Promise<OfflineQueueProcessAllItem[]> {
    return processAllIn.call(queueContext(this), options);
  }

  /**
   * Removes orphaned data, the data of published generations and published
   * entries past their retention. Failed and rejected generations may hold
   * the only copy of the user's file: they stay until `cancel`.
   */
  reclaim(): Promise<OfflineQueueReclaimResult> {
    return reclaim.call(queueContext(this));
  }

  private reclaimNow(after: AfterReturn): Promise<OfflineQueueReclaimResult> {
    return reclaimNow.call(queueContext(this), after);
  }

  usage(): Promise<OfflineQueueUsage> {
    return usage.call(queueContext(this));
  }

  /**
   * A local preview of the newest unpublished generation staged for `fileId`
   * in this partition: among entries whose staged data is still present, the
   * highest generation, ties broken by entry ID. Journal writes that only
   * touch an entry (a hold, a failed attempt) never change the choice.
   */
  getPendingLocalDescriptor(fileId: string): Promise<PendingLocalDescriptor | null> {
    return getPendingLocalDescriptor.call(queueContext(this), fileId);
  }

  private readPendingDescriptor(fileId: string): Promise<PendingRead> {
    return readPendingDescriptor.call(queueContext(this), fileId);
  }

  private deliverPendingDescriptor(read: PendingRead): PendingLocalDescriptor | null | typeof STALE {
    return deliverPendingDescriptor.call(queueContext(this), read);
  }

  /**
   * Unscoped uploads staged by `@filefn/client` 0.4 and earlier. Never listed
   * or replayed automatically; read only through this call, and only while
   * the current principal is the partition's.
   */
  listLegacyUploads(): Promise<LegacyPendingUploadSummary[]> {
    return listLegacyUploads.call(queueContext(this));
  }

  /**
   * Moves one legacy upload into this partition. The caller must have its own
   * evidence that the upload belongs to this partition's principal, and says
   * so with `ownershipVerified: true`. It becomes a new entry (`entryId`
   * defaults to its file ID; an existing entry is a `generation-conflict`).
   * A legacy upload is admitted once, whatever the entry ID and however many
   * tabs or partitions migrate it: the whole migration runs under one lock of
   * the legacy directory, and a claim naming the admitting partition is
   * written before the entry. A repeat in that partition returns the entry it
   * became, or `already-migrated` once that entry is gone or replaced; another
   * partition gets `already-migrated`. The legacy record is removed only
   * after the new entry is written, and only the incarnation the admission
   * took (its metadata and bytes) while that entry is still the admission's
   * or gone: a record rewritten under the same upload ID since stays, and
   * the call returns `already-migrated`. Its replay key is taken over (so a session
   * it completed is reconciled, not uploaded again) only when no other legacy
   * upload and no generation of the partition has used that key; otherwise
   * the entry gets a fresh key.
   */
  migrateLegacyUpload(
    uploadSessionId: string,
    options: { ownershipVerified: true; entryId?: string },
  ): Promise<OfflineQueueStageResult> {
    return migrateLegacyUpload.call(queueContext(this), uploadSessionId, options);
  }

  private readLegacyForMigration(
    readClaim: (root: OfflineQueueDirectoryHandle) => Promise<Blob | null>,
    store: OPFSStore,
    uploadSessionId: string,
  ): Promise<{ claim: LegacyClaim | 'unreadable' | null; legacy: PendingUpload | null; keyShared: boolean }> {
    return readLegacyForMigration.call(queueContext(this), readClaim, store, uploadSessionId);
  }

  private assertUsable(): void {
    return assertUsable.call(queueContext(this));
  }

  private principalMatches(signal: AbortSignal): Promise<boolean> {
    return principalMatches.call(queueContext(this), signal);
  }

  private discloseFence(signal?: AbortSignal): Promise<void> {
    return discloseFence.call(queueContext(this), signal);
  }

  private disclosing<T, R = T>(
    run: (after: AfterReturn) => Promise<T>,
    onMismatch?: () => R,
    deliver?: (value: T) => R,
    signal?: AbortSignal,
    onAbort?: () => R,
  ): Promise<R> {
    return (disclosing<T, R>).call(queueContext(this), run, onMismatch, deliver, signal, onAbort);
  }

  private disclosePass(
    result: OfflineQueueProcessResult,
    signal: AbortSignal | undefined,
  ): Promise<OfflineQueueProcessResult> {
    return disclosePass.call(queueContext(this), result, signal);
  }

  private assertPrincipal(signal: AbortSignal): Promise<void> {
    return assertPrincipal.call(queueContext(this), signal);
  }

  private guardPrincipal(signal: AbortSignal): Promise<void> {
    return guardPrincipal.call(queueContext(this), signal);
  }

  private guardUpload(entryId: string, planned: GenerationState, signal: AbortSignal, admit: boolean): Promise<void> {
    return guardUpload.call(queueContext(this), entryId, planned, signal, admit);
  }

  private withdrawDispatch(
    entryId: string,
    planned: GenerationState,
    admissions: { active: number; passed: boolean; mark?: number },
  ): Promise<void> {
    return withdrawDispatch.call(queueContext(this), entryId, planned, admissions);
  }

  private withLegacyLock<T>(fn: () => Promise<T>): Promise<T> {
    return (withLegacyLock<T>).call(queueContext(this), fn);
  }

  private workChannel(): Promise<OfflineQueueChannel | undefined> {
    return workChannel.call(queueContext(this));
  }

  private announceWork(): void {
    return announceWork.call(queueContext(this));
  }

  private legacyStore(): OPFSStore {
    return legacyStore.call(queueContext(this));
  }

  private partitionId(): Promise<string> {
    return partitionId.call(queueContext(this));
  }

  private partitionLockName(): Promise<string> {
    return partitionLockName.call(queueContext(this));
  }

  private entryKey(entryId: string): Promise<string> {
    return entryKey.call(queueContext(this), entryId);
  }

  private transact<T>(
    fn: (root: OfflineQueueDirectoryHandle) => Promise<T>,
    options: { signal?: AbortSignal; disclose?: boolean; anyPrincipal?: boolean } = {},
  ): Promise<T> {
    return (transact<T>).call(queueContext(this), fn, options);
  }

  private partitionDir(root: OfflineQueueDirectoryHandle): Promise<OfflineQueueDirectoryHandle> {
    return partitionDir.call(queueContext(this), root);
  }

  private readJournal(dir: OfflineQueueDirectoryHandle): Promise<JournalRecord | null> {
    return readJournal.call(queueContext(this), dir);
  }

  private inspectJournal(dir: OfflineQueueDirectoryHandle): Promise<JournalRead> {
    return inspectJournal.call(queueContext(this), dir);
  }

  private withEntryLock<T>(entryId: string, fn: () => Promise<T>): Promise<T | typeof BUSY> {
    return (withEntryLock<T>).call(queueContext(this), entryId, fn);
  }

  private loadMeta(partitionDir: OfflineQueueDirectoryHandle): Promise<PartitionMeta> {
    return loadMeta.call(queueContext(this), partitionDir);
  }

  private writeMeta(partitionDir: OfflineQueueDirectoryHandle, meta: PartitionMeta): Promise<void> {
    return writeMeta.call(queueContext(this), partitionDir, meta);
  }

  private bumpRevision(markWhenFull = true): Promise<void> {
    return bumpRevision.call(queueContext(this), markWhenFull);
  }

  private clearRevisionMarks(tx: TxRevision): Promise<void> {
    return clearRevisionMarks.call(queueContext(this), tx);
  }

  private noteRevision(tx: TxRevision, meta: PartitionMeta): void {
    return noteRevision.call(queueContext(this), tx, meta);
  }

  private readRevision(
    partitionDir: OfflineQueueDirectoryHandle,
  ): Promise<{ epoch: string; value: number; marks: string[]; corrupt?: true }> {
    return readRevision.call(queueContext(this), partitionDir);
  }

  private removePath(dir: OfflineQueueDirectoryHandle, name: string, recursive = false): Promise<void> {
    return removePath.call(queueContext(this), dir, name, recursive);
  }

  private notifyWork(): void {
    return notifyWork.call(queueContext(this));
  }

  private notifyLocal(): void {
    return notifyLocal.call(queueContext(this));
  }

  private noteRemoval(partitionDir: OfflineQueueDirectoryHandle, records: JournalRecord[]): Promise<void> {
    return noteRemoval.call(queueContext(this), partitionDir, records);
  }

  private readEntry(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
    withCancelled = false,
  ): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true } | null> {
    return readEntry.call(queueContext(this), root, entryId, withCancelled);
  }

  private requireRecord(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
  ): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true }> {
    return requireRecord.call(queueContext(this), root, entryId);
  }

  private readAll(root: OfflineQueueDirectoryHandle): Promise<JournalRecord[]> {
    return readAll.call(queueContext(this), root);
  }

  private readAllIn(partitionDir: OfflineQueueDirectoryHandle): Promise<JournalRecord[]> {
    return readAllIn.call(queueContext(this), partitionDir);
  }

  private scanIn(
    partitionDir: OfflineQueueDirectoryHandle,
  ): Promise<{ records: JournalRecord[]; cancelled: JournalRecord[] }> {
    return scanIn.call(queueContext(this), partitionDir);
  }

  private finishCancelled(
    partitionDir: OfflineQueueDirectoryHandle,
    dir: OfflineQueueDirectoryHandle,
    name: string,
    record: JournalRecord,
    tally: OfflineQueueReclaimResult = { removedEntries: 0, removedFiles: 0, freedBytes: 0 },
  ): Promise<void> {
    return finishCancelled.call(queueContext(this), partitionDir, dir, name, record, tally);
  }

  private writeRecord(dir: OfflineQueueDirectoryHandle, record: JournalRecord): Promise<void> {
    return writeRecord.call(queueContext(this), dir, record);
  }

  private lookup(entryId: string): Promise<void> {
    return lookup.call(queueContext(this), entryId);
  }

  private read(entryId: string): Promise<{ record: JournalRecord | null; settle: () => void }> {
    return read.call(queueContext(this), entryId);
  }

  private settleAfterReturn(settle: () => void): void {
    return settleAfterReturn.call(queueContext(this), settle);
  }

  private stageBytes(
    input: OfflineQueueStageInput & {
      entryId: string;
      fileId: string;
      fileName: string;
      mimeType: string;
      admissionHoldId?: string;
    },
    bytes: ArrayBuffer,
    migration: { source: string; key?: string; keyShared?: boolean; admissionId?: string } | undefined,
    after: AfterReturn,
  ): Promise<OfflineQueueStageResult> {
    return stageBytes.call(queueContext(this), input, bytes, migration, after);
  }

  private stageIn(
    partitionDir: OfflineQueueDirectoryHandle,
    input: OfflineQueueStageInput & { entryId: string; fileId: string; fileName: string; mimeType: string },
    bytes: ArrayBuffer,
    localSource: PendingLocalSourceMetadata,
    migration: { source: string; key?: string; keyShared?: boolean; admissionId?: string } | undefined,
  ): Promise<
    | Exclude<OfflineQueueStageResult, { status: 'staged' }>
    | { status: 'staged'; record: JournalRecord; holdId: string | undefined; tombstones: Tombstone[] | undefined }
  > {
    return stageIn.call(queueContext(this), partitionDir, input, bytes, localSource, migration);
  }

  private ensureCapacity(
    partitionDir: OfflineQueueDirectoryHandle,
    addEntries: number,
    addBytes: number,
    target: string,
  ): Promise<Extract<OfflineQueueStageResult, { reason: 'capacity' }> | null> {
    return ensureCapacity.call(queueContext(this), partitionDir, addEntries, addBytes, target);
  }

  private measure(partitionDir: OfflineQueueDirectoryHandle): Promise<OfflineQueueUsage> {
    return measure.call(queueContext(this), partitionDir);
  }

  private reclaimIn(
    partitionDir: OfflineQueueDirectoryHandle,
    pressure: boolean,
    protect?: string,
  ): Promise<OfflineQueueReclaimResult> {
    return reclaimIn.call(queueContext(this), partitionDir, pressure, protect);
  }

  private runPipeline(
    entryId: string,
    signal: AbortSignal | undefined,
    started: Promise<unknown>[],
  ): Promise<OfflineQueueProcessResult> {
    return runPipeline.call(queueContext(this), entryId, signal, started);
  }

  private resolveReplayScope(signal: AbortSignal | undefined): Promise<{ scope: string } | { error: unknown }> {
    return resolveReplayScope.call(queueContext(this), signal);
  }

  private stoppedResult(error: unknown, signal: AbortSignal | undefined): OfflineQueueProcessResult | null {
    return stoppedResult.call(queueContext(this), error, signal);
  }

  private stepController(
    entryId: string,
    operationId: string,
    signal: AbortSignal | undefined,
  ): { controller: AbortController; release: () => void } {
    return stepController.call(queueContext(this), entryId, operationId, signal);
  }

  private operationContext(entryId: string, cur: GenerationState, signal: AbortSignal): OfflineQueueOperationContext {
    return operationContext.call(queueContext(this), entryId, cur, signal);
  }

  private planStep(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
    signal: AbortSignal | undefined,
    started: Promise<unknown>[],
    bound: ScopeResolution | undefined,
  ): Promise<Plan> {
    return planStep.call(queueContext(this), root, entryId, signal, started, bound);
  }

  private finishStep(
    entryId: string,
    plan: Extract<Plan, { record: JournalRecord }>,
    signal: AbortSignal | undefined,
  ): Promise<OfflineQueueProcessResult | null | typeof REPLAN> {
    return finishStep.call(queueContext(this), entryId, plan, signal);
  }

  private recordFailure(
    entryId: string,
    plan: Extract<Plan, { record: JournalRecord }>,
    error: unknown,
    signal: AbortSignal | undefined,
  ): Promise<OfflineQueueProcessResult | null> {
    return recordFailure.call(queueContext(this), entryId, plan, error, signal);
  }

  private commit(
    entryId: string,
    planned: JournalRecord,
    signal: AbortSignal | undefined,
    mutate: (state: GenerationState) => void,
    stopReason?: 'rejected' | 'failed' | 'ambiguous' | 'scope-unconfirmed',
  ): Promise<OfflineQueueProcessResult | null> {
    return commit.call(queueContext(this), entryId, planned, signal, mutate, stopReason);
  }

  private emitFor(record: JournalRecord, signal?: AbortSignal): Promise<void> {
    return emitFor.call(queueContext(this), record, signal);
  }

  private observeFenced(record: JournalRecord, tombstones?: Tombstone[], signal?: AbortSignal): Promise<void> {
    return observeFenced.call(queueContext(this), record, tombstones, signal);
  }

  private admit(entryId: string, position: Position): boolean {
    return admit.call(queueContext(this), entryId, position);
  }

  private takeWaiters(entryId: string, position: Position, settles: (waiter: Waiter) => boolean): Waiter[] {
    return takeWaiters.call(queueContext(this), entryId, position, settles);
  }

  private observe(record: JournalRecord, tombstones?: Tombstone[]): void {
    return observe.call(queueContext(this), record, tombstones);
  }

  private settleAbsent(entryId: string, tombstones: Tombstone[], lastGeneration: number): void {
    return settleAbsent.call(queueContext(this), entryId, tombstones, lastGeneration);
  }

  private forgetAbsent(present: Set<string>, tombstones: Tombstone[], lastGeneration: number): void {
    return forgetAbsent.call(queueContext(this), present, tombstones, lastGeneration);
  }

  private startObserving(): void {
    return startObserving.call(queueContext(this));
  }

  private revokeAllObjectUrls(): void {
    return revokeAllObjectUrls.call(queueContext(this));
  }

  private revokeObjectUrl(entryId: string): void {
    return revokeObjectUrl.call(queueContext(this), entryId);
  }
}

type AssertQueueContext<Mismatches extends never> = QueueContext;

// Share private members with the internal modules only after checking their types.
function queueContext(queue: OfflineQueue): AssertQueueContext<QueueContextMismatches<OfflineQueue>> {
  return queue as unknown as QueueContext;
}
