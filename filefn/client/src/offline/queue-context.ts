import type {
  OfflineQueueOptions,
  OfflineQueuePartition,
  OfflineQueueLockCoordinator,
  OfflineQueueCapabilities,
  OfflineQueueDirectoryHandle,
  OfflineQueueLimits,
  OfflineQueueEvent,
  OfflineQueueChannel,
  OfflineQueueStageInput,
  OfflineQueueStageResult,
  OfflineQueueHoldResult,
  OfflineQueueEntry,
  OfflineQueuePublicationOutcome,
  OfflineQueueProcessResult,
  OfflineQueueProcessAllItem,
  OfflineQueueReclaimResult,
  OfflineQueueUsage,
  LegacyPendingUploadSummary,
  OfflineQueueOperationContext,
} from './queue-contract.js';
import type {
  GenerationState,
  Waiter,
  Fence,
  TxRevision,
  Position,
  AfterReturn,
  PendingRead,
  STALE,
  LegacyClaim,
  JournalRecord,
  JournalRead,
  BUSY,
  PartitionMeta,
  Tombstone,
  ScopeResolution,
  Plan,
  REPLAN,
} from './queue-support.js';
import type { PendingLocalDescriptor } from '../types.js';
import type { OPFSStore, PendingUpload } from './opfs-store.js';
import type { PendingLocalSourceMetadata } from '../preprocessing/types.js';
import type { TransactionOptions } from './queue-storage.js';

// Check module writes against the concrete field declarations. A structural
// comparison alone cannot detect an accessor with a narrower setter type.
export class QueueState {
  declare private readonly queueStateBrand: never;
  observeTimer: ReturnType<typeof setInterval> | undefined;
  /** The fence of the transaction this instance is running (the partition lock serializes them). */
  txFence: Fence | undefined;
  /** The partition revision of the transaction this instance is running (see `PartitionMeta.revision`). */
  txRevision: TxRevision | undefined;
  /**
   * The partition revision of the last transaction this instance ran (the
   * partition lock orders them): what its newest read of the partition saw.
   * A preview read made at another revision was overtaken by a later read of
   * this instance, whatever entries either saw, and is read again.
   */
  seenRevision: string | undefined;
  partitionIdPromise: Promise<string> | undefined;
  channelPromise: Promise<OfflineQueueChannel | undefined> | undefined;
  posting: Promise<void> = Promise.resolve();
  disposed = false;
}

