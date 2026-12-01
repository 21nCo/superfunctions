/**
 * DATA-98: erases everything DataFn stores for one namespace.
 *
 * Every step deletes by predicate, so the erase is idempotent and a call
 * after a partial failure completes it. Directory entries (public-link and
 * permission-directory records) are removed before the database rows they
 * describe: a failure between the two leaves the rows, and the next call
 * finds and removes both. Public links and grants go first, so an
 * interrupted erase stops serving links before it reaches the records.
 */

import {
  endpointList,
  getRelationJoinTableName,
  resolveCapabilities,
  type DatafnSchema,
} from "@datafn/core";
import type { Adapter, DeleteManyParams } from "@superfunctions/db";

import { ensureInternalTable, listNamespacedInternalTables } from "./execution/internal-tables.js";
import { getLegacyPermissionsTable } from "./execution/migration/spv2.js";
import {
  deleteDatafnPermissionGrant,
  type DatafnMultiRegionRuntimeConfig,
} from "./plugins/multi-region.js";
import type { SearchProvider } from "./search-provider.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";
/** Sequence metadata goes last, so a retry still finds an incomplete namespace's state. */
const SYNC_META_TABLE = "__datafn_meta";
const SEARCH_BATCH_SIZE = 500;

export interface DatafnNamespaceEraseOptions {
  /**
   * Principals the namespace acts as. Grants, memberships and hierarchy
   * edges these principals hold in other namespaces are removed too.
   * Default: the namespace itself, which is the principal DataFn treats as
   * the namespace's owner (for example `user:alice`).
   */
  principalIds?: readonly string[];
}

