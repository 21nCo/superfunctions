/**
 * Storage adapter types for local persistence
 */

export type DatafnHydrationState = "notStarted" | "hydrating" | "ready";

/**
 * Factory function for creating storage adapters with namespace-based isolation.
 * Used for multi-user/multi-tenant data isolation.
 *
 * @example
 * ```typescript
 * const storageFactory: DatafnStorageFactory = (namespace) => {
 *   return IndexedDbStorageAdapter.createForNamespace("my-app", namespace);
 * };
 * ```
 */
export type DatafnStorageFactory = (
  namespace: string,
) => DatafnStorageAdapter;

export type DatafnChangelogEntry = {
  /** Monotonic local sequence (assigned by storage adapter). */
  seq: number;
  clientId: string;
  mutationId: string;
  mutation: Record<string, unknown>;
  timestampMs: number;
  /** Actor ID for audit attribution (when available) - AUD-001 */
  actorId?: string;
  /** ISO 8601 timestamp - AUD-001 */
  timestamp?: string;
  /** This mutation expired or was refused. Only its local repair remains. */
  repairPending?: boolean;
  /** The outcome is final, even if an earlier entry still prevents prefix cleanup. */
  settled?: boolean;
  /** Earliest time a debounced write can be sent. */
  deferredUntil?: number;
  /** Earliest time an unresolved push outcome may be retried. */
  retryAfter?: number;
  /** The adapter has written the entry but optimistic application is incomplete. */
  staging?: boolean;
  /** `[resource, id]` keys of the records this edit detached its target from. */
  unlinks?: string[];
  /** `[resource, id]` keys of the records this delete removed locally through relation cascades. */
  cascades?: string[];
  /**
   * When a request carrying this edit first left the client; `null` while it has never been sent.
   * Only an edit with a time can expire by age. Missing means an older client queued it.
   */
  sentAt?: number | null;
  /** A merge: whether it created its record when written. Unknown counts as creating. */
  creates?: boolean;
};

/** Counts applied offline repairs, shared by every client of one database. */
export const REPAIR_EPOCH_CURSOR = "__datafn_repair_epoch__";
/** Counts local clears, so a late push reply cannot settle an entry written after one. */
export const CLEAR_EPOCH_CURSOR = "__datafn_clear_epoch__";
export const OPTIMISTIC_TRANSACTION_ESCAPED = Symbol.for("@datafn/client/optimistic-transaction-escaped");

export class OptimisticTransactionCommittedError extends Error {
  constructor(readonly original: unknown, readonly canRetry: boolean) {
    super("Optimistic transaction committed before application finished");
  }
}

export type ChangelogListOptions = { limit?: number; includeDeferred?: boolean };
export type ChangelogUpdate = Pick<DatafnChangelogEntry, "seq"> &
  Partial<Pick<DatafnChangelogEntry, "settled" | "repairPending" | "deferredUntil" | "retryAfter" | "staging" | "cascades" | "creates" | "sentAt">> &
  { expectedDeferredUntil?: number };

export interface DatafnStorageAdapterCapabilities {
  /**
   * `mergeRecord` atomically chooses between applying `partial` to an existing
   * record and creating a missing record from the complete `options.ifMissing`
   * payload. It must not reapply `partial` to that creation payload.
   */
  readonly atomicMergeIfMissing?: boolean;
  /**
   * `mergeRecord` calls `options.onResolved` inside its atomic write with
   * whether it created the record. Callers pass the callback only to
   * adapters that set this.
   */
  readonly reportsMergeOutcome?: boolean;
}

export interface DatafnStorageAdapter {
  readonly capabilities?: DatafnStorageAdapterCapabilities;

  // Records (by resource)
  getRecord(
    resource: string,
    id: string,
  ): Promise<Record<string, unknown> | null>;
  listRecords(resource: string): Promise<Record<string, unknown>[]>;
  upsertRecord(
    resource: string,
    record: Record<string, unknown>,
  ): Promise<void>;
  /**
   * Optional bulk upsert. Adapters that implement it write all records in one
   * backend transaction; callers fall back to `upsertRecord` per record.
   */
  upsertRecords?(
    resource: string,
    records: Array<Record<string, unknown>>,
  ): Promise<void>;
  deleteRecord(resource: string, id: string): Promise<void>;
  
