/**
 * DATA-98: erases everything DataFn stores for one namespace.
 *
 * Every step deletes by predicate, so the erase is idempotent and a call
 * after a partial failure completes it. Public links and grants go first, so
 * an interrupted erase stops serving links before it reaches the records.
 * A grant's permission-directory entry is removed through a durable outbox
 * task written before its row is deleted and applied after: a drainer that
 * writes the entry back concurrently re-reads the row and finds it gone, and
 * a task an interruption leaves behind is applied by the background drainer.
 *
 * Clients learn of the erase through the change log, as they learn of any
 * delete: every erased record and join edge gets a delete change before its
 * row goes, and each grant, membership or hierarchy edge removed from a
 * surviving namespace gets the delete change an unshare records there. Each
 * actor of a surviving namespace that loses access through the erased
 * principals gets one revocation change, planned before and recorded after
 * those rows go (eraseHeldRows). Retained delete changes
 * carry no payload beyond what pull needs (a join edge's endpoints). The
 * namespace's sequence counter is kept, so those changes, and any written
 * after the namespace id is reused, sort after every cursor a client holds.
 */

import {
  endpointList,
  firstEndpoint,
  getJoinStoreKey,
  getRelationJoinTableName,
  relationFkFieldForManyOne,
  relationFkFieldForOneMany,
  resolveEndpointResource,
  resolveJoinStoreResources,
  type DatafnRelationSchema,
  type DatafnSchema,
} from "@datafn/core";
import type { Adapter, RawSqlExecutor } from "@superfunctions/db";
import type { InternalWhereClause } from "@superfunctions/db/types";

import {
  adapterPrincipalStore,
  canonicalizeActorPrincipal,
  resolveEffectivePrincipals,
} from "./execution/auth/principal-resolver.js";
import { DatafnExecutionError } from "./execution/errors.js";
import { ensureInternalTable, listNamespacedInternalTables } from "./execution/internal-tables.js";
import { getLegacyPermissionsTable } from "./execution/migration/spv2.js";
import {
  drainNamespacePermissionDirectoryOutbox,
  drainPermissionDirectorySync,
  enqueuePermissionDirectorySync,
  ensurePermissionDirectoryOutbox,
} from "./execution/mutation/permission-directory-outbox.js";
import { ERASE_GRANTS_OPERATION, type DatafnErasedPermissionGrant } from "./execution/mutation/share.js";
import { htreeFkField } from "./execution/relations/foreign-key.js";
import { READ_CHUNK } from "./execution/revisions.js";
import {
  beginNamespaceErase,
  endNamespaceErase,
  namespaceEraseGeneration,
  namespaceEraseScrubCursor,
  saveNamespaceEraseScrubCursor,
} from "./namespace-erase-state.js";
import { ACTOR_REVOCATIONS_RESOURCE } from "./execution/sync/pull.js";
import type { DatafnLogger } from "./logger.js";
import type { DatafnMultiRegionRuntimeConfig } from "./plugins/multi-region.js";
import type { SearchProvider } from "./search-provider.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
/** The public-links plugin's table unless configured otherwise. */
const DEFAULT_PUBLIC_LINK_MODEL = "publicLink";
// getLegacyPermissionsTable interpolates any resource name (`client-notes`).
const LEGACY_PERMISSIONS_PREFIX = "__datafn_permissions_";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";
const CHANGES_TABLE = "__datafn_changes";
const OUTBOX_TABLE = "__datafn_permission_directory_outbox";
/** Holds only the namespace's sequence counter, which the erase keeps. */
const SYNC_META_TABLE = "__datafn_meta";
const PAGE_SIZE = 500;
/** The erased namespace's idempotency rows hold its erase plan (see persistPlan). */
const IDEMPOTENCY_TABLE = "__datafn_idempotency";
/**
 * Changes per read when an erase reads change rows: each may hold a record's
 * state, so a page stays under a D1 result limit whatever was written.
 */
const CHANGE_PAGE_SIZE = 20;
/** Changes per read when an erase looks up each record's latest change. */
const LATEST_PAGE_SIZE = 100;
const ERASE_PLAN_MARKER = "datafn.namespace-erase.plan";
/** Keeps a plan row and a revocation change well below a 64 KiB text column. */
const PLAN_GRANTS_PER_PART = 25;

/** The base tables of the current database or schema, by SQL dialect. */
const LIST_TABLES_SQL: Record<RawSqlExecutor["dialect"], string> = {
  postgres: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = current_schema()",
  mysql: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = DATABASE()",
  sqlite: "SELECT name AS table_name FROM sqlite_master WHERE type = 'table'",
};

/** The fields of a grant pull needs to revoke it. */
const GRANT_PULL_FIELDS = ["resourceType", "resourceNs", "resourceId", "principalId", "level"] as const;
/** The fields of a held row its delete change keeps: what pull needs to revoke it. */
const HELD_CHANGE_FIELDS: Record<string, readonly string[]> = {
  [GLOBAL_PERMISSIONS_TABLE]: ["id", "resourceType", "resourceNs", "resourceId", "principalId", "level"],
  [PRINCIPAL_MEMBERSHIPS_TABLE]: ["id", "actorId", "principalId"],
  [PRINCIPAL_HIERARCHY_TABLE]: ["id", "principalId", "parentPrincipalId"],
};

export interface DatafnNamespaceEraseOptions {
  /**
   * Principals the namespace acts as. Grants, memberships and hierarchy
   * edges these principals hold in other namespaces are removed too.
   * Default: the namespace itself, which is the principal DataFn treats as
   * the namespace's owner (for example `user:alice`).
   */
  principalIds?: readonly string[];
  /**
   * Record a delete change for every erased record and join edge, so devices
   * that still sync the namespace (its own, or grantees') drop their copies.
   * Default `true`. With `false`, nothing of the namespace stays in the
   * change log: use it only when no client can sync the namespace again.
   */
  tombstones?: boolean;
}

export interface DatafnNamespaceEraseResult {
  namespace: string;
  /** Rows removed in this call per model or internal table, including zeros. */
  deleted: Record<string, number>;
  /** Sum of `deleted`. Zero on a call that found nothing left to erase. */
  total: number;
  /** Delete changes recorded in the erased namespace in this call (records and join edges). */
  tombstones: number;
  /**
   * Permission-directory tasks left for their drainer (held by another
   * drainer, waiting to retry, or owned by another region). Each removes its
   * directory entry when it runs; a later call settles the namespace's too.
   */
  pendingDirectoryTasks: number;
}

export type DatafnNamespaceEraseErrorCode =
  | "DATAFN_NAMESPACE_ERASE_INVALID"
  | "DATAFN_NAMESPACE_ERASE_UNSUPPORTED"
  /** Another call took this erase over; retrying completes it. */
  | "DATAFN_NAMESPACE_ERASE_SUPERSEDED";

export class DatafnNamespaceEraseError extends Error {
  readonly code: DatafnNamespaceEraseErrorCode;

  constructor(code: DatafnNamespaceEraseErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "DatafnNamespaceEraseError";
    this.code = code;
  }
}

/**
 * A plugin that stores namespace data of its own (public links) erases it
 * here. Wrap each read or delete of a table that may never have been created
 * in `whenTableExists` with that table's model: only that table's absence
 * counts as empty; every other failure must propagate.
 */
