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
  type IdempotencyScope,
  type IdempotencyStore,
  type MutationResult,
} from "./idempotency.js";
import { ensureInternalTable } from "./internal-tables.js";
import type { DatafnLogger } from "../logger.js";

/** The idempotency rows of an unfinished namespace erase (see namespace-erase.ts): its plan and its tombstone cursors. */
export const NAMESPACE_ERASE_PLAN_MARKER = "datafn.namespace-erase.plan";
export const NAMESPACE_ERASE_CURSOR_MARKER = "datafn.namespace-erase.cursor";
const NAMESPACE_ERASE_MARKERS = [NAMESPACE_ERASE_PLAN_MARKER, NAMESPACE_ERASE_CURSOR_MARKER];

/**
 * Adapter-backed idempotency store for durable deduplication
 */
export class DbIdempotencyStore implements IdempotencyStore {
  /**
   * Shared by every scoped view of the same adapter, so the table is ensured
   * once per server rather than once per request-scoped view.
   */
  private readiness: { ensured: boolean };
  private logger?: DatafnLogger;

  constructor(
    private db: Adapter,
    private namespace: string = "datafn",
    logger?: DatafnLogger,
    ensured: boolean | { ensured: boolean } = false,
    private actorId?: string,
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
      new DbIdempotencyStore(db, this.namespace, this.logger, this.readiness.ensured, this.actorId),
    );
  }

  /**
   * DFN-01: records are keyed by the request namespace and the actor, so the
   * same (clientId, mutationId) from another tenant or user is a new mutation.
   */
  scoped(scope: IdempotencyScope): IdempotencyStore {
    return markIdempotencyScope(this, scope, () =>
      new DbIdempotencyStore(this.db, scope.namespace, this.logger, this.readiness, scope.actorId),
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

  async get(
    clientId: string,
    mutationId: string,
  ): Promise<MutationResult | null> {
    // EXE-007: DB errors propagate; only swallow JSON parse errors (SyntaxError)
    await this.ensureReady();

    // Looked up by the versioned primary key, so 0.2.x records never match.
    const record = await this.db.internal.findOne("__datafn_idempotency", [
      { field: "id", op: "eq", value: this.recordId(clientId, mutationId) },
    ]);

    if (!record) {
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