  /**
   * Atomic read-modify-write merge. MUST be linearizable across every adapter
   * instance through a backend transaction or equivalent coordination primitive.
   * If the record does not exist, creates from `options.ifMissing` when
   * supplied, otherwise from `partial`.
   * Uses one-level-deep merge for object-type fields.
   */
  mergeRecord(
    resource: string, 
    id: string, 
    partial: Record<string, unknown>,
    options?: {
      /** Complete creation payload used instead of `partial` when absent. */
      ifMissing?: Record<string, unknown>;
      /**
       * Called inside the atomic read-modify-write with whether the record
       * was missing and has been created. Passed only to adapters that set
       * `capabilities.reportsMergeOutcome`.
       */
      onResolved?: (outcome: { created: boolean }) => void;
    },
  ): Promise<Record<string, unknown>>;

  // Join rows (many-many)
  listJoinRows(relationKey: string): Promise<Array<Record<string, unknown>>>;
  getJoinRows(
    relationKey: string,
    fromId: string,
  ): Promise<Array<Record<string, unknown>>>;
  getJoinRowsInverse(
    relationKey: string,
    toId: string,
  ): Promise<Array<Record<string, unknown>>>;
  upsertJoinRow(
    relationKey: string,
    row: Record<string, unknown>,
  ): Promise<void>;
  setJoinRows(
    relationKey: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<void>;
  deleteJoinRow(relationKey: string, from: string, to: string): Promise<void>;

  // Convenience query
  findRecords(
    resource: string,
    field: string,
    value: unknown,
  ): Promise<Record<string, unknown>[]>;

  // Sync state
  getCursor(resource: string): Promise<string | null>;
  setCursor(resource: string, cursor: string | null): Promise<void>;
  getHydrationState(resource: string): Promise<DatafnHydrationState>;
  setHydrationState(
    resource: string,
    state: DatafnHydrationState,
  ): Promise<void>;

  // Offline change log
  changelogAppend(
    entry: Omit<DatafnChangelogEntry, "seq">,
    options?: { replaceDeferred?: boolean },
  ): Promise<DatafnChangelogEntry>;
  changelogList(options?: ChangelogListOptions): Promise<DatafnChangelogEntry[]>;
  changelogAck(options: { throughSeq: number }): Promise<void>;
  changelogPruneSettled?(sequences: readonly number[]): Promise<void>;
  changelogUpdate?(updates: readonly ChangelogUpdate[]): Promise<void>;
  withSyncLock?<T>(domain: "write" | "outbox", work: () => Promise<T>): Promise<T>;
  readonly supportsOptimisticTransaction?: boolean;
  readonly hasWrappedOptimisticMethods?: boolean;
  /** Tracks writes to the live adapter, apart from its scoped transaction. */
  readonly optimisticWriteRevision?: number;
  /** Commits the optimistic record and join changes together with their outbox entry. */
  withOptimisticTransaction?<T>(work: (storage: DatafnStorageAdapter) => Promise<T>): Promise<T>;
  /**
   * Largest sequence number in the changelog, or null when it is empty.
   * Optional; callers fall back to listing the changelog.
   */
  changelogLastSeq?(): Promise<number | null>;
  changelogTail?(): Promise<DatafnChangelogEntry | undefined>;

  // Counts for reconcile (SYNC-007)
  countRecords(resource: string): Promise<number>;
  countJoinRows(relationKey: string): Promise<number>;

  // Lifecycle (CLN-001, CLN-002)
  /** Close all connections and release resources. */
  close(): Promise<void>;
  /** Delete all data across all stores. */
  clearAll(): Promise<void>;

  // Health check (HEAL-001)
  /** 
   * Health check: verify core stores exist and are accessible.
   * Returns { ok: true, issues: [] } when healthy.
   * Returns { ok: false, issues: [...] } when corrupted or inaccessible.
   */
  healthCheck(): Promise<{ ok: boolean; issues: string[] }>;
}