export type DatafnNamespaceEraseHook = (input: {
  database: Adapter;
  namespace: string;
  /** Runs a read or delete of `model`; a missing `model` table yields `empty`. */
  whenTableExists: <T>(model: string, work: () => Promise<T>, empty: T) => Promise<T>;
}) => Promise<Record<string, number>>;

/** A delete change for the change log of `namespace`. */
export interface NamespaceEraseChange {
  resource: string;
  id: string;
  record: Record<string, unknown> | null;
}

export interface NamespaceEraseInput {
  namespace: string;
  options?: DatafnNamespaceEraseOptions;
  /** The namespace-scoped adapter (row-level namespace wrapper applied). */
  db: Adapter;
  /** The unwrapped adapter, for grants the namespace holds in other namespaces. */
  crossNamespaceDb: Adapter;
  /** The row-level namespace column of `crossNamespaceDb` rows. */
  namespaceColumn: string;
  /** Schema with built-in and plugin-owned resources. */
  schema: DatafnSchema;
  /** When set, every resource is de-indexed, as the mutation path indexes every resource. */
  searchProvider?: SearchProvider;
  searchRegionId?: string;
  pluginHooks: readonly DatafnNamespaceEraseHook[];
  directories: readonly DatafnMultiRegionRuntimeConfig[];
  /** Records delete changes in `namespace`'s change log with fresh sequence numbers. */
  recordDeletes: (namespace: string, changes: readonly NamespaceEraseChange[]) => Promise<void>;
  logger?: DatafnLogger;
}

/**
 * `values` in lists of at most READ_CHUNK, so an `IN` filter stays under
 * D1's 100 bound parameters with the namespace and other predicates.
 */
function inChunks<T>(values: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += READ_CHUNK) chunks.push(values.slice(start, start + READ_CHUNK));
  return chunks;
}

/** Code-unit order, the same on every host. */
function compareStrings(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

export function assertErasableNamespace(namespace: unknown): asserts namespace is string {
  if (typeof namespace !== "string" || namespace.trim().length === 0) {
    throw new DatafnNamespaceEraseError(
      "DATAFN_NAMESPACE_ERASE_INVALID",
      "namespace must be a non-empty string",
    );
  }
}

function errorChainMatches(error: unknown, codes: ReadonlySet<unknown>, message: RegExp): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { code, errno } = current as { code?: unknown; errno?: unknown };
    if (codes.has(code) || codes.has(errno)) return true;
    if (message.test(current instanceof Error ? current.message : String(current))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True for the error raised for a table that was never created (PostgreSQL,
 * MySQL, SQLite, Prisma), or a model the adapter has no table for (Kysely,
 * Drizzle, Prisma). Such a table holds no rows this adapter can reach.
 */
export function isMissingTableError(error: unknown): boolean {
  return errorChainMatches(
    error,
    new Set<unknown>(["42P01", "P2021", "ER_NO_SUCH_TABLE", 1146]),
    /(?<!of )relation "[^"]+" does not exist|no such table|Table '[^']+' doesn't exist|no table mapping for model|no model mapping for/i,
  );
}

function isMissingColumnError(error: unknown): boolean {
  return errorChainMatches(
    error,
    new Set<unknown>(["42703", "P2022", "ER_BAD_FIELD_ERROR", 1054]),
    /column "[^"]+" (of relation "[^"]+" )?does not exist|no such column|Unknown column/i,
  );
}

/** A read of the one table (or its columns) an erase step works on. */
type TableProbe = { probe: () => Promise<unknown>; columns?: boolean };

/** Probes `model` in `namespace` (all namespaces without one), reading `columns` when given. */
function tableOf(db: Adapter, model: string, namespace?: string, columns?: string[]): TableProbe {
  return {
    probe: () => db.findMany({ model, where: [], limit: 1, ...(namespace === undefined ? {} : { namespace }), ...(columns ? { select: columns } : {}) }),
    columns: columns !== undefined,
  };
}

/**
 * Runs one read or delete of a table that may not exist: `empty` when it
 * fails as a missing table (or, for a probe of columns, a missing column)
 * AND a plain read of that same table fails the same way. A trigger, view or
 * other relation the step touches that is missing fails the step instead.
 */
async function whenTargetExists<T>(target: TableProbe, work: () => Promise<T>, empty: T): Promise<T> {
  const absent = (error: unknown) => isMissingTableError(error) || (target.columns === true && isMissingColumnError(error));
  try {
    return await work();
  } catch (error) {
    if (!absent(error)) throw error;
    try {
      await target.probe();
    } catch (probeError) {
      if (absent(probeError)) return empty;
    }
    throw error;
  }
}

/** `whenTargetExists` for `model` of the namespace-scoped `db`, as plugin hooks receive it. */
export function whenTableExists<T>(db: Adapter, model: string, namespace: string | undefined, work: () => Promise<T>, empty: T): Promise<T> {
  return whenTargetExists(tableOf(db, model, namespace), work, empty);
}

/** One join table per many-many relation endpoint, with the relation that owns it. */
function joinTables(schema: DatafnSchema): Array<{ table: string; relation: DatafnRelationSchema }> {
  const tables = new Map<string, DatafnRelationSchema>();
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    for (const from of endpointList(relation.from)) {
      const table = getRelationJoinTableName(relation, from);
      if (!tables.has(table)) tables.set(table, relation);
    }
  }
  return [...tables].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([table, relation]) => ({ table, relation }));
}

export interface ResourceErasePlan {
  /** Resources in delete order: a row that references another goes first. */
  order: string[];
  /** References to clear in the namespace's rows first, so reference cycles can be deleted. */
  detach: Array<{ resource: string; field: string }>;
  /** Self-references that can be neither cleared nor deleted in bulk: delete leaves first. */
  leavesFirst: Array<{ resource: string; field: string }>;
}

interface ResourceReference {
  field: string;
  /** A database foreign key that rejects deleting a referenced row (restrict, no action). */
  blocking: boolean;
  /** The column accepts null, so the reference can be cleared. */
  clearable: boolean;
}

/**
 * The foreign key drizzle-codegen emits for a relation: only with database
 * integrity and a single target resource; `cascade` removes the referencing
 * rows instead of rejecting the delete. Anything else holds no constraint.
 */
function relationConstraint(
  schema: DatafnSchema,
  relation: DatafnRelationSchema,
  targetSide: "from" | "to",
  targets: readonly string[],
): "blocking" | "cascade" | null {
  if ((relation.integrity ?? schema.relationIntegrity ?? "application") !== "database") return null;
  if (targets.length !== 1) return null;
  const policy = typeof relation.onDelete === "string" ? relation.onDelete : relation.onDelete?.[targetSide];
  return policy === "cascade" ? "cascade" : "blocking";
}

/**
 * Orders resources so every row that may reference another resource's row
 * (a many-one `from`, a one-many or htree `to`) is deleted before the row it
 * references. Foreign keys drizzle-codegen emits (database integrity) are
 * constraints; application-only and cascading references only order. A
 * cycle is broken by dropping its non-blocking references, then by clearing
 * its nullable blocking ones; a cycle of non-null blocking keys cannot hold
 * rows and keeps schema order. A blocking self-reference is cleared, or its
 * rows are deleted leaves first when its column is non-null.
 */
