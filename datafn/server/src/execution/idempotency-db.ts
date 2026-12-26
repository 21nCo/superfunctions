/**
 * Database-backed idempotency store
 * Provides durable mutation deduplication using adapter storage
 */

import type { Adapter } from "@superfunctions/db";
import type { InternalWhereClause } from "@superfunctions/db/types";
import {
  carryIdempotencyScope,
  idempotencyRecordId,
  markIdempotencyScope,
  isRetryableMutationResult,
  withRevisionTarget,
  markLegacyRefusal,
  LEGACY_RECEIPT_CUTOFF,
  LEGACY_RECEIPT_UNATTRIBUTABLE,
  type IdempotencyScope,
  type LegacyReceiptTransition,
  type IdempotencyStore,
  type MutationResult,
} from "./idempotency.js";
import { toEpochMs } from "@datafn/core";
import { ensureInternalTable } from "./internal-tables.js";
import { isKvValueMerge, mergeKvValue } from "./mutation/kv-merge.js";
import type { DatafnLogger } from "../logger.js";
import { verifyNamespaceReceiptTransaction } from "../namespace-erase-state.js";

/** The idempotency rows of an unfinished namespace erase (see namespace-erase.ts): its plan and its tombstone cursors. */
export const NAMESPACE_ERASE_PLAN_MARKER = "datafn.namespace-erase.plan";
export const NAMESPACE_ERASE_CURSOR_MARKER = "datafn.namespace-erase.cursor";
const NAMESPACE_ERASE_MARKERS = [NAMESPACE_ERASE_PLAN_MARKER, NAMESPACE_ERASE_CURSOR_MARKER];

/**
 * DATA-168: how far apart a 0.2.x receipt and the change-log row of the write
 * it acknowledges can be. 0.2.x stored the receipt right after recording the
 * change (in one transaction, or just after it), so they are seconds apart.
 */
export const LEGACY_EVIDENCE_WINDOW_MS = 120_000;

/** Compare JSON values without recursing through nested objects or arrays. */
function jsonValuesEqual(left: unknown, right: unknown): boolean {
  const pending: Array<[unknown, unknown]> = [[left, right]];
  while (pending.length > 0) {
    const [a, b] = pending.pop()!;
    // JSON does not distinguish -0 from 0 after serialization.
    if (a === b) continue;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      pending.push([(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]]);
    }
  }
  return true;
}

/**
 * Whether a change-log row can be the write of `mutation`: a delete leaves a
 * delete row; insert, merge and replace leave a non-delete row holding every
 * field the mutation sets, with the same value. Other operations are never
 * matched (fail closed).
 */
function changeRowMatchesMutation(
  row: Record<string, unknown>,
  mutation: { resource?: unknown; operation?: unknown; record?: unknown; mutationId: string },
  dateFields: readonly string[] = [],
): boolean {
  const op = mutation.operation;
  if (op === "delete") return row.op === "delete";
  if (op !== "insert" && op !== "merge" && op !== "replace") return false;
  if (row.op === "delete" || typeof row.record !== "string") return false;
  const set = mutation.record;
  if (typeof set !== "object" || set === null || Array.isArray(set)) return false;
  let stored: unknown;
  try {
    stored = JSON.parse(row.record);
  } catch {
    return false;
  }
  if (typeof stored !== "object" || stored === null) return false;
  return Object.entries(set).every(([key, value]) => {
    const was = (stored as Record<string, unknown>)[key];
    if (key === "value" && isKvValueMerge(mutation)) {
      // The legacy log holds the full post-merge value. Applying the patch to
      // it again must leave every assigned top-level key with the same value.
      return jsonValuesEqual(was, mergeKvValue(was, value));
    }
    if (JSON.stringify(was) === JSON.stringify(value)) return true;
    // 0.2.x logged a schema-declared date field as epoch milliseconds, parsed
    // by the write path's own date parser (date-only values included).
    if (!dateFields.includes(key) || value === null || was === null) return false;
    try {
      return toEpochMs(value) === toEpochMs(was);
    } catch {
      return false;
    }
  });
}

/** The fixed namespace 0.2.x stored every receipt under. */
const LEGACY_NAMESPACE = "datafn";

/**
 * Adapter-backed idempotency store for durable deduplication
 */
