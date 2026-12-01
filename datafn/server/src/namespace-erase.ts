/**
 * DATA-98: erases everything DataFn stores for one namespace.
 *
 * Every step deletes by predicate, so the erase is idempotent and a call
 * after a partial failure completes it. Directory entries (public-link and
 * permission-directory records) are removed before the database rows they
 * describe: a failure between the two leaves the rows, and the next call
 * finds and removes both. Public links and grants go first, so an
 * interrupted erase stops serving links before it reaches the records.
 *
 * Clients learn of the erase through the change log, as they learn of any
 * delete: every erased record gets an id-only delete change (no payload)
 * before its row goes, and each grant or membership removed from a
 * surviving namespace gets the delete change an unshare records there. The
 * namespace's sequence counter is kept, so those changes, and any written
 * after the namespace id is reused, sort after every cursor a client holds.
 */

import {
  endpointList,
  getRelationJoinTableName,
  type DatafnSchema,
} from "@datafn/core";
import type { Adapter, DeleteManyParams } from "@superfunctions/db";

import { ensureInternalTable, listNamespacedInternalTables } from "./execution/internal-tables.js";
import { getLegacyPermissionsTable } from "./execution/migration/spv2.js";
import { drainNamespacePermissionDirectoryOutbox } from "./execution/mutation/permission-directory-outbox.js";
import type { DatafnLogger } from "./logger.js";
import {
  deleteDatafnPermissionGrant,
  type DatafnMultiRegionRuntimeConfig,
} from "./plugins/multi-region.js";
import type { SearchProvider } from "./search-provider.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";
const CHANGES_TABLE = "__datafn_changes";
const OUTBOX_TABLE = "__datafn_permission_directory_outbox";
/** Holds only the namespace's sequence counter, which the erase keeps. */
const SYNC_META_TABLE = "__datafn_meta";
const PAGE_SIZE = 500;

export interface DatafnNamespaceEraseOptions {
  /**
   * Principals the namespace acts as. Grants, memberships and hierarchy
   * edges these principals hold in other namespaces are removed too.
   * Default: the namespace itself, which is the principal DataFn treats as
   * the namespace's owner (for example `user:alice`).
   */
  principalIds?: readonly string[];
  /**
   * Record an id-only delete change for every erased record, so devices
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
  /** Id-only delete changes recorded in the erased namespace in this call. */
  tombstones: number;
  /**
   * Permission-directory tasks of the namespace left for their drainer (held
   * by another drainer, waiting to retry, or owned by another region). Each
   * removes its directory entry when it runs; a later call settles them too.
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

/** A plugin that stores namespace data of its own (public links) erases it here. */
export type DatafnNamespaceEraseHook = (input: {
  database: Adapter;
  namespace: string;
}) => Promise<Record<string, number>>;

/** An id-only delete change for the change log of `namespace`. */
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

/**
 * True for the error raised for a table that was never created, or a model
 * the adapter has no table for (Kysely, Drizzle and Prisma). Such a table holds no
 * rows this adapter can reach, so there is nothing to erase in it.
 */
function isMissingRelationError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "42P01" || code === "P2021") return true;
    const message = current instanceof Error ? current.message : String(current);
    if (/relation "[^"]+" does not exist|no such table|no table mapping for model|no model mapping for/i.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A table that does not exist holds nothing to erase. Any other failure propagates. */
async function onDemand<T>(work: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isMissingRelationError(error)) return empty;
    throw error;
  }
}

function joinTables(schema: DatafnSchema): string[] {
  const tables = new Set<string>();
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    for (const from of endpointList(relation.from)) {
      tables.add(getRelationJoinTableName(relation, from));
    }
  }
  return [...tables].sort();
}

/**
 * Resources ordered so every row that may reference another resource's row
 * (a many-one `from`, a one-many or htree `to`) is deleted before the row it
 * references. Resources in a reference cycle keep their schema order.
 */