export function planResourceErase(schema: DatafnSchema): ResourceErasePlan {
  const names = schema.resources.map((resource) => resource.name);
  const known = new Set(names);
  const clearable = (resource: string, field: string) => {
    const definition = schema.resources.find((entry) => entry.name === resource)?.fields
      ?.find((entry) => entry.name === field);
    return !(definition?.required === true && definition.nullable !== true);
  };
  const references = new Map<string, Map<string, ResourceReference[]>>(names.map((name) => [name, new Map()]));
  const detach: ResourceErasePlan["detach"] = [];
  const leavesFirst: ResourceErasePlan["leavesFirst"] = [];
  for (const relation of schema.relations ?? []) {
    let children: string[];
    let parents: string[];
    let field: string;
    let targetSide: "from" | "to";
    if (relation.type === "many-one") {
      [children, parents, field, targetSide] = [endpointList(relation.from), endpointList(relation.to), relationFkFieldForManyOne(relation), "to"];
    } else if (relation.type === "one-many") {
      [children, parents, field, targetSide] = [endpointList(relation.to), endpointList(relation.from), relationFkFieldForOneMany(relation), "from"];
    } else if (relation.type === "htree") {
      [children, parents, field, targetSide] = [endpointList(relation.to), endpointList(relation.from), htreeFkField(relation), "from"];
    } else {
      continue;
    }
    const constraint = relationConstraint(schema, relation, targetSide, parents);
    for (const child of children) {
      for (const parent of parents) {
        if (!known.has(child) || !known.has(parent)) continue;
        if (child === parent) {
          if (constraint !== "blocking") continue;
          const target = clearable(child, field) ? detach : leavesFirst;
          if (!target.some((entry) => entry.resource === child && entry.field === field)) target.push({ resource: child, field });
          continue;
        }
        const list = references.get(child)!.get(parent) ?? [];
        list.push({ field, blocking: constraint === "blocking", clearable: clearable(child, field) });
        references.get(child)!.set(parent, list);
      }
    }
  }

  const order: string[] = [];
  const remaining = new Set(names);
  const referenced = (name: string) =>
    [...remaining].some((other) => references.get(other)!.has(name));
  const reaches = (from: string, target: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const parent of references.get(current)!.keys()) if (remaining.has(parent)) stack.push(parent);
    }
    return false;
  };
  /** Drops the references `drop` selects from every edge that closes a cycle. */
  const breakCycles = (drop: (reference: ResourceReference) => boolean, onDrop: (child: string, reference: ResourceReference) => void) => {
    let broken = false;
    for (const child of remaining) {
      for (const [parent, list] of [...references.get(child)!]) {
        if (!remaining.has(parent) || !reaches(parent, child)) continue;
        const kept = list.filter((reference) => !drop(reference));
        if (kept.length === list.length) continue;
        for (const reference of list) if (drop(reference)) onDrop(child, reference);
        if (kept.length === 0) references.get(child)!.delete(parent);
        else references.get(child)!.set(parent, kept);
        broken = true;
      }
    }
    return broken;
  };
  while (remaining.size > 0) {
    let next = [...remaining].find((name) => !referenced(name));
    if (next === undefined) {
      if (breakCycles((reference) => !reference.blocking, () => {})) continue;
      if (breakCycles((reference) => reference.clearable, (child, reference) => {
        if (!detach.some((entry) => entry.resource === child && entry.field === reference.field)) {
          detach.push({ resource: child, field: reference.field });
        }
      })) continue;
      next = [...remaining][0];
    }
    order.push(next);
    remaining.delete(next);
  }
  return { order, detach, leavesFirst };
}

/**
 * Actor IDs whose canonical principal (canonicalizeActorPrincipal) is one of
 * `principals`: actor `alice` and actor `user:alice` for `user:alice`; for
 * `user:idp:alice` only that actor, never the distinct actor `idp:alice`; for
 * a bare `alice` none (actor `alice` is the principal `user:alice`).
 */
export function actorIdsFor(principals: readonly string[]): string[] {
  const wanted = new Set(principals);
  const candidates = principals.flatMap((principal) =>
    principal.startsWith("user:") ? [principal, principal.slice("user:".length)] : [principal]);
  return [...new Set(candidates)].filter((actor) =>
    actor.length > 0 && wanted.has(canonicalizeActorPrincipal(actor)));
}

function grantIdentity(row: Record<string, unknown>): DatafnErasedPermissionGrant | null {
  if (typeof row.id !== "string") return null;
  return {
    id: row.id,
    resourceType: String(row.resourceType ?? ""),
    resourceNs: String(row.resourceNs ?? ""),
    resourceId: typeof row.resourceId === "string" ? row.resourceId : null,
    principalId: String(row.principalId ?? ""),
  };
}

/** Quotes any table or column name, doubling the dialect's quote character. */
function quoteIdentifier(raw: RawSqlExecutor, identifier: string): string {
  const quote = raw.dialect === "mysql" ? "`" : '"';
  return `${quote}${identifier.split(quote).join(quote + quote)}${quote}`;
}

/** Deletes the rows of `table` whose `column` is one of `values`, through raw SQL. */
async function rawDelete(
  raw: RawSqlExecutor,
  table: string,
  column: string,
  values: readonly string[],
): Promise<number> {
  if (values.length === 0) return 0;
  return whenTargetExists({ probe: () => raw.query(`SELECT 1 FROM ${quoteIdentifier(raw, table)} LIMIT 1`) }, async () => {
    let removed = 0;
    for (const chunk of inChunks(values)) {
      const where = `${quoteIdentifier(raw, column)} IN (${chunk.map(() => "?").join(", ")})`;
      const [row] = await raw.query(`SELECT count(*) AS n FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, chunk);
      await raw.execute(`DELETE FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, chunk);
      removed += Number(row?.n ?? 0);
    }
    return removed;
  }, 0);
}

/** An installed legacy grant table, with its physical holder and namespace columns. */
interface InstalledLegacyTable {
  table: string;
  userColumn: string;
  namespaceColumn: string;
}