export class DbIdempotencyStore implements IdempotencyStore {
  /**
   * Shared by every scoped view of the same adapter, so the table is ensured
   * once per server rather than once per request-scoped view.
   */
  private readiness: { ensured: boolean; verifiedTransaction?: boolean };
  private logger?: DatafnLogger;

  constructor(
    private db: Adapter,
    private namespace: string = "datafn",
    logger?: DatafnLogger,
    ensured: boolean | { ensured: boolean } = false,
    private actorId?: string,
    private legacyTransition?: LegacyReceiptTransition,
  ) {
    this.logger = logger;
    this.readiness = typeof ensured === "boolean" ? { ensured } : ensured;
  }

  withDb(db: Adapter): IdempotencyStore {
    // The outer store performs initialization before transactional mutation
    // execution. Preserve that state so rebinding does not issue DDL inside a
    // transaction (which implicitly commits on MySQL).
    return carryIdempotencyScope(
      this,
      // A copy, not the shared state: a transaction-bound view that ensures
      // the table could be rolled back, which must not mark the root ready.
      new DbIdempotencyStore(db, this.namespace, this.logger, this.readiness.ensured, this.actorId, this.legacyTransition),
    );
  }

  /**
   * DFN-01: records are keyed by the request namespace and the actor, so the
   * same (clientId, mutationId) from another tenant or user is a new mutation.
   */
  scoped(scope: IdempotencyScope): IdempotencyStore {
    return markIdempotencyScope(this, scope, () =>
      new DbIdempotencyStore(this.db, scope.namespace, this.logger, this.readiness, scope.actorId, this.legacyTransition),
    );
  }

  private recordId(clientId: string, mutationId: string): string {
    return idempotencyRecordId(this.namespace, this.actorId, clientId, mutationId);
  }

  async ensureReady(): Promise<void> {
    if (!this.readiness.ensured) {
      await ensureInternalTable(this.db, "__datafn_idempotency");
      this.readiness.ensured = true;
    }
  }

  async verifyWriteTransaction(): Promise<void> {
    await verifyNamespaceReceiptTransaction(this.db);
    this.readiness.verifiedTransaction = true;
  }