export interface DatafnNamespaceEraseResult {
  namespace: string;
  /** Rows removed in this call per model or internal table, including zeros. */
  deleted: Record<string, number>;
  /** Sum of `deleted`. Zero on a call that found nothing left to erase. */
  total: number;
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

export interface NamespaceEraseInput {
  namespace: string;
  options?: DatafnNamespaceEraseOptions;
  /** The namespace-scoped adapter (row-level namespace wrapper applied). */
  db: Adapter;
  /** The unwrapped adapter, for grants the namespace holds in other namespaces. */
  crossNamespaceDb: Adapter;
  /** Schema with built-in and plugin-owned resources. */
  schema: DatafnSchema;
  /** Resources the search provider indexes. */
  searchResources: readonly string[];
  searchProvider?: SearchProvider;
  searchRegionId?: string;
  pluginHooks: readonly DatafnNamespaceEraseHook[];
  directories: readonly DatafnMultiRegionRuntimeConfig[];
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
 * the adapter has no table for (Kysely and Drizzle). Such a table holds no
 * rows this adapter can reach, so there is nothing to erase in it.
 */
function isMissingRelationError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "42P01" || code === "P2021") return true;
    const message = current instanceof Error ? current.message : String(current);
    if (/relation "[^"]+" does not exist|no such table|no table mapping for model/i.test(message)) return true;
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

function isShareable(schema: DatafnSchema, resourceName: string): boolean {
  const resource = schema.resources.find((entry) => entry.name === resourceName);
  if (!resource) return false;
  return resolveCapabilities(schema.capabilities, resource.capabilities).some(
    (entry) => typeof entry === "object" && entry !== null && "shareable" in entry,
  );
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

/** Actor IDs whose canonical principal is one of `principals` (`alice` is `user:alice`). */
function actorIdsFor(principals: readonly string[]): string[] {
  const actors = new Set<string>(principals);
  for (const principal of principals) {
    if (principal.startsWith("user:") && principal.length > "user:".length) {
      actors.add(principal.slice("user:".length));
    }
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
  const deleted: Record<string, number> = {};
  const add = (key: string, count: number) => {
    deleted[key] = (deleted[key] ?? 0) + count;
  };

  // Directory first, rows second: see the module comment.
  const eraseGrants = async (
    adapter: Adapter,
    params: Omit<DeleteManyParams, "model">,
  ): Promise<number> => {
    if (input.directories.length > 0) {
      const grants = await onDemand(
        () => adapter.findMany<Record<string, unknown>>({ model: GLOBAL_PERMISSIONS_TABLE, ...params }),
        [],
      );
      for (const grant of grants) {
        if (typeof grant.id !== "string") continue;
        for (const directory of input.directories) {
          await deleteDatafnPermissionGrant({
            id: grant.id,
            resourceType: String(grant.resourceType ?? ""),
            resourceNs: String(grant.resourceNs ?? ""),
            resourceId: typeof grant.resourceId === "string" ? grant.resourceId : null,
            principalId: String(grant.principalId ?? ""),
          }, directory);
        }
      }
    }
    return onDemand(() => adapter.deleteMany({ model: GLOBAL_PERMISSIONS_TABLE, ...params }), 0);
  };

  // 1. Plugin-owned storage: public links stop resolving here.
  for (const hook of input.pluginHooks) {
    for (const [key, count] of Object.entries(await hook({ database: db, namespace }))) {
      add(key, count);
    }
  }

  // 2. Grants the namespace issued, and its sharing edges.
  add(GLOBAL_PERMISSIONS_TABLE, await eraseGrants(db, { where: [], namespace }));
  const shareable = schema.resources.filter((resource) => isShareable(schema, resource.name));
  for (const resource of shareable) {
    const table = getLegacyPermissionsTable(resource.name);
    add(table, await onDemand(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }
  for (const table of [PRINCIPAL_MEMBERSHIPS_TABLE, PRINCIPAL_HIERARCHY_TABLE]) {
    add(table, await onDemand(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }

  // 3. Grants and edges the namespace's principals hold in other namespaces.
  if (principals.length > 0) {
    add(GLOBAL_PERMISSIONS_TABLE, await eraseGrants(crossNamespaceDb, {
      where: [{ field: "principalId", operator: "in", value: principals }],
    }));
    for (const resource of shareable) {
      const table = getLegacyPermissionsTable(resource.name);
      add(table, await onDemand(() => crossNamespaceDb.deleteMany({
        model: table,
        where: [{ field: "userId", operator: "in", value: actors }],
      }), 0));
    }
    const edges: Array<[string, string, string[]]> = [
      [PRINCIPAL_MEMBERSHIPS_TABLE, "actorId", actors],
      [PRINCIPAL_MEMBERSHIPS_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "principalId", principals],
      [PRINCIPAL_HIERARCHY_TABLE, "parentPrincipalId", principals],
    ];
    for (const [table, field, values] of edges) {
      add(table, await onDemand(() => crossNamespaceDb.deleteMany({
        model: table,
        where: [{ field, operator: "in", value: values }],
      }), 0));
    }
  }

  // 4. Resource rows (application, KV and other built-ins) and join rows.
  const searchResources = new Set(input.searchProvider ? input.searchResources : []);
  for (const resource of schema.resources) {
    add(resource.name, await onDemand(() => searchResources.has(resource.name)
      ? eraseIndexedModel(input, resource.name)
      : db.deleteMany({ model: resource.name, where: [], namespace }), 0));
  }
  for (const table of joinTables(schema)) {
    add(table, await onDemand(() => db.deleteMany({ model: table, where: [], namespace }), 0));
  }

  // 5. Change log, revisions, idempotency, seed, outbox; sequence metadata last.
  const internalTables = listNamespacedInternalTables().filter((table) => table !== SYNC_META_TABLE);
  for (const table of [...internalTables, SYNC_META_TABLE]) {
    await ensureInternalTable(db, table);
    add(table, await db.internal.delete(table, [{ field: "namespace", op: "eq", value: namespace }]));
  }

  const total = Object.values(deleted).reduce((sum, count) => sum + count, 0);
  return { namespace, deleted, total };
}

/** Removes a searchable resource's rows from the index before the database, batch by batch. */
async function eraseIndexedModel(input: NamespaceEraseInput, model: string): Promise<number> {
  const { db, namespace, searchProvider } = input;
  let total = 0;
  for (;;) {
    const rows = await db.findMany<Record<string, unknown>>({
      model,
      where: [],
      namespace,
      select: ["id"],
      limit: SEARCH_BATCH_SIZE,
    });
    const ids = rows.map((row) => row.id).filter((id): id is string => typeof id === "string");
    if (ids.length === 0) break;
    await searchProvider!.updateIndices({
      resource: model,
      records: ids.map((id) => ({
        id,
        __ns: namespace,
        ...(input.searchRegionId ? { __region: input.searchRegionId } : {}),
      })),
      operation: "delete",
    });
    const removed = await db.deleteMany({
      model,
      where: [{ field: "id", operator: "in", value: ids }],
      namespace,
    });
    total += removed;
    if (removed === 0 || rows.length < SEARCH_BATCH_SIZE) break;
  }
  // Rows without a string id are not indexed; remove whatever remains.
  return total + await db.deleteMany({ model, where: [], namespace });
}