/** The columns of `table`, as the database lists them. */
async function tableColumns(raw: RawSqlExecutor, table: string): Promise<Set<string>> {
  const rows = raw.dialect === "sqlite"
    ? await raw.query(`PRAGMA table_info(${quoteIdentifier(raw, table)})`)
    : await raw.query(raw.dialect === "postgres"
      ? "SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?"
      : "SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [table]);
  return new Set(rows.map((row) => String(row.name ?? row.column_name ?? row.COLUMN_NAME ?? "")));
}

/** The first of `candidates` that `columns` holds, logical (camelCase) or physical (snake_case). */
function physicalColumnOf(columns: ReadonlySet<string>, logical: string): string | undefined {
  const physical = logical.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return [logical, physical].find((column) => columns.has(column));
}

/**
 * Legacy per-resource grant tables: those of every schema resource, shareable
 * or not, through the adapter, and every installed `__datafn_permissions_*`
 * table the database lists (a resource may have left the schema) through raw
 * SQL with the columns the table has (`userId` or `user_id`). The canonical
 * `__datafn_permissions_global`, schema resources and join tables whose names
 * share the prefix are never legacy grant tables.
 */
async function legacyPermissionTables(
  input: NamespaceEraseInput,
): Promise<{ adapter: string[]; raw: InstalledLegacyTable[] }> {
  const schemaTables = new Set([
    ...input.schema.resources.map((resource) => resource.name),
    ...joinTables(input.schema).map(({ table }) => table),
    ...(input.schema.relations ?? []).filter((relation) => relation.type === "many-many")
      .map((relation) => getRelationJoinTableName(relation)),
  ]);
  const isLegacy = (table: string) => table.startsWith(LEGACY_PERMISSIONS_PREFIX) &&
    table !== GLOBAL_PERMISSIONS_TABLE && !schemaTables.has(table);
  const fromSchema = [...new Set(input.schema.resources.map((resource) => getLegacyPermissionsTable(resource.name)))]
    .filter(isLegacy);
  const raw = input.crossNamespaceDb.rawSql;
  if (!raw) return { adapter: fromSchema, raw: [] };
  const installedNames = (await raw.query(LIST_TABLES_SQL[raw.dialect]))
    .map((row) => String(row.table_name ?? row.TABLE_NAME ?? ""))
    .filter(isLegacy)
    .sort(compareStrings);
  const installed: InstalledLegacyTable[] = [];
  for (const table of installedNames) {
    const columns = await tableColumns(raw, table);
    const userColumn = physicalColumnOf(columns, "userId");
    const namespaceColumn = physicalColumnOf(columns, input.namespaceColumn);
    if (!userColumn || !namespaceColumn) {
      throw new DatafnNamespaceEraseError(
        "DATAFN_NAMESPACE_ERASE_UNSUPPORTED",
        `legacy grant table "${table}" has no ${userColumn ? "namespace" : "userId or user_id"} column`,
      );
    }
    installed.push({ table, userColumn, namespaceColumn });
  }
  return {
    adapter: fromSchema.filter((table) => !installedNames.includes(table)),
    raw: installed,
  };
}

export async function eraseDatafnNamespace(
  input: NamespaceEraseInput,
): Promise<DatafnNamespaceEraseResult> {
  assertErasableNamespace(input.namespace);
  const { namespace, db, crossNamespaceDb, schema } = input;
  const principals = [
    ...new Set(
      (input.options?.principalIds ?? [namespace])
        .filter((principal): principal is string =>
          typeof principal === "string" && principal.trim().length > 0),
    ),
  ];
  const actors = actorIdsFor(principals);
  const writeTombstones = input.options?.tombstones !== false;
  // Resource names are arbitrary strings (`__proto__`, `constructor`).
  const counts = new Map<string, number>();
  const add = (key: string, count: number) => {
    counts.set(key, (counts.get(key) ?? 0) + count);
  };
  let tombstones = 0;
  const unsettled = { tasks: 0 };

  // 1. Plugin-owned storage: public links stop resolving here.
  const erasedByHooks = new Set<string>();
  for (const hook of input.pluginHooks) {
    const removed = await hook({
      database: db,
      namespace,
      whenTableExists: (model, work, empty) => whenTableExists(db, model, namespace, work, empty),
    });
    for (const [key, count] of Object.entries(removed)) {
      erasedByHooks.add(key);
      add(key, count);
    }
  }
  // A server without the public-links plugin still erases the default
  // public-link table another server's plugin writes: resolving a token reads
  // its row, so a stale directory entry alone serves nothing.
  if (!erasedByHooks.has(DEFAULT_PUBLIC_LINK_MODEL) && !schema.resources.some((resource) => resource.name === DEFAULT_PUBLIC_LINK_MODEL)) {
    add(DEFAULT_PUBLIC_LINK_MODEL, await whenTableExists(db, DEFAULT_PUBLIC_LINK_MODEL, namespace,
      () => db.deleteMany({ model: DEFAULT_PUBLIC_LINK_MODEL, where: [], namespace }), 0));
  }

  // 2. Grants the namespace issued, and its sharing edges. The namespace's own
  // records are tombstoned below, which revokes them for every grantee.
  const issued = input.directories.length === 0
    ? []
    : await whenTableExists(
      db,
      GLOBAL_PERMISSIONS_TABLE,
      namespace,
      () => db.findMany<Record<string, unknown>>({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }),
      [],
    );
  add(GLOBAL_PERMISSIONS_TABLE, await withDirectoryCleanup(input, namespace, issued, unsettled, () =>
    whenTableExists(db, GLOBAL_PERMISSIONS_TABLE, namespace,
      () => db.deleteMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }), 0)));
  const legacy = await legacyPermissionTables(input);
  const raw = crossNamespaceDb.rawSql;
  for (const table of [...legacy.adapter, PRINCIPAL_MEMBERSHIPS_TABLE, PRINCIPAL_HIERARCHY_TABLE]) {
    add(table, await whenTableExists(db, table, namespace, () => db.deleteMany({ model: table, where: [], namespace }), 0));
  }
  for (const { table, namespaceColumn } of legacy.raw) {
    add(table, await rawDelete(raw!, table, namespaceColumn, [namespace]));
  }

  // 3. Settle the namespace's other permission-directory work. Tasks another
  // drainer holds stay, so a drainer whose directory write lands after this
  // erase keeps its retry. Without a directory nothing can apply them.
  for (const directory of input.directories) {
    await drainNamespacePermissionDirectoryOutbox(db, namespace, directory, input.logger);
  }
  await ensureInternalTable(db, OUTBOX_TABLE);
  if (input.directories.length === 0) {
    add(OUTBOX_TABLE, await db.internal.delete(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }]));
  }

  // 4. Grants, memberships and edges the namespace's principals hold in
  // other namespaces, and a revocation for each actor that loses access
  // through them (see eraseHeldRows).
  if (principals.length > 0) {
    await eraseHeldRows(input, principals, actors, unsettled, add);
    // A colon-free principal (`acme`) has no actor: `in ()` is not SQL.
    for (const table of legacy.adapter) {
      for (const chunk of inChunks(actors)) {
        add(table, await whenTableExists(crossNamespaceDb, table, undefined, () => crossNamespaceDb.deleteMany({
          model: table,
          where: [{ field: "userId", operator: "in", value: chunk }],
        }), 0));
      }
    }
    for (const { table, userColumn } of legacy.raw) {
      add(table, await rawDelete(raw!, table, userColumn, actors));
    }
  }
  const pendingDirectoryTasks = unsettled.tasks + (input.directories.length === 0
    ? 0
    : (await db.internal.findMany(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }])).length);

  // 5. Join rows, then resource rows with every row that references another
  // deleted before it, so database-enforced relations hold at each step.
  // Clones of the namespace are refused from before the first tombstone until
  // the erase has finished (see namespace-erase-state.ts).
  const erase = await beginNamespaceErase(db, namespace);
  const { startSeq } = erase;
  // Rows are tombstoned and deleted only while this call still owns the
  // erase: once a call that took it over has finished, a clone may hold a
  // row this one would delete past its tombstone, or a row written since
  // that it would tombstone (see namespace-erase-state.ts).
  const assertEraseOwner = async () => {
    if (await namespaceEraseGeneration(db, namespace) !== erase.generation) {
      throw new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_SUPERSEDED", "another call took this erase over; retry to complete it");
    }
  };
  for (const { table, relation } of joinTables(schema)) {
    const erased = await eraseJoinTable(input, table, relation, writeTombstones, startSeq, assertEraseOwner);
    add(table, erased.deleted);
    tombstones += erased.tombstones;
  }
  // Every row is tombstoned and de-indexed before any is deleted, so a
  // cascading foreign key cannot remove a row this call has not reported.
  const plan = planResourceErase(schema);
  for (const resource of plan.order) {
    tombstones += await tombstoneResource(input, resource, writeTombstones, startSeq, assertEraseOwner);
  }
  await assertEraseOwner();
  for (const { resource, field } of plan.detach) {
    await whenTargetExists(
      tableOf(db, resource, namespace, [field]),
      () => db.updateMany({ model: resource, where: [], data: { [field]: null }, namespace }),
      0,
    );
  }
  for (const resource of plan.order) {
    const selfReferences = plan.leavesFirst.filter((entry) => entry.resource === resource).map((entry) => entry.field);
    add(resource, await deleteResourceRows(input, resource, selfReferences));
  }

  // 6. Change log (payload rows go; delete changes stay, payload-free, as the
  // clients' tombstones unless tombstones are off), revisions, idempotency and
  // seed rows. The sequence counter (__datafn_meta, or the atomic store's key)
  // stays: a reused namespace id continues above every cursor ever issued.
  const internalTables = listNamespacedInternalTables()
    .filter((table) => table !== SYNC_META_TABLE && table !== OUTBOX_TABLE);
  for (const table of internalTables) {
    await ensureInternalTable(db, table);
    add(table, await db.internal.delete(table, [
      { field: "namespace", op: "eq", value: namespace },
      ...(table === CHANGES_TABLE && writeTombstones ? [{ field: "op", op: "ne" as const, value: "delete" }] : []),
    ]));
    if (table === CHANGES_TABLE && writeTombstones) await scrubDeleteChanges(input);
  }
  if (!(await endNamespaceErase(db, namespace, erase))) {
    throw new DatafnNamespaceEraseError("DATAFN_NAMESPACE_ERASE_SUPERSEDED", "another call took this erase over; retry to complete it");
  }

  const deleted: Record<string, number> = Object.create(null);
  let total = 0;
  for (const [key, count] of counts) {
    deleted[key] = count;
    total += count;
  }
  return { namespace, deleted, total, tombstones, pendingDirectoryTasks };
}

