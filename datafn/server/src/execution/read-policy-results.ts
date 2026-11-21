/**
 * DFN-05: apply the read policy (field-level `permissions.read` and
 * deny-by-default for resources without a policy) to the results of every
 * read path: query, transact query steps, clone, pull, reconcile and search.
 *
 * Schema resources are filtered by their policy. Join data (`join_*` keys,
 * reconcile join counts) is dropped when either endpoint resource is
 * unreadable; per-record join visibility is handled by the sync executors.
 */
import {
  endpointList,
  findRelationMatch,
  getJoinStoreKey,
  relationTargetEndpoint,
} from "@datafn/core";
import type { DatafnSchema } from "../core-types.js";
import {
  createReadPolicyRedactor,
  strictEndpointResource,
  type AuthzOptions,
  type ReadPolicyRedactor,
} from "../validation/authz.js";

type Row = Record<string, unknown>;

export class ReadPolicy {
  private readonly redactor: ReadPolicyRedactor;
  private readonly resourceNames: Set<string>;
  private readonly joinEndpoints = new Map<string, Array<{ from: string; to: string }>>();

  constructor(private readonly schema: DatafnSchema, opts?: AuthzOptions) {
    this.redactor = createReadPolicyRedactor(schema, opts);
    this.resourceNames = new Set(schema.resources.map((resource) => resource.name));
    for (const relation of schema.relations ?? []) {
      if (relation.type !== "many-many") continue;
      const froms = endpointList(relation.from);
      const tos = endpointList(relation.to);
      // Both key forms in use: the mutation path names a join after
      // relation ?? inverse ?? first target; clone and reconcile use
      // relation.relation as is (so "undefined" for an inverse-only relation).
      const names = new Set([relation.relation ?? relation.inverse ?? tos[0], String(relation.relation)]);
      for (const name of names) {
        for (const from of froms) {
          for (const to of tos) {
            const key = getJoinStoreKey(from, name, to);
            const pairs = this.joinEndpoints.get(key) ?? [];
            pairs.push({ from, to });
            this.joinEndpoints.set(key, pairs);
          }
        }
      }
    }
  }

  /** False for join data whose endpoint resources the caller may not read. */
  canReadJoin(key: string): boolean {
    const pairs = this.joinEndpoints.get(key);
    if (!pairs) return true;
    return pairs.every((pair) => this.canRead(pair.from) && this.canRead(pair.to));
  }

  /** A sync key: a schema resource or a join key. */
  canReadKey(key: string): boolean {
    // A resource may share its name with a generated join key: both apply.
    if (this.joinEndpoints.has(key)) return this.canReadJoin(key) && this.canRead(key);
    return this.canRead(key);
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
    // Rows from clone, pull and search are stored rows: field policy only.
    return this.redactor.redactStoredRow(resource, row);
  }

  redactRows(resource: string, rows: Row[]): Row[] {
    return rows.map((row) => this.redact(resource, row));
  }

