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
 * row goes, and each grant or membership removed from a surviving namespace
 * gets the delete change an unshare records there. Retained delete changes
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

import { canonicalizeActorPrincipal } from "./execution/auth/principal-resolver.js";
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
import type { DatafnLogger } from "./logger.js";
import type { DatafnMultiRegionRuntimeConfig } from "./plugins/multi-region.js";
import type { SearchProvider } from "./search-provider.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
const LEGACY_PERMISSIONS_TABLE_RE = /^__datafn_permissions_(?!global$)[A-Za-z0-9_]+$/;
const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";
const CHANGES_TABLE = "__datafn_changes";
const OUTBOX_TABLE = "__datafn_permission_directory_outbox";
/** Holds only the namespace's sequence counter, which the erase keeps. */
const SYNC_META_TABLE = "__datafn_meta";
const PAGE_SIZE = 500;

/** The base tables of the current database or schema, by SQL dialect. */
const LIST_TABLES_SQL: Record<RawSqlExecutor["dialect"], string> = {
  postgres: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = current_schema()",
  mysql: "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = DATABASE()",
  sqlite: "SELECT name AS table_name FROM sqlite_master WHERE type = 'table'",
};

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
  | "DATAFN_NAMESPACE_ERASE_UNSUPPORTED";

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
 * in `whenTableExists`; every other failure must propagate.
 */
export type DatafnNamespaceEraseHook = (input: {
  database: Adapter;
  namespace: string;
  whenTableExists: <T>(work: () => Promise<T>, empty: T) => Promise<T>;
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

/** Runs one read or delete of a table that may not exist: an absent table yields `empty`. */
export async function whenTableExists<T>(work: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isMissingTableError(error)) return empty;
    throw error;
  }
}

/** As `whenTableExists`, for storage the schema implies but DataFn did not create (a column). */
async function whenStorageExists<T>(work: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isMissingTableError(error) || isMissingColumnError(error)) return empty;
    throw error;
  }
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
}

/**
 * Orders resources so every row that may reference another resource's row
 * (a many-one `from`, a one-many or htree `to`) is deleted before the row it
 * references. A reference cycle is broken by clearing its optional reference
 * fields first; a cycle of required references keeps schema order.
 */