export interface QueueContext {
  readonly options: OfflineQueueOptions;
  readonly partition: OfflineQueuePartition;
  readonly identity: string;
  readonly instanceId: string;
  readonly rootDirName: string;
  readonly legacyRootDirName: string;
  readonly coordinator: OfflineQueueLockCoordinator | undefined;
  readonly lockSource: OfflineQueueCapabilities['locks'];
  readonly getRoot: (() => Promise<OfflineQueueDirectoryHandle>) | undefined;
  readonly storageSource: OfflineQueueCapabilities['storage'];
  readonly limits: Required<OfflineQueueLimits>;
  readonly terminalRetentionMs: number;
  readonly maxUploadAttempts: number;
  readonly observeIntervalMs: number;
  readonly state: QueueState;
  readonly lifetime: AbortController;
  readonly entryControllers: Map<string, { operationId: string; controller: AbortController }>;
  readonly stepAdmissions: WeakMap<GenerationState, { active: number; passed: boolean; mark?: number }>;
  readonly waiters: Map<string, Waiter[]>;
  readonly listeners: Set<(event: OfflineQueueEvent) => void>;
  readonly workListeners: Set<() => void>;
  readonly disposeListeners: Set<() => void>;
  readonly objectUrls: Map<string, { operationId: string; url: string }>;
  readonly applied: Map<string, Position>;
  capabilities(): OfflineQueueCapabilities;
  principalIsCurrent(signal?: AbortSignal): Promise<boolean>;
  dispose(): void;
  subscribe(listener: (event: OfflineQueueEvent) => void): () => void;
  onDispose(listener: () => void): () => void;
  onWork(listener: () => void): () => void;
  stage(input: OfflineQueueStageInput): Promise<OfflineQueueStageResult>;
  stageAdmitted(
    input: Omit<OfflineQueueStageInput, 'hold'>,
    signal: AbortSignal,
  ): Promise<OfflineQueueStageResult | { status: 'cancelled'; entryId: string; generation: number }>;
  abortStaged(entryId: string, generation: number): Promise<boolean>;
  abortStagedIn(entryId: string, generation: number, after: AfterReturn): Promise<boolean>;
  endAdmission(
    entryId: string,
    generation: number,
    holdId: string,
    aborted: () => boolean,
  ): Promise<'released' | 'cancelled' | 'gone'>;
  admissionLockName(holdId: string): Promise<string>;
  admissionLive(holdId: string): Promise<boolean>;
  stageWith(input: OfflineQueueStageInput, admissionHoldId: string | undefined, admissionSignal?: AbortSignal): Promise<OfflineQueueStageResult>;
  hold(entryId: string, generation: number): Promise<OfflineQueueHoldResult>;
  release(entryId: string, generation: number, holdId: string): Promise<boolean>;
  list(): Promise<OfflineQueueEntry[]>;
  listIn(after: AfterReturn, signal?: AbortSignal): Promise<OfflineQueueEntry[]>;
  get(entryId: string): Promise<OfflineQueueEntry | null>;
  whenSettled(entryId: string, generation: number): Promise<OfflineQueueEntry>;
  cancel(entryId: string, generation?: number): Promise<boolean>;
  cancelIn(entryId: string, generation: number | undefined, after: AfterReturn): Promise<boolean>;
  reconcile(
    entryId: string,
    generation: number,
    publication?: OfflineQueuePublicationOutcome,
  ): Promise<OfflineQueueEntry>;
  reconcileIn(
    entryId: string,
    generation: number,
    publication?: OfflineQueuePublicationOutcome,
  ): Promise<OfflineQueueEntry>;
  process(entryId: string, options?: { signal?: AbortSignal }): Promise<OfflineQueueProcessResult>;
  processIn(entryId: string, options: { signal?: AbortSignal }): Promise<OfflineQueueProcessResult>;
  processAll(options?: { signal?: AbortSignal }): Promise<OfflineQueueProcessAllItem[]>;
  processAllIn(options: { signal?: AbortSignal }): Promise<OfflineQueueProcessAllItem[]>;
  reclaim(): Promise<OfflineQueueReclaimResult>;
  reclaimNow(after: AfterReturn): Promise<OfflineQueueReclaimResult>;
  usage(): Promise<OfflineQueueUsage>;
  getPendingLocalDescriptor(fileId: string): Promise<PendingLocalDescriptor | null>;
  readPendingDescriptor(fileId: string): Promise<PendingRead>;
  deliverPendingDescriptor(read: PendingRead): PendingLocalDescriptor | null | typeof STALE;
  listLegacyUploads(): Promise<LegacyPendingUploadSummary[]>;
  migrateLegacyUpload(
    uploadSessionId: string,
    options: { ownershipVerified: true; entryId?: string },
  ): Promise<OfflineQueueStageResult>;
  readLegacyForMigration(
    readClaim: (root: OfflineQueueDirectoryHandle) => Promise<Blob | null>,
    store: OPFSStore,
    uploadSessionId: string,
  ): Promise<{ claim: LegacyClaim | 'unreadable' | null; legacy: PendingUpload | null; keyShared: boolean }>;
  assertUsable(): void;
  principalMatches(signal: AbortSignal): Promise<boolean>;
  discloseFence(signal?: AbortSignal): Promise<void>;
  disclosing<T, R = T>(
    run: (after: AfterReturn) => Promise<T>,
    onMismatch?: () => R,
    deliver?: (value: T) => R,
    signal?: AbortSignal,
    onAbort?: () => R,
  ): Promise<R>;
  disclosePass(result: OfflineQueueProcessResult, signal: AbortSignal | undefined): Promise<OfflineQueueProcessResult>;
  assertPrincipal(signal: AbortSignal): Promise<void>;
  guardPrincipal(signal: AbortSignal): Promise<void>;
  guardUpload(entryId: string, planned: GenerationState, signal: AbortSignal, admit: boolean): Promise<void>;
  withdrawDispatch(
    entryId: string,
    planned: GenerationState,
    admissions: { active: number; passed: boolean; mark?: number },
  ): Promise<void>;
  withLegacyLock<T>(fn: () => Promise<T>): Promise<T>;
  workChannel(): Promise<OfflineQueueChannel | undefined>;
  announceWork(): void;
  legacyStore(): OPFSStore;
  partitionId(): Promise<string>;
  partitionLockName(): Promise<string>;
  entryKey(entryId: string): Promise<string>;
  transact<T>(
    fn: (root: OfflineQueueDirectoryHandle) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  partitionDir(root: OfflineQueueDirectoryHandle): Promise<OfflineQueueDirectoryHandle>;
  readJournal(dir: OfflineQueueDirectoryHandle): Promise<JournalRecord | null>;
  inspectJournal(dir: OfflineQueueDirectoryHandle): Promise<JournalRead>;
  withEntryLock<T>(entryId: string, fn: () => Promise<T>): Promise<T | typeof BUSY>;
  loadMeta(partitionDir: OfflineQueueDirectoryHandle): Promise<PartitionMeta>;
  writeMeta(partitionDir: OfflineQueueDirectoryHandle, meta: PartitionMeta): Promise<void>;
  bumpRevision(markWhenFull?: boolean): Promise<void>;
  clearRevisionMarks(tx: TxRevision): Promise<void>;
  noteRevision(tx: TxRevision, meta: PartitionMeta): void;
  readRevision(
    partitionDir: OfflineQueueDirectoryHandle,
  ): Promise<{ epoch: string; value: number; marks: string[]; corrupt?: true }>;
  removePath(dir: OfflineQueueDirectoryHandle, name: string, recursive?: boolean): Promise<void>;
  notifyWork(): void;
  notifyLocal(): void;
  noteRemoval(partitionDir: OfflineQueueDirectoryHandle, records: JournalRecord[]): Promise<void>;
  readEntry(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
    withCancelled?: boolean,
  ): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true } | null>;
  requireRecord(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
  ): Promise<{ dir: OfflineQueueDirectoryHandle; record: JournalRecord; cancelled?: true }>;
  readAll(root: OfflineQueueDirectoryHandle): Promise<JournalRecord[]>;
  readAllIn(partitionDir: OfflineQueueDirectoryHandle): Promise<JournalRecord[]>;
  scanIn(partitionDir: OfflineQueueDirectoryHandle): Promise<{ records: JournalRecord[]; cancelled: JournalRecord[] }>;
  finishCancelled(
    partitionDir: OfflineQueueDirectoryHandle,
    dir: OfflineQueueDirectoryHandle,
    name: string,
    record: JournalRecord,
    tally?: OfflineQueueReclaimResult,
  ): Promise<void>;
  writeRecord(dir: OfflineQueueDirectoryHandle, record: JournalRecord): Promise<void>;
  lookup(entryId: string): Promise<void>;
  read(entryId: string): Promise<{ record: JournalRecord | null; settle: () => void }>;
  settleAfterReturn(settle: () => void): void;
  stageBytes(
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
    admissionSignal?: AbortSignal,
  ): Promise<OfflineQueueStageResult>;
  stageIn(
    partitionDir: OfflineQueueDirectoryHandle,
    input: OfflineQueueStageInput & { entryId: string; fileId: string; fileName: string; mimeType: string },
    bytes: ArrayBuffer,
    localSource: PendingLocalSourceMetadata,
    migration: { source: string; key?: string; keyShared?: boolean; admissionId?: string } | undefined,
  ): Promise<
    | Exclude<OfflineQueueStageResult, { status: 'staged' }>
    | { status: 'staged'; record: JournalRecord; holdId: string | undefined; tombstones: Tombstone[] | undefined }
  >;
  ensureCapacity(
    partitionDir: OfflineQueueDirectoryHandle,
    addEntries: number,
    addBytes: number,
    target: string,
  ): Promise<Extract<OfflineQueueStageResult, { reason: 'capacity' }> | null>;
  measure(partitionDir: OfflineQueueDirectoryHandle): Promise<OfflineQueueUsage>;
  reclaimIn(
    partitionDir: OfflineQueueDirectoryHandle,
    pressure: boolean,
    protect?: string,
  ): Promise<OfflineQueueReclaimResult>;
  runPipeline(
    entryId: string,
    signal: AbortSignal | undefined,
    started: Promise<unknown>[],
  ): Promise<OfflineQueueProcessResult>;
  resolveReplayScope(signal: AbortSignal | undefined): Promise<{ scope: string } | { error: unknown }>;
  stoppedResult(error: unknown, signal: AbortSignal | undefined): OfflineQueueProcessResult | null;
  stepController(
    entryId: string,
    operationId: string,
    signal: AbortSignal | undefined,
  ): { controller: AbortController; release: () => void };
  operationContext(entryId: string, cur: GenerationState, signal: AbortSignal): OfflineQueueOperationContext;
  planStep(
    root: OfflineQueueDirectoryHandle,
    entryId: string,
    signal: AbortSignal | undefined,
    started: Promise<unknown>[],
    bound: ScopeResolution | undefined,
  ): Promise<Plan>;
  finishStep(
    entryId: string,
    plan: Extract<Plan, { record: JournalRecord }>,
    signal: AbortSignal | undefined,
  ): Promise<OfflineQueueProcessResult | null | typeof REPLAN>;
  recordFailure(
    entryId: string,
    plan: Extract<Plan, { record: JournalRecord }>,
    error: unknown,
    signal: AbortSignal | undefined,
  ): Promise<OfflineQueueProcessResult | null>;
  commit(
    entryId: string,
    planned: JournalRecord,
    signal: AbortSignal | undefined,
    mutate: (state: GenerationState) => void,
    stopReason?: 'rejected' | 'failed' | 'ambiguous' | 'scope-unconfirmed',
  ): Promise<OfflineQueueProcessResult | null>;
  emitFor(record: JournalRecord, signal?: AbortSignal): Promise<void>;
  observeFenced(record: JournalRecord, tombstones?: Tombstone[], signal?: AbortSignal): Promise<void>;
  admit(entryId: string, position: Position): boolean;
  takeWaiters(entryId: string, position: Position, settles: (waiter: Waiter) => boolean): Waiter[];
  observe(record: JournalRecord, tombstones?: Tombstone[]): void;
  settleAbsent(entryId: string, tombstones: Tombstone[], lastGeneration: number): void;
  forgetAbsent(present: Set<string>, tombstones: Tombstone[], lastGeneration: number): void;
  startObserving(): void;
  revokeAllObjectUrls(): void;
  revokeObjectUrl(entryId: string): void;
}

declare const missingQueueMember: unique symbol;

// An index signature lets TypeScript look up private members by name.
// Declared members keep their own types. Missing members get the sentinel.
type QueueMembers<Queue> = Queue & Record<string, typeof missingQueueMember>;

// Compare signatures without method assignability allowing narrower parameters.
type SameMember<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends (<T>() => T extends Expected ? 1 : 2) ? true : false;

// A getter and a readonly field keep their read type when indexed. Check
// writability on the property itself so context assignments stay valid.
type IsWritable<T, Key extends keyof T> =
  SameMember<Pick<T, Key>, Readonly<Pick<T, Key>>> extends true ? false : true;

export type QueueContextMismatches<Queue> = {
  [Key in keyof QueueContext]-?: SameMember<QueueMembers<Queue>[Key], QueueContext[Key]> extends true
    ? IsWritable<QueueMembers<Queue>, Key> extends IsWritable<QueueContext, Key> ? never : Key
    : Key;
}[keyof QueueContext];
