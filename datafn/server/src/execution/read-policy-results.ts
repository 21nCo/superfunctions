/**
 * DFN-05: apply the read policy (field-level `permissions.read` and
 * deny-by-default for resources without a policy) to the results of every
 * read path: query, transact query steps, clone, pull, reconcile and search.
 *
 * Only schema resources are filtered. Join keys (`join_*`) and other
 * non-resource keys pass through unchanged; join rows carry only ids, and
 * their visibility is handled by the sync executors.
 */
import type { DatafnSchema } from "../core-types.js";
import {
  createReadPolicyRedactor,
  type AuthzOptions,
  type ReadPolicyRedactor,
} from "../validation/authz.js";

type Row = Record<string, unknown>;

export class ReadPolicy {
  private readonly redactor: ReadPolicyRedactor;
  private readonly resourceNames: Set<string>;

  constructor(schema: DatafnSchema, opts?: AuthzOptions) {
    this.redactor = createReadPolicyRedactor(schema, opts);
    this.resourceNames = new Set(schema.resources.map((resource) => resource.name));
  }

  /** False for a schema resource the caller may not read at all. */
  canRead(resource: string): boolean {
    return !this.resourceNames.has(resource) || this.redactor.isResourceReadable(resource);
  }

  /** True when the caller may read `field` of `resource`. */
  canReadField(resource: string, field: string): boolean {
    if (!this.resourceNames.has(resource)) return true;
    return this.redactor.isFieldReadable(resource, field);
  }

  redact(resource: string, row: Row): Row {
    if (!this.resourceNames.has(resource)) return row;
    return this.redactor.redactRecord(resource, row);
  }

  redactRows(resource: string, rows: Row[]): Row[] {
    return rows.map((row) => this.redact(resource, row));
  }

  /** A query result: `{ data: [...] }` is redacted; aggregate groups are left as is. */
  redactQueryResult<T>(resource: unknown, result: T): T {
    if (typeof resource !== "string" || !result || typeof result !== "object") return result;
    const data = (result as { data?: unknown }).data;
    if (!Array.isArray(data)) return result;
    return { ...(result as object), data: this.redactRows(resource, data as Row[]) } as T;
  }

  /** Clone: drop unreadable tables, redact the rest. */
  redactClone<T extends { data?: Record<string, Row[]> }>(result: T): T {
    if (!result.data) return result;
    const data: Record<string, Row[]> = Object.create(null);
    for (const [table, rows] of Object.entries(result.data)) {
      if (!this.canRead(table)) continue;
      data[table] = this.redactRows(table, rows);
    }
    return { ...result, data };
  }

  /** Pull, global-cursor or canonical shape. */
  redactPull<T extends Record<string, unknown>>(result: T): T {
    const out: Record<string, unknown> = { ...result };
    if (Array.isArray(result.changes)) {
      out.changes = (result.changes as Array<{ resource: string; record: Row | null }>)
        .filter((change) => this.canRead(change.resource))
        .map((change) =>
          change.record ? { ...change, record: this.redact(change.resource, change.record) } : change,
        );
    }
    for (const key of ["records", "merged"] as const) {
      const byResource = result[key] as Record<string, Row[]> | undefined;
      if (!byResource || typeof byResource !== "object") continue;
      const next: Record<string, Row[]> = Object.create(null);
      for (const [resource, rows] of Object.entries(byResource)) {
        if (!this.canRead(resource)) continue;
        next[resource] = Array.isArray(rows) ? this.redactRows(resource, rows) : rows;
      }
      out[key] = next;
    }
    const deleted = result.deleted as Record<string, string[]> | undefined;
    if (deleted && typeof deleted === "object") {
      const next: Record<string, string[]> = Object.create(null);
      for (const [resource, ids] of Object.entries(deleted)) {
        if (this.canRead(resource)) next[resource] = ids;
      }
      out.deleted = next;
    }
    return out as T;
  }

  /** Reconcile: drop counts of unreadable resources. */
  redactReconcile<T extends { counts?: Record<string, number> }>(result: T): T {
    if (!result.counts) return result;
    const counts: Record<string, number> = Object.create(null);
    for (const [resource, count] of Object.entries(result.counts)) {
      if (this.canRead(resource)) counts[resource] = count;
    }
    return { ...result, counts };
  }
}
