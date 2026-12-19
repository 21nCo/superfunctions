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
import { KV_RESOURCE_NAME, TIMEZONE_CHANGE_RESOURCE_NAME } from "@datafn/core";
import {
  validateHydrationState,
  validateTransition,
  validateCursor,
} from "./shared.js";

function validateMutation(mutation: any): void {
  if (!mutation.clientId) throw new Error("Missing clientId in mutation");
  if (!mutation.mutationId) throw new Error("Missing mutationId in mutation");
}

function isInternalCursorKey(resource: string): boolean {
  return resource === "__global_cursor__" || resource === "__datafn_actor_feed__";
}

export class MemoryStorageAdapter implements DatafnStorageAdapter {
  readonly capabilities = { atomicMergeIfMissing: true, reportsMergeOutcome: true } as const;
  private records = new Map<string, Map<string, Record<string, unknown>>>();
  private joinRows = new Map<string, Map<string, Record<string, unknown>>>();
  private cursors = new Map<string, string>();
  private hydration = new Map<string, DatafnHydrationState>();
  private changelog: DatafnChangelogEntry[] = [];
  private changelogSeq = 1;
  // PER-006: O(1) dedup index keyed by "clientId:mutationId"
  private changelogIndex = new Map<string, DatafnChangelogEntry>();
  private validResources?: Set<string>;
  private undoOptimisticWrite?: Array<() => void>;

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
    if (!this.records.has(resource)) {
      this.records.set(resource, new Map());
    }
    const id = record.id as string;
    if (!id) throw new Error("Record missing id");
    this.setOptimisticValue(this.records.get(resource)!, id, record);
  }

  async deleteRecord(resource: string, id: string): Promise<void> {
    this.validateTableName(resource);
    const table = this.records.get(resource);
    if (table) {
      this.setOptimisticValue(table, id);
    }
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
    let table = this.records.get(resource);
    if (!table) {
      table = new Map();
      this.records.set(resource, table);
    }
    const existing = table.get(id);
    
    // One-level deep merge
    const merged = existing
      ? this.deepMergeOneLevel(existing, partial)
      : { ...(options?.ifMissing ?? partial), id };
    
    merged.id = id;
    this.setOptimisticValue(table, id, merged);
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
    if (!this.joinRows.has(relationKey)) {
      this.joinRows.set(relationKey, new Map());
    }
    // Composite key for storage
    const key = `${row.from}:${row.to}`;
    this.setOptimisticValue(this.joinRows.get(relationKey)!, key, row);
  }

  async setJoinRows(
    relationKey: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (!this.joinRows.has(relationKey)) {
      this.joinRows.set(relationKey, new Map());
    }
    const table = this.joinRows.get(relationKey)!;
    // This is "set" (replace for these rows? or replace all? "stores join rows")
    // Usually used for syncing/bulk update.
    // Assuming upsert semantics for the provided rows.
    for (const row of rows) {
      const key = `${row.from}:${row.to}`;
      table.set(key, row);
    }
  }

  async deleteJoinRow(
    relationKey: string,
    from: string,
    to: string,
  ): Promise<void> {
    const table = this.joinRows.get(relationKey);
    if (table) {
      this.setOptimisticValue(table, `${from}:${to}`);
    }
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
    // CLIENT-CHANGELOG-001: Deduplicate by (clientId, mutationId)
    // PER-006: O(1) lookup via Map index instead of O(n) .find()
    const dedupeKey = `${entry.clientId}:${entry.mutationId}`;
    const existing = this.changelogIndex.get(dedupeKey);
    if (existing) {
      if (options?.replaceDeferred && existing.deferredUntil !== undefined) {
        const previous = { ...existing };
        this.undoOptimisticWrite?.push(() => Object.assign(existing, previous));
        Object.assign(existing, entry, { timestampMs: existing.timestampMs, timestamp: existing.timestamp });
      }
      return existing;
    }

    const newEntry: DatafnChangelogEntry = {
      ...entry,
      seq: this.changelogSeq++,
    };
    this.changelog.push(newEntry);
    this.undoOptimisticWrite?.push(() => { this.changelog.pop(); });
    this.setOptimisticValue(this.changelogIndex, dedupeKey, newEntry);
    return newEntry;
  }

  async changelogList(
    options: ChangelogListOptions = {},
  ): Promise<DatafnChangelogEntry[]> {
    const limit = options.limit || 100;
    return (options.includeDeferred ? this.changelog : this.changelog.filter((entry) => entry.deferredUntil === undefined))
      .slice(0, limit);
  }

  async changelogLastSeq(): Promise<number | null> {
    return this.changelog.length > 0 ? this.changelog[this.changelog.length - 1].seq : null;
  }

  async changelogUpdate(updates: readonly ChangelogUpdate[]): Promise<void> {
    const bySeq = new Map(updates.map((update) => [update.seq, update]));
    for (const entry of this.changelog) {
      const update = bySeq.get(entry.seq);
      if (!update) continue;
      const { expectedDeferredUntil, ...patch } = update;
      if (expectedDeferredUntil === undefined || entry.deferredUntil === expectedDeferredUntil) Object.assign(entry, patch);
    }
  }

  private setOptimisticValue<T>(map: Map<string, T>, key: string, value?: T) {
    const previous = map.get(key);
    if (this.undoOptimisticWrite) {
      this.undoOptimisticWrite.push(() => previous === undefined ? map.delete(key) : map.set(key, previous));
    }
    if (value === undefined) map.delete(key);
    else map.set(key, value);
  }

  withOptimisticTransaction<T>(work: (storage: DatafnStorageAdapter) => Promise<T>): Promise<T> {
    return this.withLock("optimistic", async () => {
      const scoped: MemoryStorageAdapter = Object.create(this);
      const undo: Array<() => void> = [];
      scoped.undoOptimisticWrite = undo;
      try {
        const result = await work(scoped);
        this.changelogSeq = scoped.changelogSeq;
        return result;
      } catch (error) {
        for (const restore of undo.reverse()) restore();
        throw error;
      }
    });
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

  async changelogAck(options: { throughSeq: number }): Promise<void> {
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