export function planResourceErase(schema: DatafnSchema): ResourceErasePlan {
  const names = schema.resources.map((resource) => resource.name);
  const known = new Set(names);
  const references = new Map<string, Map<string, Set<string>>>(names.map((name) => [name, new Map()]));
  for (const relation of schema.relations ?? []) {
    let children: string[];
    let parents: string[];
    let field: string;
    if (relation.type === "many-one") {
      [children, parents, field] = [endpointList(relation.from), endpointList(relation.to), relationFkFieldForManyOne(relation)];
    } else if (relation.type === "one-many") {
      [children, parents, field] = [endpointList(relation.to), endpointList(relation.from), relationFkFieldForOneMany(relation)];
    } else if (relation.type === "htree") {
      [children, parents, field] = [endpointList(relation.to), endpointList(relation.from), htreeFkField(relation)];
    } else {
      continue;
    }
    for (const child of children) {
      for (const parent of parents) {
        if (child === parent || !known.has(child) || !known.has(parent)) continue;
        const fields = references.get(child)!.get(parent) ?? new Set<string>();
        fields.add(field);
        references.get(child)!.set(parent, fields);
      }
    }
  }
  const required = (resource: string, field: string) =>
    schema.resources.find((entry) => entry.name === resource)?.fields
      ?.some((entry) => entry.name === field && entry.required === true) === true;

  const order: string[] = [];
  const detach: ResourceErasePlan["detach"] = [];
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
  while (remaining.size > 0) {
    let next = [...remaining].find((name) => !referenced(name));
    if (next === undefined) {
      // Every remaining resource is referenced: clear the optional references
      // that close a cycle (child -> parent where the parent reaches the child).
      let broken = false;
      for (const child of remaining) {
        for (const [parent, fields] of [...references.get(child)!]) {
          if (!remaining.has(parent) || !reaches(parent, child)) continue;
          if ([...fields].some((field) => required(child, field))) continue;
          for (const field of fields) detach.push({ resource: child, field });
          references.get(child)!.delete(parent);
          broken = true;
        }
      }
      if (broken) continue;
      next = [...remaining][0];
    }
    order.push(next);
    remaining.delete(next);
  }
  return { order, detach };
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

function quoteIdentifier(raw: RawSqlExecutor, identifier: string): string {
  return raw.dialect === "mysql" ? `\`${identifier}\`` : `"${identifier}"`;
}

/** Deletes the rows of `table` whose `column` is one of `values`, through raw SQL. */
async function rawDelete(
  raw: RawSqlExecutor,
  table: string,
  column: string,
  values: readonly string[],
): Promise<number> {
  if (values.length === 0) return 0;
  const where = `${quoteIdentifier(raw, column)} IN (${values.map(() => "?").join(", ")})`;
  return whenStorageExists(async () => {
    const [row] = await raw.query(`SELECT count(*) AS n FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, values);
    await raw.execute(`DELETE FROM ${quoteIdentifier(raw, table)} WHERE ${where}`, values);
    return Number(row?.n ?? 0);
  }, 0);
}

/**
 * Legacy per-resource grant tables: those of every schema resource, shareable
 * or not, through the adapter, and every installed `__datafn_permissions_*`
 * table the database lists (a resource may have left the schema) through raw
 * SQL. The canonical `__datafn_permissions_global` is never one of them.
 */
async function legacyPermissionTables(input: NamespaceEraseInput): Promise<{ adapter: string[]; raw: string[] }> {
  const fromSchema = [...new Set(input.schema.resources.map((resource) => getLegacyPermissionsTable(resource.name)))]
    .filter((table) => LEGACY_PERMISSIONS_TABLE_RE.test(table));
  const raw = input.crossNamespaceDb.rawSql;
  if (!raw || !SQL_IDENTIFIER_RE.test(input.namespaceColumn)) return { adapter: fromSchema, raw: [] };
  const installed = (await raw.query(LIST_TABLES_SQL[raw.dialect]))
    .map((row) => String(row.table_name ?? row.TABLE_NAME ?? ""))
    .filter((table) => LEGACY_PERMISSIONS_TABLE_RE.test(table))
    .sort();
  return { adapter: fromSchema.filter((table) => !installed.includes(table)), raw: installed };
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
  for (const hook of input.pluginHooks) {
    const removed = await hook({ database: db, namespace, whenTableExists });
    for (const [key, count] of Object.entries(removed)) add(key, count);
  }

  // 2. Grants the namespace issued, and its sharing edges. The namespace's own
  // records are tombstoned below, which revokes them for every grantee.
  const issued = input.directories.length === 0
    ? []
    : await whenTableExists(
      () => db.findMany<Record<string, unknown>>({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }),
      [],
    );
  add(GLOBAL_PERMISSIONS_TABLE, await withDirectoryCleanup(input, namespace, issued, unsettled, () =>
    whenTableExists(() => db.deleteMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }), 0)));
  const legacy = await legacyPermissionTables(input);
  const raw = crossNamespaceDb.rawSql;
  for (const table of [...legacy.adapter, PRINCIPAL_MEMBERSHIPS_TABLE, PRINCIPAL_HIERARCHY_TABLE]) {
    add(table, await whenTableExists(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }
  for (const table of legacy.raw) {
    add(table, await rawDelete(raw!, table, input.namespaceColumn, [namespace]));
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

  // 4. Grants and edges the namespace's principals hold in other namespaces,
  // memberships before the grants they conferred, so a member's pull revokes
  // what the membership granted.
  if (principals.length > 0) {
    const held: Array<[string, string, readonly string[]]> = [
      [PRINCIPAL_MEMBERSHIPS_TABLE, "actorId", actors],
      [PRINCIPAL_MEMBERSHIPS_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "parentPrincipalId", principals],
      [GLOBAL_PERMISSIONS_TABLE, "principalId", principals],
    ];
    for (const [table, field, values] of held) {
      add(table, await eraseHeldRows(input, table, field, values, unsettled));
    }
    for (const table of legacy.adapter) {
      add(table, await whenTableExists(() => crossNamespaceDb.deleteMany({
        model: table,
        where: [{ field: "userId", operator: "in", value: actors }],
      }), 0));
    }
    for (const table of legacy.raw) {
      add(table, await rawDelete(raw!, table, "userId", actors));
    }
  }
  const pendingDirectoryTasks = unsettled.tasks + (input.directories.length === 0
    ? 0
    : (await db.internal.findMany(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }])).length);

  // 5. Join rows, then resource rows with every row that references another
  // deleted before it, so database-enforced relations hold at each step.
  for (const { table, relation } of joinTables(schema)) {
    const erased = await eraseJoinTable(input, table, relation, writeTombstones);
    add(table, erased.deleted);
    tombstones += erased.tombstones;
  }
  const plan = planResourceErase(schema);
  for (const { resource, field } of plan.detach) {
    await whenStorageExists(
      () => db.updateMany({ model: resource, where: [], data: { [field]: null }, namespace }),
      0,
    );
  }
  for (const resource of plan.order) {
    const erased = await eraseResource(input, resource, writeTombstones);
    add(resource, erased.deleted);
    tombstones += erased.tombstones;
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

/**
 * Removes the rows of `table` in any namespace whose `field` is one of
 * `values`. A row of a surviving namespace gets the delete change an unshare
 * records there, before the delete (so an interruption cannot lose it) and
 * again after it (so a pull that read the first while the row still
 * authorized gets the revocation), with only the fields pull needs.
 */
async function eraseHeldRows(
  input: NamespaceEraseInput,
  table: string,
  field: string,
  values: readonly string[],
  unsettled: { tasks: number },
): Promise<number> {
  if (values.length === 0) return 0;
  const rows = await whenTableExists(() => input.crossNamespaceDb.findMany<Record<string, unknown>>({
    model: table,
    where: [{ field, operator: "in", value: [...values] }],
  }), []);
  let removed = 0;
  for (const row of rows) {
    const rowNamespace = row[input.namespaceColumn];
    if (typeof row.id !== "string" || typeof rowNamespace !== "string") continue;
    const id = row.id;
    const record = Object.fromEntries((HELD_CHANGE_FIELDS[table] ?? ["id"])
      .filter((key) => row[key] !== undefined)
      .map((key) => [key, row[key]]));
    const revoke = async () => {
      if (rowNamespace !== input.namespace) await input.recordDeletes(rowNamespace, [{ resource: table, id, record }]);
    };
    await revoke();
    removed += await withDirectoryCleanup(
      input,
      rowNamespace,
      table === GLOBAL_PERMISSIONS_TABLE ? [row] : [],
      unsettled,
      () => input.db.deleteMany({
        model: table,
        where: [{ field: "id", operator: "eq", value: id }],
        namespace: rowNamespace,
      }),
    );
    await revoke();
  }
  return removed;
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
): Promise<{ deleted: number; tombstones: number }> {
  const { db, namespace, schema } = input;
  let tombstones = 0;
  if (writeTombstones) {
    const fromColumn = relation.joinColumns?.from || "from";
    const toColumn = relation.joinColumns?.to || "to";
    const relationName = relation.relation ?? relation.inverse ?? firstEndpoint(relation.to);
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const rows = await whenTableExists(() => db.findMany<Record<string, unknown>>({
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
        const fromResource = typeof row.fromResource === "string"
          ? row.fromResource
          : resolveEndpointResource(relation.from, from, schema);
        const toResource = typeof row.toResource === "string"
          ? row.toResource
          : resolveEndpointResource(relation.to, to, schema);
        if (!fromResource || !toResource) continue;
        changes.push({
          resource: getJoinStoreKey(fromResource, relationName, toResource),
          id: `${from}:${to}`,
          record: { from, to },
        });
      }
      if (changes.length > 0) {
        await input.recordDeletes(namespace, changes);
        tombstones += changes.length;
      }
      if (rows.length < PAGE_SIZE) break;
    }
  }
  const deleted = await whenTableExists(() => db.deleteMany({ model: table, where: [], namespace }), 0);
  return { deleted, tombstones };
}

/**
 * Strips the payload of the namespace's retained delete changes (an
 * unshare's grant row, a record's last state): a join delete keeps only the
 * endpoints pull removes, every other delete keeps none.
 */
async function scrubDeleteChanges(input: NamespaceEraseInput): Promise<void> {
  const { db, namespace } = input;
  const joinKeys = [...resolveJoinStoreResources(input.schema.relations ?? []).keys()]
    .filter((key) => !input.schema.resources.some((resource) => resource.name === key));
  await db.internal.update(CHANGES_TABLE, [
    { field: "namespace", op: "eq", value: namespace },
    { field: "op", op: "eq", value: "delete" },
    ...(joinKeys.length > 0 ? [{ field: "resource", op: "not_in" as const, value: joinKeys }] : []),
  ], { record: null });
  if (joinKeys.length === 0) return;
  const joinDeletes = await db.internal.findMany(CHANGES_TABLE, [
    { field: "namespace", op: "eq", value: namespace },
    { field: "op", op: "eq", value: "delete" },
    { field: "resource", op: "in", value: joinKeys },
  ]);
  for (const change of joinDeletes) {
    if (change.record == null) continue;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(change.record)) as Record<string, unknown>;
    } catch {
      // Not a payload pull can read: drop it.
    }
    const endpoints = typeof parsed.from === "string" && typeof parsed.to === "string"
      ? { from: parsed.from, to: parsed.to }
      : null;
    if (endpoints && Object.keys(parsed).length === 2) continue;
    await db.internal.update(CHANGES_TABLE, [{ field: "id", op: "eq", value: change.id }], {
      record: endpoints ? JSON.stringify(endpoints) : null,
    });
  }
}

/**
 * Tombstones and de-indexes a resource's rows page by page, then deletes them
 * in one statement (so self-references hold). Rows are deleted only after
 * every one of them is tombstoned, so a retry never loses a tombstone. Only
 * the reads and the delete treat an absent table as empty; search and
 * change-log failures propagate.
 */
async function eraseResource(
  input: NamespaceEraseInput,
  model: string,
  writeTombstones: boolean,
): Promise<{ deleted: number; tombstones: number }> {
  const { db, namespace, searchProvider } = input;
  let tombstones = 0;
  if (writeTombstones || searchProvider) {
    let after: string | undefined;
    for (;;) {
      const rows = await whenTableExists(() => db.findMany<Record<string, unknown>>({
        model,
        where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
        namespace,
        select: ["id"],
        orderBy: [{ field: "id", direction: "asc" }],
        limit: PAGE_SIZE,
      }), null);
      if (rows === null) return { deleted: 0, tombstones };
      const ids = rows.map((row) => row.id).filter((id): id is string => typeof id === "string");
      if (ids.length > 0 && searchProvider) {
        await searchProvider.updateIndices({
          resource: model,
          records: ids.map((id) => ({
            id,
            __ns: namespace,
            ...(input.searchRegionId ? { __region: input.searchRegionId } : {}),
          })),
          operation: "delete",
        });
      }
      if (ids.length > 0 && writeTombstones) {
        await input.recordDeletes(namespace, ids.map((id) => ({ resource: model, id, record: null })));
        tombstones += ids.length;
      }
      if (rows.length < PAGE_SIZE || ids.length === 0) break;
      after = ids[ids.length - 1];
    }
  }
  const deleted = await whenTableExists(() => db.deleteMany({ model, where: [], namespace }), 0);
  return { deleted, tombstones };
}