export function childrenFirst(schema: DatafnSchema): string[] {
  const names = schema.resources.map((resource) => resource.name);
  const known = new Set(names);
  const parentsOf = new Map<string, Set<string>>(names.map((name) => [name, new Set<string>()]));
  for (const relation of schema.relations ?? []) {
    let children: string[];
    let parents: string[];
    if (relation.type === "many-one") {
      children = endpointList(relation.from);
      parents = endpointList(relation.to);
    } else if (relation.type === "one-many" || relation.type === "htree") {
      children = endpointList(relation.to);
      parents = endpointList(relation.from);
    } else {
      continue;
    }
    for (const child of children) {
      for (const parent of parents) {
        if (child !== parent && known.has(child) && known.has(parent)) parentsOf.get(child)!.add(parent);
      }
    }
  }
  const ordered: string[] = [];
  const remaining = new Set(names);
  const unreferenced = (name: string) =>
    ![...remaining].some((other) => parentsOf.get(other)!.has(name));
  while (remaining.size > 0) {
    const next = [...remaining].find(unreferenced) ?? [...remaining][0];
    ordered.push(next);
    remaining.delete(next);
  }
  return ordered;
}

/**
 * Actor IDs whose canonical principal is one of `principals`: `user:alice`
 * is the principal of actor `alice`. An actor ID containing a colon is its
 * own principal (canonicalizeActorPrincipal), so `user:idp:alice` maps to no
 * other actor and the distinct actor `idp:alice` is not matched.
 */
