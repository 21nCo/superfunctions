/**
 * In-memory storage adapter for testing and development.
 * Implements deterministic ordering and changelog deduplication.
 */

import type {
  ChangelogListOptions,
  ChangelogUpdate,
  DatafnStorageAdapter,
  DatafnHydrationState,
  DatafnChangelogEntry,
} from "../storage.js";
import { CLEAR_EPOCH_CURSOR, REPAIR_EPOCH_CURSOR, OPTIMISTIC_TRANSACTION_ESCAPED } from "../storage.js";
import { KV_RESOURCE_NAME, TIMEZONE_CHANGE_RESOURCE_NAME } from "@datafn/core";
import {
  hasWrappedOptimisticMethods,
  validateHydrationState,
  validateTransition,
  validateCursor,
} from "./shared.js";

function validateMutation(mutation: any): void {
  if (!mutation.clientId) throw new Error("Missing clientId in mutation");
  if (!mutation.mutationId) throw new Error("Missing mutationId in mutation");
}

function isInternalCursorKey(resource: string): boolean {
  return resource === "__global_cursor__" || resource === "__datafn_actor_feed__" || resource === CLEAR_EPOCH_CURSOR || resource === REPAIR_EPOCH_CURSOR;
}

type RecordTables = Map<string, Map<string, Record<string, unknown>>>;

/**
 * A scope's view of a table: its own writes over an unchanged base, so a
 * transaction costs what it writes, not the size of the table.
 */
class OverlayTable extends Map<string, Record<string, unknown>> {
  private readonly removed = new Set<string>();
  constructor(private readonly base: Map<string, Record<string, unknown>>) {
    super();
  }
  override get(key: string) {
    return this.removed.has(key) ? undefined : super.has(key) ? super.get(key) : this.base.get(key);
  }
  override has(key: string) {
    return this.removed.has(key) ? false : super.has(key) || this.base.has(key);
  }
  override set(key: string, value: Record<string, unknown>) {
    this.removed.delete(key);
    return super.set(key, value);
  }
  override delete(key: string) {
    const known = this.has(key);
    super.delete(key);
    if (this.base.has(key)) this.removed.add(key);
    return known;
  }
  override get size() {
    let size = super.size;
    for (const key of this.base.keys()) if (!this.removed.has(key) && !super.has(key)) size++;
    return size;
  }
  override *entries(): MapIterator<[string, Record<string, unknown>]> {
    for (const [key, value] of this.base) {
      if (this.removed.has(key)) continue;
      yield [key, super.has(key) ? super.get(key)! : value];
    }
    for (const entry of super.entries()) if (!this.base.has(entry[0])) yield entry;
  }
  override *keys(): MapIterator<string> {
    for (const [key] of this.entries()) yield key;
  }
  override *values(): MapIterator<Record<string, unknown>> {
    for (const [, value] of this.entries()) yield value;
  }
  override [Symbol.iterator]() {
    return this.entries();
  }
  override forEach(callback: (value: Record<string, unknown>, key: string, map: Map<string, Record<string, unknown>>) => void) {
    for (const [key, value] of this.entries()) callback(value, key, this);
  }
}

export class MemoryStorageAdapter implements DatafnStorageAdapter {
  readonly capabilities = { atomicMergeIfMissing: true, reportsMergeOutcome: true } as const;
  private records: RecordTables = new Map();
  private joinRows: RecordTables = new Map();
  private cursors = new Map<string, string>();
  private hydration = new Map<string, DatafnHydrationState>();
  private changelog: DatafnChangelogEntry[] = [];
  private changelogSeq = 1;
  private storageRevision = 0;
  // PER-006: O(1) dedup index keyed by "clientId:mutationId"
  private changelogIndex = new Map<string, DatafnChangelogEntry>();
  private validResources?: Set<string>;
  /** Journal changes made inside an optimistic transaction, over the unchanged live journal. */
  private journalScope?: {
    appended: DatafnChangelogEntry[];
    index: Map<string, DatafnChangelogEntry>;
    patched: Map<number, DatafnChangelogEntry>;
    removed: Set<number>;
  };
  private optimisticWrites?: {
    owner: MemoryStorageAdapter;
    tables: WeakSet<Map<string, Record<string, unknown>>>;
    commit: Array<() => void>;
  };