/**
 * Runs `deleteRows` between writing and applying a durable outbox task per
 * directory that removes the entries of `grants` (rows of `grantNamespace`)
 * once their rows are gone. The task is leased while this call runs; if the
 * process dies, the lease expires and the background drainer applies it.
 */
async function withDirectoryCleanup<T>(
  input: NamespaceEraseInput,
  grantNamespace: string,
  grants: readonly Record<string, unknown>[],
  unsettled: { tasks: number },
  deleteRows: () => Promise<T>,
): Promise<T> {
  const identities = grants.map(grantIdentity).filter((grant) => grant !== null);
  const tasks: Array<{ id: string; directory: DatafnMultiRegionRuntimeConfig }> = [];
  try {
    if (identities.length > 0 && input.directories.length > 0) {
      await ensurePermissionDirectoryOutbox(input.db);
      for (const directory of input.directories) {
        for (let start = 0; start < identities.length; start += PAGE_SIZE) {
          const id = await enqueuePermissionDirectorySync(input.db, {
            operation: ERASE_GRANTS_OPERATION,
            resource: GLOBAL_PERMISSIONS_TABLE,
            erasedGrants: identities.slice(start, start + PAGE_SIZE),
          }, grantNamespace, directory.regionId, { pending: true });
          tasks.push({ id, directory });
        }
      }
    }
    return await deleteRows();
  } finally {
    for (const task of tasks) {
      const settled = await drainPermissionDirectorySync(input.db, task.id, task.directory, input.logger);
      // A task of the erased namespace is counted with its outbox below.
      if (!settled && grantNamespace !== input.namespace) unsettled.tasks += 1;
    }
  }
}

/** What a namespace erase takes from one actor of a surviving namespace. */
interface PlannedRevocation {
  namespace: string;
  actorId: string;
  /** Active grants of `namespace` whose principal the actor held before and not after. */
  lostGrants: Record<string, unknown>[];
}

/**
 * Per surviving namespace, the actors whose effective principals (the
 * resolver sync pull and access checks use) include an erased principal,
 * and the active grants each loses: those of principals it holds now and
 * would not hold without the erased principals' memberships and edges. The
 * erased actors also lose their own principal's grants. Read-only.
 */
async function planRevocations(
  input: NamespaceEraseInput,
  principals: readonly string[],
  actors: readonly string[],
  namespaces: readonly string[],
): Promise<PlannedRevocation[]> {
  const { db } = input;
  const erased = new Set(principals);
  const erasedActors = new Set(actors);
  const read = <T>(model: string, namespace: string, work: () => Promise<T>, empty: T) =>
    whenTableExists(db, model, namespace, work, empty);
  const live = adapterPrincipalStore(db, { read });
  const remaining = adapterPrincipalStore(db, {
    read,
    keepMembership: (actorId, principalId) => !erasedActors.has(actorId) && !erased.has(principalId),
    keepEdge: (edge) => !erased.has(edge.principalId) && !erased.has(edge.parentPrincipalId),
  });
  const planned: PlannedRevocation[] = [];
  for (const namespace of namespaces) {
    // Principals at or below an erased one (any edge: the resolver decides
    // which count), and the actors that are members of one.
    const below = new Set(principals);
    for (let frontier = [...principals]; frontier.length > 0;) {
      const edges: Record<string, unknown>[] = [];
      for (const chunk of inChunks(frontier)) {
        for (const edge of await read(PRINCIPAL_HIERARCHY_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
          model: PRINCIPAL_HIERARCHY_TABLE,
          where: [{ field: "parentPrincipalId", operator: "in", value: chunk }],
          namespace,
        }), [])) edges.push(edge);
      }
      frontier = [...new Set(edges.map((edge) => edge.principalId)
        .filter((child): child is string => typeof child === "string" && !below.has(child)))];
      for (const child of frontier) below.add(child);
    }
    const members: Record<string, unknown>[] = [];
    for (const chunk of inChunks([...below])) {
      for (const member of await read(PRINCIPAL_MEMBERSHIPS_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
        model: PRINCIPAL_MEMBERSHIPS_TABLE,
        where: [{ field: "principalId", operator: "in", value: chunk }],
        namespace,
      }), [])) members.push(member);
    }
    const candidates = new Set([...actors, ...members.map((row) => row.actorId)
      .filter((actorId): actorId is string => typeof actorId === "string")]);
    const grantsOf = new Map<string, Promise<Record<string, unknown>[]>>();
    for (const actorId of [...candidates].sort(compareStrings)) {
      let before: string[];
      let after: Set<string>;
      try {
        before = (await resolveEffectivePrincipals({ namespace, actorId, store: live })).effectivePrincipals;
        after = new Set((await resolveEffectivePrincipals({ namespace, actorId, store: remaining })).effectivePrincipals);
      } catch (error) {
        // A hierarchy cycle or overflow: this actor's pulls and access checks
        // fail the same way, so it reads nothing there to revoke.
        if (error instanceof DatafnExecutionError && error.code === "DFQL_INVALID") continue;
        throw error;
      }
      const lost = before.filter((principal) => !after.has(principal) || erased.has(principal));
      const lostGrants: Record<string, unknown>[] = [];
      for (const principal of lost) {
        if (!grantsOf.has(principal)) {
          grantsOf.set(principal, read(GLOBAL_PERMISSIONS_TABLE, namespace, () => db.findMany<Record<string, unknown>>({
            model: GLOBAL_PERMISSIONS_TABLE,
            where: [{ field: "principalId", operator: "eq", value: principal }],
            namespace,
          }), []).then((rows) => rows
            .filter((row) => row.revokedAt === undefined || row.revokedAt === null)
            .map((row) => Object.fromEntries(GRANT_PULL_FIELDS
              .filter((key) => row[key] !== undefined)
              .map((key) => [key, row[key]])))));
        }
        lostGrants.push(...await grantsOf.get(principal)!);
      }
      if (lostGrants.length > 0) planned.push({ namespace, actorId, lostGrants });
    }
  }
  return planned;
}