  async get(
    clientId: string,
    mutationId: string,
    target?: { resource?: unknown; id?: unknown },
  ): Promise<MutationResult | null> {
    // EXE-007: DB errors propagate; only swallow JSON parse errors (SyntaxError)
    await this.ensureReady();

    // Looked up by the versioned primary key, so 0.2.x records never match.
    const record = await this.db.internal.findOne("__datafn_idempotency", [
      { field: "id", op: "eq", value: this.recordId(clientId, mutationId) },
    ]);

    if (!record) {
      if (target && this.legacyTransition) {
        return this.settleLegacyReceipt(clientId, mutationId, target, this.legacyTransition);
      }
      return null;
    }

    // Only catch JSON parse errors; DB errors propagated above
    try {
      return JSON.parse(record.result as string);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        this.logger?.warn("Idempotency store get: unexpected error during parse", {
          error: String(error),
          operation: "idempotency-get",
        });
      }
      return null;
    }
  }

  /**
   * A scoped miss with the transition configured. Looks for the receipt a
   * 0.2.x worker wrote for this clientId and mutationId (fixed namespace
   * "datafn", no tenant or actor). At or after the cutoff, a matching row
   * is enough to refuse the retry. Before the cutoff, the retry qualifies
   * for attribution only when evidence in this namespace ties it to the write:
   *
   * - the receipt acknowledged a success for the record this retry targets
   *   (its `affectedIds` is exactly that record id), and
   * - this namespace's change log holds a row for that resource and record
   *   id, written within `LEGACY_EVIDENCE_WINDOW_MS` of the receipt, and
   * - no other namespace's change log holds a row for that record id in the
   *   window (the evidence would be ambiguous).
   *
   * A legacy receipt carries no actor, so the evidence binds the receipt to a
   * namespace, not to a caller: another actor of the same namespace reusing
   * the same clientId and mutationId for the same record is attributed too.
   *
   * The receipt's own fields never count: 0.2.x wrote them under one shared
   * namespace. An attributed hit is answered from this namespace's own data,
   * never from the stored payload, and stored as a scoped receipt in the same
   * database handle (so inside the caller's transaction). Anything else is a
   * non-retryable CONFLICT and writes nothing. No legacy receipt: null (new).
   */
  private async settleLegacyReceipt(
    clientId: string,
    mutationId: string,
    target: { resource?: unknown; id?: unknown; operation?: unknown; record?: unknown },
    transition: LegacyReceiptTransition,
  ): Promise<MutationResult | null> {
    const legacy = await this.db.internal.findOne("__datafn_idempotency", [
      { field: "id", op: "eq", value: `${LEGACY_NAMESPACE}:${clientId}:${mutationId}` },
    ]);
    // The id joins unbounded strings, so the row's own columns must agree.
    if (
      !legacy ||
      legacy.namespace !== LEGACY_NAMESPACE ||
      legacy.client_id !== clientId ||
      legacy.mutation_id !== mutationId
    ) {
      return null;
    }

    const resource = typeof target.resource === "string" ? target.resource : null;
    const id = typeof target.id === "string" ? target.id : null;
    const refuse = (message: string): MutationResult => markLegacyRefusal({
      ok: false,
      mutationId,
      affectedIds: [],
      errors: [{
        code: "CONFLICT",
        message,
        path: "mutationId",
        retryable: false,
      }],
      deduped: false,
      ...(resource !== null ? { revTarget: { resource, id } } : {}),
    });

    if (transition.now() >= transition.untilMs) {
      return refuse(`Legacy mutation receipt is beyond the attribution cutoff (${LEGACY_RECEIPT_CUTOFF})`);
    }
    const unattributable = () => refuse(
      `Legacy mutation receipt cannot be attributed to this namespace (${LEGACY_RECEIPT_UNATTRIBUTABLE})`,
    );
    let stored: MutationResult | null = null;
    try {
      stored = JSON.parse(legacy.result as string);
    } catch {
      stored = null;
    }
    // A failure (retryable or not) can be the receipt of a committed write.
    if (
      !stored || stored.ok !== true || resource === null || id === null ||
      !Array.isArray(stored.affectedIds) || stored.affectedIds.length !== 1 || stored.affectedIds[0] !== id
    ) {
      return unattributable();
    }
    const receiptAt = Date.parse(String(legacy.created_at));
    if (!Number.isFinite(receiptAt)) return unattributable();

    // One read, compared exactly in code: the database's collation may treat
    // namespaces, resources or ids that differ only by case as equal. Other
    // namespaces are matched on the record id alone, whatever the resource.
    const EVIDENCE_LIMIT = 200;
    const rows = await this.db.internal.findMany("__datafn_changes", [
      { field: "record_id", op: "eq", value: id },
      { field: "created_at", op: "gte", value: new Date(receiptAt - LEGACY_EVIDENCE_WINDOW_MS).toISOString() },
      { field: "created_at", op: "lte", value: new Date(receiptAt + LEGACY_EVIDENCE_WINDOW_MS).toISOString() },
    ], { limit: EVIDENCE_LIMIT });
    // Too many candidates to rule out another namespace: ambiguous.
    if (rows.length >= EVIDENCE_LIMIT) return unattributable();
    const exact = rows.filter((row) => row.record_id === id);
    if (exact.some((row) => row.namespace !== this.namespace)) return unattributable();
    // The row must also be this mutation's own write: its kind and the fields
    // the mutation sets. A coincidental change to the same record id (or a
    // 0.2.x no-op insert, which left no change row) is then never credited.
    const mutation = { ...target, mutationId };
    if (!exact.some((row) =>
      row.namespace === this.namespace && row.resource === resource && changeRowMatchesMutation(row, mutation, transition.dateFields?.(resource)))
    ) return unattributable();

    // The lookups above take time. Evidence that arrives once the cutoff has
    // passed no longer counts.
    if (transition.now() >= transition.untilMs) {
      return refuse(`Legacy mutation receipt is beyond the attribution cutoff (${LEGACY_RECEIPT_CUTOFF})`);
    }
    const attributed = withRevisionTarget(
      { ok: true, mutationId, affectedIds: [id], errors: [], deduped: false },
      target,
    );
    await this.set(clientId, mutationId, attributed);
    // set() logs and swallows a failed write; never acknowledge without the receipt.
    const written = await this.db.internal.findOne("__datafn_idempotency", [
      { field: "id", op: "eq", value: this.recordId(clientId, mutationId) },
    ]);
    if (!written) throw new Error("The legacy receipt could not be stored as a scoped receipt");
    // Answer from the receipt that persisted (a concurrent attribution may have won), so the caller checks its own target against it.
    try {
      return JSON.parse(written.result as string) as MutationResult;
    } catch {
      throw new Error("The scoped receipt stored for a legacy receipt is unreadable");
    }
  }

  /**
   * Delete idempotency records older than retentionDays for this namespace.
   * Returns the number of rows deleted.
   */
  async pruneIdempotency(retentionDays: number): Promise<number> {
    await this.ensureReady();
    const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
    await this.keepNamespaceEraseRows(cutoff, [{ field: "namespace", op: "eq", value: this.namespace }]);
    return await this.db.internal.delete("__datafn_idempotency", [
      { field: "namespace", op: "eq", value: this.namespace },
      { field: "created_at", op: "lt", value: cutoff },
    ]);
  }

  /**
   * Delete idempotency records older than retentionDays in every namespace.
   * Used by the server's retention pruner, since records are kept per tenant.
   */
  async pruneIdempotencyAllNamespaces(retentionDays: number): Promise<number> {
    await this.ensureReady();
    const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
    await this.keepNamespaceEraseRows(cutoff, []);
    return await this.db.internal.delete("__datafn_idempotency", [
      { field: "created_at", op: "lt", value: cutoff },
    ]);
  }

  /**
   * An unfinished namespace erase keeps its plan (the deletes and revocations
   * it still has to record) and tombstone cursors here until it completes:
   * retention dates them anew instead of pruning them. (Client rows keep a
   * NULL mutation_id, which no `ne` matches, so they are selected by marker.)
   */
  private async keepNamespaceEraseRows(cutoff: string, scope: InternalWhereClause[]): Promise<void> {
    await this.db.internal.update("__datafn_idempotency", [
      ...scope,
      { field: "mutation_id", op: "in", value: NAMESPACE_ERASE_MARKERS },
      { field: "created_at", op: "lt", value: cutoff },
    ], { created_at: new Date().toISOString() });
  }

  async set(
    clientId: string,
    mutationId: string,
    result: MutationResult,
  ): Promise<void> {
    try {
      await this.ensureReady();

      const where = [
        { field: "id", op: "eq" as const, value: this.recordId(clientId, mutationId) },
      ];
      const existing = await this.db.internal.findOne(
        "__datafn_idempotency",
        where,
      );
      if (existing) {
        let existingResult: MutationResult | null = null;
        try {
          existingResult = JSON.parse(existing.result as string);
        } catch {
          existingResult = null;
        }
        if (!isRetryableMutationResult(existingResult)) return;
        // Compare-and-set on the exact result just read: a receipt another
        // attempt committed in between (a success that committed with its
        // write) is never replaced by this retryable record.
        await this.db.internal.update("__datafn_idempotency", [
          ...where,
          { field: "result", op: "eq" as const, value: existing.result },
        ], {
          result: JSON.stringify(result),
          created_at: new Date().toISOString(),
        });
        return;
      }

      await this.db.internal.create("__datafn_idempotency", {
        id: this.recordId(clientId, mutationId),
        namespace: this.namespace,
        // The legacy lookup columns stay NULL: 0.2.x workers sharing the
        // database during a rolling upgrade match on them, so they can never
        // read or overwrite scoped records, and the indexed bytes stay small.
        client_id: null,
        mutation_id: null,
        result: JSON.stringify(result),
        created_at: new Date().toISOString(),
      });
    } catch (error: any) {
      // A successful write must not commit without its receipt. A failed one
      // rolls back and keeps its own error: PostgreSQL refuses this write too
      // once the failed statement has aborted the transaction.
      if (this.readiness.verifiedTransaction && result.ok) throw error;
      // Duplicate key errors are expected on replay — stay silent
      const code = error?.code;
      const msg = (error?.message || "").toLowerCase();
      const isDuplicate =
        code === "23505" || code === "UNIQUE_VIOLATION" || code === "ER_DUP_ENTRY" ||
        code === "SQLITE_CONSTRAINT_UNIQUE" ||
        msg.includes("unique") || msg.includes("duplicate") || msg.includes("conflict");
      if (!isDuplicate) {
        this.logger?.warn("Idempotency store set failed (non-duplicate)", {
          error: String(error),
          operation: "idempotency-set",
        });
      }
    }
  }
}