  constructor(resources?: string[]) {
    if (resources) {
      this.validResources = new Set(resources);
      // Ensure built-in KV resource is always valid (KV-001)
      this.validResources.add(KV_RESOURCE_NAME);
      this.validResources.add(TIMEZONE_CHANGE_RESOURCE_NAME);
    }
    // Always create KV store (KV-001)
    this.records.set("kv", new Map());
    this.records.set(TIMEZONE_CHANGE_RESOURCE_NAME, new Map());
  }

  private validateTableName(table: string) {
    if (this.validResources && !this.validResources.has(table)) {
      throw new Error(`Unknown table: ${table}`);
    }
  }

  // --- Records ---

  async getRecord(
    resource: string,
    id: string,
  ): Promise<Record<string, unknown> | null> {
    this.validateTableName(resource);
    const table = this.records.get(resource);
    return table?.get(id) || null;
  }

  async listRecords(resource: string): Promise<Record<string, unknown>[]> {
    this.validateTableName(resource);
    const table = this.records.get(resource);
    if (!table) return [];

    // STORAGE-MEM-001: Deterministic ordering by id:asc
    return Array.from(table.values()).sort((a, b) => {
      const idA = (a.id as string) || "";
      const idB = (b.id as string) || "";
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    });
  }

  async upsertRecord(
    resource: string,
    record: Record<string, unknown>,
  ): Promise<void> {
    this.validateTableName(resource);
    const id = record.id as string;
    if (!id) throw new Error("Record missing id");
    this.writeRow(this.records, resource, id, record);
  }

  async deleteRecord(resource: string, id: string): Promise<void> {
    this.validateTableName(resource);
    this.writeRow(this.records, resource, id);
  }

  /**
   * Atomic read-modify-write merge using one-level-deep merge.
   */
  async mergeRecord(
    resource: string,
    id: string,
    partial: Record<string, unknown>,
    options?: {
      ifMissing?: Record<string, unknown>;
      onResolved?: (outcome: { created: boolean }) => void;
    },
  ): Promise<Record<string, unknown>> {
    this.validateTableName(resource);
    if (!id) throw new Error("Record missing id");
    const existing = this.records.get(resource)?.get(id);

    // One-level deep merge
    const merged = existing
      ? this.deepMergeOneLevel(existing, partial)
      : { ...(options?.ifMissing ?? partial), id };
    
    merged.id = id;
    this.writeRow(this.records, resource, id, merged);
    try {
      options?.onResolved?.({ created: !existing });
    } catch {
      // The outcome is advisory; the write itself succeeded.
    }
    return merged;
  }

  private deepMergeOneLevel(
    target: Record<string, unknown>,
    source: Record<string, unknown>,
  ): Record<string, unknown> {
    const result = { ...target };
    for (const key of Object.keys(source)) {
      const sv = source[key];
      const tv = target[key];
      if (
        sv !== null &&
        typeof sv === "object" &&
        !Array.isArray(sv) &&
        tv !== null &&
        typeof tv === "object" &&
        !Array.isArray(tv)
      ) {
        // One-level deep merge for objects
        result[key] = { ...tv, ...sv };
      } else {
        // Overwrite for everything else
        result[key] = sv;
      }
    }
    return result;
  }

  // --- Join Rows ---

  async listJoinRows(
    relationKey: string,
  ): Promise<Array<Record<string, unknown>>> {
    // Validate relationKey? It is "Resource.relation".
    // We could validate the resource part if we parse it.
    // But requirement says "validate table names". Join tables are internal?
    // Let's skip strict validation for relationKey for now unless we enforce schema awareness for relations too.
    const table = this.joinRows.get(relationKey);
    if (!table) return [];

    // Deterministic sort by from, to
    return Array.from(table.values()).sort((a, b) => {
      const keyA = `${a.from}:${a.to}`;
      const keyB = `${b.from}:${b.to}`;
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    });
  }

  async getJoinRows(
    relationKey: string,
    fromId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const table = this.joinRows.get(relationKey);
    if (!table) return [];

    // Filter by fromId and sort by to
    return Array.from(table.values())
      .filter((row) => row.from === fromId)
      .sort((a, b) => {
        const idA = (a.to as string) || "";
        const idB = (b.to as string) || "";
        return idA < idB ? -1 : idA > idB ? 1 : 0;
      });
  }