export function actorIdsFor(principals: readonly string[]): string[] {
  const actors = new Set<string>(principals);
  for (const principal of principals) {
    if (!principal.startsWith("user:")) continue;
    const actor = principal.slice("user:".length).trim();
    if (actor.length > 0 && !actor.includes(":")) actors.add(actor);
  }
  return [...actors];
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

  const removeDirectoryEntry = async (grant: Record<string, unknown>) => {
    if (typeof grant.id !== "string") return;
    for (const directory of input.directories) {
      await deleteDatafnPermissionGrant({
        id: grant.id,
        resourceType: String(grant.resourceType ?? ""),
        resourceNs: String(grant.resourceNs ?? ""),
        resourceId: typeof grant.resourceId === "string" ? grant.resourceId : null,
        principalId: String(grant.principalId ?? ""),
      }, directory);
    }
  };

  // 1. Plugin-owned storage: public links stop resolving here.
  for (const hook of input.pluginHooks) {
    const removed = await onDemand(() => hook({ database: db, namespace }), {});
    for (const [key, count] of Object.entries(removed)) add(key, count);
  }

  // 2. Grants the namespace issued (directory first), and its sharing edges.
  // The namespace's own records are tombstoned below, which revokes them for
  // every grantee that syncs the namespace.
  if (input.directories.length > 0) {
    const grants = await onDemand(
      () => db.findMany<Record<string, unknown>>({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }),
      [],
    );
    for (const grant of grants) await removeDirectoryEntry(grant);
  }
  add(GLOBAL_PERMISSIONS_TABLE, await onDemand(
    () => db.deleteMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace }),
    0,
  ));
  // Legacy per-resource grant tables of every resource, shareable or not
  // (a resource may have stopped being shareable); absent tables are empty.
  const legacyTables = [...new Set(schema.resources.map((resource) => getLegacyPermissionsTable(resource.name)))];
  for (const table of [...legacyTables, PRINCIPAL_MEMBERSHIPS_TABLE, PRINCIPAL_HIERARCHY_TABLE]) {
    add(table, await onDemand(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }

  // 3. Settle the namespace's permission-directory outbox now that its grants
  // are gone: each task applies the directory delete its grant now needs.
  // Tasks another drainer holds stay, so a drainer whose directory write
  // lands after this erase keeps its retry. Without a directory nothing can
  // apply them.
  for (const directory of input.directories) {
    await drainNamespacePermissionDirectoryOutbox(db, namespace, directory, input.logger);
  }
  await ensureInternalTable(db, OUTBOX_TABLE);
  if (input.directories.length === 0) {
    add(OUTBOX_TABLE, await db.internal.delete(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }]));
  }
  const pendingDirectoryTasks = input.directories.length === 0
    ? 0
    : (await db.internal.findMany(OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: namespace }])).length;

  // 4. Grants and edges the namespace's principals hold in other namespaces.
  // Each is removed as an unshare removes it: its delete change is recorded
  // in the surviving namespace first (memberships before the grants they
  // conferred, so a member's pull revokes what the membership granted), then
  // the directory entry, then the row.
  if (principals.length > 0) {
    const held: Array<[string, string, readonly string[]]> = [
      [PRINCIPAL_MEMBERSHIPS_TABLE, "actorId", actors],
      [PRINCIPAL_MEMBERSHIPS_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "parentPrincipalId", principals],
      [GLOBAL_PERMISSIONS_TABLE, "principalId", principals],
    ];
    for (const [table, field, values] of held) {
      add(table, await eraseHeldRows(input, table, field, values, removeDirectoryEntry));
    }
    for (const table of legacyTables) {
      add(table, await onDemand(() => crossNamespaceDb.deleteMany({
        model: table,
        where: [{ field: "userId", operator: "in", value: actors }],
      }), 0));
    }
  }

  // 5. Join rows, then resource rows with every row that references another
  // deleted before it, so database-enforced relations hold at each step.
  for (const table of joinTables(schema)) {
    add(table, await onDemand(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }
  for (const resource of childrenFirst(schema)) {
    const erased = await onDemand(() => eraseResource(input, resource, writeTombstones), null);
    add(resource, erased?.deleted ?? 0);
    tombstones += erased?.tombstones ?? 0;
  }

  // 6. Change log (payload rows; id-only deletes stay as the clients'
  // tombstones unless tombstones are off), revisions, idempotency and seed
  // rows. The sequence counter (__datafn_meta, or the atomic store's key)
  // stays: a reused namespace id continues above every cursor ever issued.
  const internalTables = listNamespacedInternalTables()
    .filter((table) => table !== SYNC_META_TABLE && table !== OUTBOX_TABLE);
  for (const table of internalTables) {
    await ensureInternalTable(db, table);
    add(table, await db.internal.delete(table, [
      { field: "namespace", op: "eq", value: namespace },
      ...(table === CHANGES_TABLE && writeTombstones ? [{ field: "op", op: "ne" as const, value: "delete" }] : []),
    ]));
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
 * Removes the rows of `table` in any namespace whose `field` is one of
 * `values`, recording each removal in the row's namespace first.
 */
async function eraseHeldRows(
  input: NamespaceEraseInput,
  table: string,
  field: string,
  values: readonly string[],
  removeDirectoryEntry: (grant: Record<string, unknown>) => Promise<void>,
): Promise<number> {
  const rows = await onDemand(() => input.crossNamespaceDb.findMany<Record<string, unknown>>({
    model: table,
    where: [{ field, operator: "in", value: [...values] }],
  }), []);
  let removed = 0;
  for (const row of rows) {
    const rowNamespace = row[input.namespaceColumn];
    if (typeof row.id !== "string" || typeof rowNamespace !== "string") continue;
    if (rowNamespace !== input.namespace) {
      const { [input.namespaceColumn]: _ns, ...record } = row;
      await input.recordDeletes(rowNamespace, [{ resource: table, id: row.id, record }]);
    }
    if (table === GLOBAL_PERMISSIONS_TABLE) await removeDirectoryEntry(row);
    removed += await input.db.deleteMany({
      model: table,
      where: [{ field: "id", operator: "eq", value: row.id }],
      namespace: rowNamespace,
    });
  }
  return removed;
}

/**
 * Tombstones and de-indexes a resource's rows page by page, then deletes them
 * in one statement (so self-references hold). Rows are deleted only after
 * every one of them is tombstoned, so a retry never loses a tombstone.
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
      const rows = await db.findMany<Record<string, unknown>>({
        model,
        where: after === undefined ? [] : [{ field: "id", operator: "gt", value: after }],
        namespace,
        select: ["id"],
        orderBy: [{ field: "id", direction: "asc" }],
        limit: PAGE_SIZE,
      });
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
  const deleted = await db.deleteMany({ model, where: [], namespace } satisfies DeleteManyParams);
  return { deleted, tombstones };
}