/** The erase plan rows of `namespace`: what the held rows' removal takes from whom. */
function planWhere(namespace: string): InternalWhereClause[] {
  return [
    { field: "namespace", op: "eq", value: namespace },
    { field: "mutation_id", op: "eq", value: ERASE_PLAN_MARKER },
  ];
}

/**
 * Appends `planned` to the erase plan kept in the erased namespace's
 * idempotency rows (the replay record of its erase), one row per part of at
 * most PLAN_GRANTS_PER_PART grants: each row stands alone, and a call
 * interrupted while writing them deleted nothing yet. `client_id` stays
 * NULL, so no client's idempotency lookup matches them.
 */
async function persistPlan(input: NamespaceEraseInput, planned: readonly PlannedRevocation[]): Promise<void> {
  await ensureInternalTable(input.db, IDEMPOTENCY_TABLE);
  const call = globalThis.crypto.randomUUID();
  let index = 0;
  for (const entry of planned) {
    for (let start = 0; start < entry.lostGrants.length; start += PLAN_GRANTS_PER_PART) {
      await input.db.internal.create(IDEMPOTENCY_TABLE, {
        id: `${ERASE_PLAN_MARKER}:${input.namespace}:${call}:${index++}`,
        namespace: input.namespace,
        client_id: null,
        mutation_id: ERASE_PLAN_MARKER,
        result: JSON.stringify({ ...entry, lostGrants: entry.lostGrants.slice(start, start + PLAN_GRANTS_PER_PART) }),
        created_at: new Date().toISOString(),
      });
    }
  }
}

/**
 * Removes the grants, memberships and hierarchy edges `principals` (and
 * their `actors`) hold in other namespaces, and tells each actor what it lost.
 *
 * 1. Plan, before any of those rows is touched (`planRevocations`), and
 *    persist the plan in the erased namespace. A retry adds its own plan of
 *    what is left (rows written since included) and reuses the earlier one,
 *    so what an interrupted call deleted is never recomputed from partial
 *    state.
 * 2. Delete the rows. An active row of a surviving namespace then gets the
 *    delete change an unshare or membership removal records there; a grant's
 *    directory entry goes through a durable outbox task (withDirectoryCleanup).
 * 3. Once the rows are gone, record one revocation change per planned actor
 *    (`__datafn_actor_revocations`, which only that actor's pull acts on):
 *    the access is already lost when a pull reads it, on any page.
 * 4. Delete the plan.
 */
async function eraseHeldRows(
  input: NamespaceEraseInput,
  principals: readonly string[],
  actors: readonly string[],
  unsettled: { tasks: number },
  add: (table: string, count: number) => void,
): Promise<void> {
  const { crossNamespaceDb, namespaceColumn } = input;
  const specs: Array<[string, string, readonly string[]]> = [
    [PRINCIPAL_MEMBERSHIPS_TABLE, "actorId", actors],
    [PRINCIPAL_MEMBERSHIPS_TABLE, "principalId", principals],
    [PRINCIPAL_HIERARCHY_TABLE, "parentPrincipalId", principals],
    [PRINCIPAL_HIERARCHY_TABLE, "principalId", principals],
    [GLOBAL_PERMISSIONS_TABLE, "principalId", principals],
  ];
  const held = new Map<string, { table: string; row: Record<string, unknown>; namespace: string }>();
  for (const [table, field, values] of specs) {
    const rows: Record<string, unknown>[] = [];
    for (const chunk of inChunks(values)) {
      for (const row of await whenTableExists(crossNamespaceDb, table, undefined, () => crossNamespaceDb.findMany<Record<string, unknown>>({
        model: table,
        where: [{ field, operator: "in", value: chunk }],
      }), [])) rows.push(row);
    }
    for (const row of rows) {
      const rowNamespace = row[namespaceColumn];
      if (typeof row.id !== "string" || typeof rowNamespace !== "string") continue;
      held.set(JSON.stringify([table, rowNamespace, row.id]), { table, row, namespace: rowNamespace });
    }
  }
  const surviving = [...new Set([...held.values()].map((entry) => entry.namespace))]
    .filter((heldNamespace) => heldNamespace !== input.namespace)
    .sort(compareStrings);
  await persistPlan(input, await planRevocations(input, principals, actors, surviving));

  for (const { table, row, namespace: rowNamespace } of held.values()) {
    const removed = await withDirectoryCleanup(
      input,
      rowNamespace,
      table === GLOBAL_PERMISSIONS_TABLE ? [row] : [],
      unsettled,
      () => input.db.deleteMany({
        model: table,
        where: [{ field: "id", operator: "eq", value: row.id }],
        namespace: rowNamespace,
      }),
    );
    add(table, removed);
    // A row revoked earlier took its access away then: its change would
    // revoke, from a member, what the member could not read.
    const active = row.revokedAt === undefined || row.revokedAt === null;
    if (removed > 0 && active && rowNamespace !== input.namespace) {
      await input.recordDeletes(rowNamespace, [{
        resource: table,
        id: String(row.id),
        record: Object.fromEntries((HELD_CHANGE_FIELDS[table] ?? ["id"])
          .filter((key) => row[key] !== undefined)
          .map((key) => [key, row[key]])),
      }]);
    }
  }

  // Every part this call and earlier ones planned; one a retry repeats only
  // revokes again what is already revoked.
  for (const row of await input.db.internal.findMany(IDEMPOTENCY_TABLE, planWhere(input.namespace))) {
    const { namespace: heldNamespace, actorId, lostGrants } = JSON.parse(String(row.result)) as PlannedRevocation;
    await input.recordDeletes(heldNamespace, [{
      resource: ACTOR_REVOCATIONS_RESOURCE,
      id: `${input.namespace}:${actorId}`,
      record: { actorId, lostGrants },
    }]);
  }
  await input.db.internal.delete(IDEMPOTENCY_TABLE, planWhere(input.namespace));
}

/**
 * Records a join delete change (the endpoints pull removes) for every join
 * row of the namespace in `table`, then deletes the rows.
 */