  async getJoinRowsInverse(
    relationKey: string,
    toId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const table = this.joinRows.get(relationKey);
    if (!table) return [];

    // Filter by toId and sort by from
    return Array.from(table.values())
      .filter((row) => row.to === toId)
      .sort((a, b) => {
        const idA = (a.from as string) || "";
        const idB = (b.from as string) || "";
        return idA < idB ? -1 : idA > idB ? 1 : 0;
      });
  }

  async upsertJoinRow(
    relationKey: string,
    row: Record<string, unknown>,
  ): Promise<void> {
    this.writeRow(this.joinRows, relationKey, `${row.from}:${row.to}`, row);
  }

  async setJoinRows(
    relationKey: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<void> {
    for (const row of rows) this.writeRow(this.joinRows, relationKey, `${row.from}:${row.to}`, row);
  }

  async deleteJoinRow(relationKey: string, from: string, to: string): Promise<void> {
    this.writeRow(this.joinRows, relationKey, `${from}:${to}`);
  }

  async findRecords(
    resource: string,
    field: string,
    value: unknown,
  ): Promise<Record<string, unknown>[]> {
    this.validateTableName(resource);
    const table = this.records.get(resource);
    if (!table) return [];

    return Array.from(table.values())
      .filter((r) => r[field] === value)
      .sort((a, b) => {
        const idA = (a.id as string) || "";
        const idB = (b.id as string) || "";
        return idA < idB ? -1 : idA > idB ? 1 : 0;
      });
  }

  // --- Sync State ---

  async getCursor(resource: string): Promise<string | null> {
    // Skip validation for internal cursor keys (SYNC-CURSOR-001)
    if (!isInternalCursorKey(resource)) {
      this.validateTableName(resource);
    }
    return this.cursors.get(resource) || null;
  }

  async setCursor(resource: string, cursor: string | null): Promise<void> {
    // Skip validation for internal cursor keys (SYNC-CURSOR-001)
    if (!isInternalCursorKey(resource)) {
      this.validateTableName(resource);
    }
    validateCursor(cursor);
    if (cursor === null) {
      this.cursors.delete(resource);
    } else {
      this.cursors.set(resource, cursor);
    }
  }

  async getHydrationState(resource: string): Promise<DatafnHydrationState> {
    this.validateTableName(resource);
    return this.hydration.get(resource) || "notStarted";
  }

  async setHydrationState(
    resource: string,
    state: DatafnHydrationState,
  ): Promise<void> {
    this.validateTableName(resource);
    validateHydrationState(state);
    const current = this.hydration.get(resource) || "notStarted";
    validateTransition(current, state);
    this.hydration.set(resource, state);
  }

  // --- Changelog ---

  async changelogAppend(
    entry: Omit<DatafnChangelogEntry, "seq">,
    options?: { replaceDeferred?: boolean },
  ): Promise<DatafnChangelogEntry> {
    validateMutation(entry);
    this.storageRevision++;
    // CLIENT-CHANGELOG-001: Deduplicate by (clientId, mutationId)
    // PER-006: O(1) lookup via Map index instead of O(n) .find()
    const dedupeKey = `${entry.clientId}:${entry.mutationId}`;
    const scope = this.journalScope;
    const existing = scope?.index.get(dedupeKey) ?? this.changelogIndex.get(dedupeKey);
    if (existing?.staging && existing.settled) {
      // The failed local apply never entered the send order. Append its retry
      // at the current tail while keeping the original age limit.
      if (scope) {
        const own = scope.appended.indexOf(existing);
        if (own >= 0) scope.appended.splice(own, 1);
        else scope.removed.add(existing.seq);
      } else {
        this.changelog = this.changelog.filter(({ seq }) => seq !== existing.seq);
      }
      entry = { ...entry, timestampMs: existing.timestampMs, timestamp: existing.timestamp };
    } else if (existing) {
      if (options?.replaceDeferred && existing.deferredUntil !== undefined) {
        Object.assign(this.ownEntry(existing), entry, { timestampMs: existing.timestampMs, timestamp: existing.timestamp });
      }
      return scope?.index.get(dedupeKey) ?? existing;
    }

    const newEntry: DatafnChangelogEntry = {
      ...entry,
      seq: this.changelogSeq++,
    };
    if (scope) {
      scope.appended.push(newEntry);
      scope.index.set(dedupeKey, newEntry);
    } else {
      this.changelog.push(newEntry);
      this.changelogIndex.set(dedupeKey, newEntry);
    }
    return newEntry;
  }

  /** The entry to modify: inside a transaction, a private copy of a live one. */
  private ownEntry(entry: DatafnChangelogEntry): DatafnChangelogEntry {
    const scope = this.journalScope;
    if (!scope || scope.appended.includes(entry) || scope.patched.get(entry.seq) === entry) return entry;
    const copy = scope.patched.get(entry.seq) ?? { ...entry };
    scope.patched.set(entry.seq, copy);
    scope.index.set(`${entry.clientId}:${entry.mutationId}`, copy);
    return copy;
  }

  /** The journal as this scope sees it. */
  private journal(): DatafnChangelogEntry[] {
    const scope = this.journalScope;
    if (!scope) return this.changelog;
    return [
      ...this.changelog.filter(({ seq }) => !scope.removed.has(seq)).map((entry) => scope.patched.get(entry.seq) ?? entry),
      ...scope.appended,
    ];
  }

  async changelogList(
    options: ChangelogListOptions = {},
  ): Promise<DatafnChangelogEntry[]> {
    const limit = options.limit || 100;
    const journal = this.journal();
    return (options.includeDeferred ? journal : journal.filter((entry) => entry.deferredUntil === undefined))
      .slice(0, limit);
  }

  async changelogLastSeq(): Promise<number | null> {
    return (await this.changelogTail())?.seq ?? null;
  }

  async changelogTail(): Promise<DatafnChangelogEntry | undefined> {
    const journal = this.journal();
    return journal[journal.length - 1];
  }

  async changelogUpdate(updates: readonly ChangelogUpdate[]): Promise<void> {
    this.storageRevision++;
    for (const { expectedDeferredUntil, ...patch } of updates) {
      const live = this.entryBySeq(patch.seq);
      if (live && (expectedDeferredUntil === undefined || live.deferredUntil === expectedDeferredUntil)) {
        Object.assign(this.ownEntry(live), patch);
      }
    }
  }

  /** Finds an entry in this scope's view of the journal without building the view. */
  private entryBySeq(seq: number): DatafnChangelogEntry | undefined {
    const scope = this.journalScope;
    const appended = scope?.appended.find((entry) => entry.seq === seq);
    if (appended) return appended;
    if (scope?.removed.has(seq)) return undefined;
    const patched = scope?.patched.get(seq);
    if (patched) return patched;
    let low = 0;
    let high = this.changelog.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const entry = this.changelog[middle];
      if (entry.seq === seq) return entry;
      if (entry.seq < seq) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  private writeRow(tables: RecordTables, tableName: string, key: string, value?: Record<string, unknown>) {
    let table = tables.get(tableName);
    if (!table && value === undefined) return;
    const staged = this.optimisticWrites;
    if (!table || (staged && !staged.tables.has(table))) {
      table = staged && table ? new OverlayTable(table) : new Map(table);
      tables.set(tableName, table);
      staged?.tables.add(table);
    }
    this.storageRevision++;
    if (value === undefined) table.delete(key);
    else table.set(key, value);
    if (staged) {
      const owner = staged.owner;
      const tableSet = tables === this.records ? owner.records : owner.joinRows;
      staged.commit.push(() => owner.writeRow(tableSet, tableName, key, value));
    }
  }

  get hasWrappedOptimisticMethods(): boolean {
    return hasWrappedOptimisticMethods(this, MemoryStorageAdapter.prototype);
  }

  get optimisticWriteRevision(): number {
    return this.storageRevision;
  }

  get supportsOptimisticTransaction(): boolean {
    // A customized merge can be bound to the live adapter instead of the scoped copy.
    return this.mergeRecord === MemoryStorageAdapter.prototype.mergeRecord;
  }

  withOptimisticTransaction<T>(work: (storage: DatafnStorageAdapter) => Promise<T>): Promise<T> {
    return this.withLock("optimistic", async () => {
      for (;;) {
        const revision = this.storageRevision;
        const scoped: MemoryStorageAdapter = Object.create(this);
        const commit: Array<() => void> = [];
        scoped.optimisticWrites = { owner: this, tables: new WeakSet(), commit };
        scoped.records = new Map(this.records);
        scoped.joinRows = new Map(this.joinRows);
        const scope = scoped.journalScope = { appended: [], index: new Map(), patched: new Map(), removed: new Set<number>() };
        const result = await work(scoped);
        if (revision !== this.storageRevision) {
          if (this.hasWrappedOptimisticMethods) throw OPTIMISTIC_TRANSACTION_ESCAPED;
          continue;
        }
        for (const write of commit) write();
        this.commitJournal(scope);
        this.changelogSeq = scoped.changelogSeq;
        this.storageRevision++;
        return result;
      }
    });
  }

  /** Publishes the journal changes a transaction made, touching only what it changed. */
  private commitJournal(scope: NonNullable<MemoryStorageAdapter["journalScope"]>) {
    if (scope.removed.size > 0) {
      for (const entry of this.changelog) {
        if (scope.removed.has(entry.seq)) this.changelogIndex.delete(`${entry.clientId}:${entry.mutationId}`);
      }
      this.changelog = this.changelog.filter(({ seq }) => !scope.removed.has(seq));
    }
    for (const [seq, copy] of scope.patched) {
      let low = 0;
      let high = this.changelog.length - 1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const live = this.changelog[middle];
        if (live.seq === seq) { Object.assign(live, copy); break; }
        if (live.seq < seq) low = middle + 1;
        else high = middle - 1;
      }
    }
    for (const entry of scope.appended) {
      this.changelog.push(entry);
      this.changelogIndex.set(`${entry.clientId}:${entry.mutationId}`, entry);
    }
  }

  private readonly syncLocks = new Map<string, Promise<unknown>>();

  withSyncLock<T>(domain: "write" | "outbox", work: () => Promise<T>): Promise<T> {
    return this.withLock(domain, work);
  }

  private async withLock<T>(domain: string, work: () => Promise<T>): Promise<T> {
    const previous = this.syncLocks.get(domain);
    const operation = (previous?.catch(() => {}) ?? Promise.resolve()).then(work);
    this.syncLocks.set(domain, operation);
    try {
      return await operation;
    } finally {
      if (this.syncLocks.get(domain) === operation) this.syncLocks.delete(domain);
    }
  }

  async changelogPruneSettled(sequences: readonly number[]) {
    if (this.journalScope) throw new Error("The journal cannot be cleaned up inside an optimistic transaction");
    this.storageRevision++;
    const selected = new Set(sequences);
    this.changelog = this.changelog.filter((entry) => {
      if (!entry.settled || !selected.has(entry.seq)) return true;
      this.changelogIndex.delete(`${entry.clientId}:${entry.mutationId}`);
      return false;
    });
  }

  async changelogAck(options: { throughSeq: number }): Promise<void> {
    if (this.journalScope) throw new Error("The journal cannot be cleaned up inside an optimistic transaction");
    this.storageRevision++;
    // Remove acked entries from both array and index
    const removed = this.changelog.filter((e) => e.seq <= options.throughSeq);
    for (const entry of removed) {
      this.changelogIndex.delete(`${entry.clientId}:${entry.mutationId}`);
    }
    this.changelog = this.changelog.filter((e) => e.seq > options.throughSeq);
  }

  // --- Counts for reconcile (SYNC-007) ---

  async countRecords(resource: string): Promise<number> {
    this.validateTableName(resource);
    const table = this.records.get(resource);
    return table ? table.size : 0;
  }

  async countJoinRows(relationKey: string): Promise<number> {
    const table = this.joinRows.get(relationKey);
    return table ? table.size : 0;
  }

  // --- Lifecycle (CLN-001, CLN-002) ---

  async close(): Promise<void> {
    // Memory adapter has no connections to close
    return Promise.resolve();
  }

  async clearAll(): Promise<void> {
    if (this.journalScope) throw new Error("The journal cannot be cleaned up inside an optimistic transaction");
    this.storageRevision++;
    this.changelogSeq = 1;
    this.records.clear();
    this.joinRows.clear();
    this.cursors.clear();
    this.hydration.clear();
    this.changelog = [];
    this.changelogIndex.clear();
    // Always recreate KV store (KV-001)
    this.records.set("kv", new Map());
  }

  // --- Health Check (HEAL-001) ---

  async healthCheck(): Promise<{ ok: boolean; issues: string[] }> {
    // Memory adapter is always healthy (no external dependencies)
    return { ok: true, issues: [] };
  }
}