  /**
   * A query result: `{ data: [...] }` is redacted; aggregate groups are left
   * as is. Rows of a relation query (`{ resource, id, relation }`) are records
   * of the relation's target, and "rel.#" selects hold join rows.
   */
  redactQueryResult<T>(query: unknown, result: T): T {
    if (!query || typeof query !== "object" || !result || typeof result !== "object") return result;
    const q = query as Record<string, unknown>;
    if (typeof q.resource !== "string") return result;
    const data = (result as { data?: unknown }).data;
    if (!Array.isArray(data)) return result;

    // Candidate resources of each row: one for an ordinary query; for a
    // relation query, every target endpoint (ids do not reliably identify the
    // resource, so a polymorphic row must pass every candidate's policy).
    let rowCandidates: string[] = [q.resource as string];
    const relationQuery = typeof q.relation === "string" && typeof q.id === "string";
    if (relationQuery) {
      const match = findRelationMatch(this.schema as any, q.resource, q.relation as string);
      if (!match) return result;
      const targets = endpointList(relationTargetEndpoint(match.relation, match.direction));
      // select exactly ["#"] returns the relation's join rows (endpoint ids
      // and metadata), not target records: kept when every target is readable.
      // Any other select (including "#" followed by "*") returns records.
      if (
        match.relation.type === "many-many" &&
        Array.isArray(q.select) && q.select.length === 1 && q.select[0] === "#"
      ) {
        return targets.every((target) => this.canRead(target))
          ? result
          : ({ ...(result as object), data: [] } as T);
      }
      rowCandidates = targets;
    }
    // Which paths the select traverses ("a", "a.b" for "a.b.*" or
    // "a.b.field"; bare tokens too, as an htree "parent" expands), so stored
    // JSON is told apart from expansions at every level. A final many-many
    // "rel.#" at the top level marks join rows (last token wins); never for
    // relation queries, whose tokens apply to the target rows.
    const projections = new Map<string, "join" | "expand">();
    if (Array.isArray(q.select)) {
      for (const token of q.select) {
        if (typeof token !== "string") continue;
        const segments = token.split(".");
        const directive = segments.findIndex((segment) => segment === "*" || segment === "#" || segment === "*#" || segment === "**");
        const named = directive === -1 ? segments : segments.slice(0, directive);
        for (let i = 1; i <= named.length; i++) projections.set(named.slice(0, i).join("."), "expand");
        if (!relationQuery && named.length === 1 && segments.length === 2 && segments[1] === "#") {
          const match = findRelationMatch(this.schema as any, q.resource, named[0]);
          if (match?.relation.type === "many-many") projections.set(named[0], "join");
        }
      }
    }
    const rows: Row[] = [];
    for (const row of data as Row[]) {
      // A polymorphic row whose id proves its resource uses that resource only.
      const proven = rowCandidates.length > 1 ? strictEndpointResource(this.schema, rowCandidates, row.id) : undefined;
      const candidates = proven ? [proven] : rowCandidates;
      if (!candidates.every((resource) => this.canRead(resource))) continue;
      let projected = row;
      for (const resource of candidates) {
        if (this.resourceNames.has(resource)) {
          projected = this.redactor.redactRecord(resource, projected, projections);
        }
      }
      rows.push(
        projected,
      );
    }
    return { ...(result as object), data: rows } as T;
  }

  /**
   * Clone: drop unreadable tables, with their page markers and cursors, and
   * join tables with an unreadable endpoint; redact the rest.
   */
  redactClone<T extends {
    data?: Record<string, Row[]>;
    joins?: Record<string, Row[]>;
    next?: Record<string, string | null>;
    cursors?: Record<string, string>;
  }>(result: T): T {
    const out: T = { ...result };
    if (result.data) {
      const data: Record<string, Row[]> = Object.create(null);
      for (const [table, rows] of Object.entries(result.data)) {
        if (!this.canRead(table)) continue;
        data[table] = this.redactRows(table, rows);
      }
      out.data = data;
    }
    for (const key of ["joins", "next", "cursors"] as const) {
      const byKey = result[key] as Record<string, unknown> | undefined;
      if (!byKey || typeof byKey !== "object") continue;
      const kept: Record<string, unknown> = Object.create(null);
      for (const [name, value] of Object.entries(byKey)) {
        if (this.canReadKey(name)) kept[name] = value;
      }
      (out as Record<string, unknown>)[key] = kept;
    }
    return out;
  }

  /** Pull, global-cursor or canonical shape. */
  redactPull<T extends Record<string, unknown>>(result: T): T {
    const out: Record<string, unknown> = { ...result };
    if (Array.isArray(result.changes)) {
      out.changes = (result.changes as Array<{ resource: string; record: Row | null }>)
        .filter((change) => this.canReadKey(change.resource))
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
    for (const key of ["joins", "cursors"] as const) {
      const byKey = result[key] as Record<string, unknown> | undefined;
      if (!byKey || typeof byKey !== "object") continue;
      const kept: Record<string, unknown> = Object.create(null);
      for (const [name, value] of Object.entries(byKey)) {
        if (this.canReadKey(name)) kept[name] = value;
      }
      out[key] = kept;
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

  /** Reconcile: drop counts of unreadable resources and their join tables. */
  redactReconcile<T extends { counts?: Record<string, number>; joinCounts?: Record<string, number> }>(result: T): T {
    const out: T = { ...result };
    if (result.counts) {
      const counts: Record<string, number> = Object.create(null);
      for (const [resource, count] of Object.entries(result.counts)) {
        if (this.canRead(resource)) counts[resource] = count;
      }
      out.counts = counts;
    }
    if (result.joinCounts) {
      const joinCounts: Record<string, number> = Object.create(null);
      for (const [key, count] of Object.entries(result.joinCounts)) {
        if (this.canReadKey(key)) joinCounts[key] = count;
      }
      out.joinCounts = joinCounts;
    }
    return out;
  }
}