async function eraseJoinTable(
  input: NamespaceEraseInput,
  table: string,
  relation: DatafnRelationSchema,
  writeTombstones: boolean,
  startSeq: number,
  assertEraseOwner: () => Promise<void>,
): Promise<{ deleted: number; tombstones: number }> {
  const { db, namespace, schema } = input;
  let tombstones = 0;
  if (writeTombstones) {
    const fromColumn = relation.joinColumns?.from || "from";
    const toColumn = relation.joinColumns?.to || "to";
    const relationName = relation.relation ?? relation.inverse ?? firstEndpoint(relation.to);
    // The writer's store key (relations.ts): a declared endpoint, or for a
    // polymorphic one the discriminator column it stores, when declared.
    const endpointResource = (endpoint: string | readonly string[], stored: unknown, id: string) => {
      const declared = endpointList(endpoint);
      if (declared.length === 1) return declared[0];
      return typeof stored === "string" && declared.includes(stored)
        ? stored
        : resolveEndpointResource(endpoint, id, schema);
    };
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const rows = await whenTableExists(db, table, namespace, () => db.findMany<Record<string, unknown>>({
        model: table,
        where: [],
        namespace,
        orderBy: [{ field: fromColumn, direction: "asc" }, { field: toColumn, direction: "asc" }],
        limit: PAGE_SIZE,
        offset,
      }), null);
      if (rows === null) return { deleted: 0, tombstones: 0 };
      const changes: NamespaceEraseChange[] = [];
      for (const row of rows) {
        const from = typeof row[fromColumn] === "string" ? row[fromColumn] as string : "";
        const to = typeof row[toColumn] === "string" ? row[toColumn] as string : "";
        if (!from || !to) continue;
        const fromResource = endpointResource(relation.from, row.fromResource, from);
        const toResource = endpointResource(relation.to, row.toResource, to);
        if (!fromResource || !toResource) continue;
        changes.push({
          resource: getJoinStoreKey(fromResource, relationName, toResource),
          id: `${from}:${to}`,
          record: { from, to },
        });
      }
      // As for resource rows (see tombstoneResource), a retry skips the join
      // rows an earlier call of this erase tombstoned.
      const pending: NamespaceEraseChange[] = [];
      // Different endpoint pairs can share an id (`a:1` + `b:2:b:3`), so a
      // delete counts only for the pair it names.
      for (const resource of new Set(changes.map((change) => change.resource))) {
        const ofResource = changes.filter((change) => change.resource === resource);
        const edgeKey = (id: string, edge: string | null) => `${id}\u0000${edge}`;
        const done = await deletedSince(
          input,
          resource,
          ofResource.map((change) => ({ id: change.id, key: edgeKey(change.id, JSON.stringify(change.record)) })),
          startSeq,
          (change) => edgeKey(String(change.record_id), joinEdge(change.record)),
        );
        for (const change of ofResource) {
          if (!done.has(edgeKey(change.id, JSON.stringify(change.record)))) pending.push(change);
        }
      }
      if (pending.length > 0) {
        await assertEraseOwner();
        await input.recordDeletes(namespace, pending);
        tombstones += pending.length;
      }
      if (rows.length < PAGE_SIZE) break;
    }
  }
  await assertEraseOwner();
  const deleted = await whenTableExists(db, table, namespace, () => db.deleteMany({ model: table, where: [], namespace }), 0);
  return { deleted, tombstones };
}

/**
 * Strips the payload of the namespace's retained delete changes (an
 * unshare's grant row, a record's last state): a join delete keeps only the
 * endpoints pull removes, every other delete keeps none.
 *
 * Join deletes (and, with more join keys than one statement's binds allow,
 * every delete) are read a page at a time in sequence order from a cursor
 * saved after each page, so a retry under a fixed query budget continues
 * where the last call stopped and no read exceeds a result limit.
 */
async function scrubDeleteChanges(input: NamespaceEraseInput): Promise<void> {
  const { db, namespace } = input;
  const joinKeys = [...resolveJoinStoreResources(input.schema.relations ?? []).keys()]
    .filter((key) => !input.schema.resources.some((resource) => resource.name === key));
  const fitsOneStatement = joinKeys.length <= READ_CHUNK;
  if (fitsOneStatement) {
    await db.internal.update(CHANGES_TABLE, [
      { field: "namespace", op: "eq", value: namespace },
      { field: "op", op: "eq", value: "delete" },
      ...(joinKeys.length > 0 ? [{ field: "resource", op: "not_in" as const, value: joinKeys }] : []),
    ], { record: null });
    if (joinKeys.length === 0) return;
  }
  const joinKeySet = new Set(joinKeys);
  // Progress holds only for the join keys it was made under.
  const scope = digestOf([...joinKeys].sort(compareStrings).join("\u0000"));
  await forEachChangePage(db, [
    { field: "namespace", op: "eq", value: namespace },
    { field: "op", op: "eq", value: "delete" },
    ...(fitsOneStatement ? [{ field: "resource", op: "in" as const, value: joinKeys }] : []),
  ], await namespaceEraseScrubCursor(db, namespace, scope), async (page) => {
    const stripped: unknown[] = [];
    for (const change of page) {
      if (change.record == null) continue;
      if (!joinKeySet.has(String(change.resource))) {
        stripped.push(change.id);
        continue;
      }
      const edge = joinEdge(change.record);
      if (edge === change.record) continue;
      await db.internal.update(CHANGES_TABLE, [{ field: "id", op: "eq", value: change.id }], { record: edge });
    }
    if (stripped.length > 0) {
      await db.internal.update(CHANGES_TABLE, [{ field: "id", op: "in", value: stripped }], { record: null });
    }
  }, (serverSeq) => saveNamespaceEraseScrubCursor(db, namespace, scope, serverSeq));
}

/**
 * Visits the changes matching `where` above `after` in sequence order, a page
 * at a time, calling `saved` after each page with the sequence every change
 * up to which has been visited. Changes sharing the sequence a page ends at
 * are read together in id order, so a page boundary never skips one.
 */
async function forEachChangePage(
  db: Adapter,
  where: InternalWhereClause[],
  after: number,
  visit: (page: Record<string, unknown>[]) => Promise<void>,
  saved: (serverSeq: number) => Promise<void>,
): Promise<void> {
  for (;;) {
    const page = await db.internal.findMany(CHANGES_TABLE, [...where, { field: "server_seq", op: "gt", value: after }], {
      orderBy: "server_seq",
      limit: CHANGE_PAGE_SIZE,
    });
    if (page.length < CHANGE_PAGE_SIZE) {
      if (page.length > 0) await visit(page);
      return;
    }
    const last = Number(page[page.length - 1]?.server_seq);
    await visit(page.filter((change) => Number(change.server_seq) !== last));
    for (let afterId: unknown; ;) {
      const tie = await db.internal.findMany(CHANGES_TABLE, [
        ...where,
        { field: "server_seq", op: "eq", value: last },
        ...(afterId === undefined ? [] : [{ field: "id", op: "gt" as const, value: afterId }]),
      ], { orderBy: "id", limit: CHANGE_PAGE_SIZE });
      if (tie.length > 0) await visit(tie);
      if (tie.length < CHANGE_PAGE_SIZE) break;
      afterId = tie[tie.length - 1]?.id;
    }
    after = last;
    await saved(after);
  }
}

/** FNV-1a, as a short stable name for a set of join keys. */
function digestOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/** A join delete's payload as pull reads it, its endpoints only (null when it names none). */
function joinEdge(record: unknown): string | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(String(record)) as Record<string, unknown> | null;
  } catch {
    // Not a payload pull can read: drop it.
  }
  return parsed !== null && typeof parsed === "object" && typeof parsed.from === "string" && typeof parsed.to === "string"
    ? JSON.stringify({ from: parsed.from, to: parsed.to })
    : null;
}

/**
 * Tombstones and de-indexes a resource's rows page by page. Only the reads
 * treat an absent table as empty; search and change-log failures propagate.
 *
 * A row whose latest change since the erase began (`startSeq`) is a delete
 * was tombstoned by an earlier, interrupted call and gets no second one, so a
 * retry under a fixed per-invocation budget (Workers) makes durable progress;
 * a row written since gets its tombstone. That is safe because clones are
 * refused while the erase runs: no replica holds a row past its tombstone.
 * Only changes after `startSeq` are read, so the work does not grow with the
 * namespace's earlier history. Every row still there is de-indexed again:
 * another instance may have run the earlier call without this search provider.
 */
async function tombstoneResource(
  input: NamespaceEraseInput,
  model: string,
  writeTombstones: boolean,
  startSeq: number,
  assertEraseOwner: () => Promise<void>,
): Promise<number> {
  const { db, namespace, searchProvider } = input;
  let tombstones = 0;
  if (!writeTombstones && !searchProvider) return 0;
  if (writeTombstones) await ensureInternalTable(db, CHANGES_TABLE);
  let after: string | undefined;
  for (;;) {
    const rows = await whenTableExists(db, model, namespace, () => db.findMany<Record<string, unknown>>({
      model,
      where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
      namespace,
      select: ["id"],
      orderBy: [{ field: "id", direction: "asc" }],
      limit: PAGE_SIZE,
    }), null);
    if (rows === null) return tombstones;
    const read = rows.map((row) => row.id).filter((id): id is string => typeof id === "string");
    if (read.length > 0 && searchProvider) {
      await searchProvider.updateIndices({
        resource: model,
        records: read.map((id) => ({
          id,
          __ns: namespace,
          ...(input.searchRegionId ? { __region: input.searchRegionId } : {}),
        })),
        operation: "delete",
      });
    }
    const done = writeTombstones
      ? await deletedSince(input, model, read.map((id) => ({ id, key: id })), startSeq)
      : new Set<string>();
    const ids = read.filter((id) => !done.has(id));
    if (ids.length > 0 && writeTombstones) {
      await assertEraseOwner();
      await input.recordDeletes(namespace, ids.map((id) => ({ resource: model, id, record: null })));
      tombstones += ids.length;
    }
    if (rows.length < PAGE_SIZE || read.length === 0) return tombstones;
    after = read[read.length - 1];
  }
}

/**
 * The keys (`keyOf`: a record id, or a join edge) among `keys` whose latest
 * change after `startSeq` is a delete. Read newest first, a page at a time;
 * a record leaves the lookup once the latest change of each of its keys is
 * seen, so no read grows with how often a record changed since.
 */
async function deletedSince(
  input: NamespaceEraseInput,
  model: string,
  keys: ReadonlyArray<{ id: string; key: string }>,
  startSeq: number,
  keyOf: (change: Record<string, unknown>) => string = (change) => String(change.record_id),
): Promise<Set<string>> {
  const deleted = new Set<string>();
  const wanted = new Map<string, Set<string>>();
  for (const { id, key } of keys) wanted.set(id, (wanted.get(id) ?? new Set()).add(key));
  for (const chunk of inChunks([...wanted.keys()])) {
    const open = new Set(chunk);
    for (let below: number | undefined; open.size > 0;) {
      const page = await input.db.internal.findMany(CHANGES_TABLE, [
        { field: "namespace", op: "eq", value: input.namespace },
        { field: "resource", op: "eq", value: model },
        { field: "record_id", op: "in", value: [...open] },
        { field: "server_seq", op: "gt", value: startSeq },
        ...(below === undefined ? [] : [{ field: "server_seq", op: "lt" as const, value: below }]),
      ], { orderBy: "-server_seq", limit: LATEST_PAGE_SIZE });
      for (const change of page) {
        const id = String(change.record_id);
        const pending = wanted.get(id);
        const key = keyOf(change);
        if (!pending?.delete(key)) continue;
        if (change.op === "delete") deleted.add(key);
        if (pending.size === 0) open.delete(id);
      }
      if (page.length < LATEST_PAGE_SIZE) break;
      below = Number(page[page.length - 1]?.server_seq);
    }
  }
  return deleted;
}

/**
 * Deletes a resource's rows of the namespace. With non-null blocking
 * self-references, rows no other row references go first, round by round,
 * as a database that checks each row (SQLite RESTRICT, MySQL) requires.
 */
async function deleteResourceRows(
  input: NamespaceEraseInput,
  model: string,
  selfReferences: readonly string[],
): Promise<number> {
  const { db, namespace } = input;
  let deleted = 0;
  if (selfReferences.length > 0) {
    const parents = new Map<string, string[]>();
    for (let after: string | undefined; ;) {
      // Without the table or the column there is no key: the bulk delete below.
      const rows = await whenTargetExists(tableOf(db, model, namespace, ["id", ...selfReferences]), () => db.findMany<Record<string, unknown>>({
        model,
        where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
        namespace,
        select: ["id", ...selfReferences],
        orderBy: [{ field: "id", direction: "asc" }],
        limit: PAGE_SIZE,
      }), null);
      if (rows === null) {
        parents.clear();
        break;
      }
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        parents.set(row.id, selfReferences.map((field) => row[field])
          .filter((parent): parent is string => typeof parent === "string" && parent !== row.id));
      }
      if (rows.length < PAGE_SIZE) break;
      after = rows[rows.length - 1]?.id as string;
    }
    const children = new Map<string, number>();
    for (const ids of parents.values()) {
      for (const parent of ids) if (parents.has(parent)) children.set(parent, (children.get(parent) ?? 0) + 1);
    }
    for (let leaves = [...parents.keys()].filter((id) => !children.has(id)); leaves.length > 0;) {
      for (const chunk of inChunks(leaves)) {
        deleted += await db.deleteMany({ model, where: [{ field: "id", operator: "in", value: chunk }], namespace });
      }
      const next: string[] = [];
      for (const id of leaves) {
        for (const parent of parents.get(id) ?? []) {
          const left = (children.get(parent) ?? 0) - 1;
          children.set(parent, left);
          if (left === 0 && parents.has(parent)) next.push(parent);
        }
      }
      for (const id of leaves) parents.delete(id);
      leaves = next;
    }
    // Rows left reference each other in a cycle (a -> b -> a, written by an
    // update): point each at itself, which the key accepts and a delete of
    // the row satisfies, then delete them together. A unique column cannot
    // point there (its predecessor in the cycle holds that value), so it is
    // left to the one statement below, which a key checked at the end of the
    // statement (the default) accepts.
    const fields = input.schema.resources.find((resource) => resource.name === model)?.fields ?? [];
    const pointable = selfReferences.filter((field) => !fields.find((entry) => entry.name === field)?.unique);
    for (const id of pointable.length > 0 ? parents.keys() : []) {
      await db.updateMany({
        model,
        where: [{ field: "id", operator: "eq", value: id }],
        data: Object.fromEntries(pointable.map((field) => [field, id])),
        namespace,
      });
    }
  }
  return deleted + await whenTableExists(db, model, namespace, () => db.deleteMany({ model, where: [], namespace }), 0);
}
