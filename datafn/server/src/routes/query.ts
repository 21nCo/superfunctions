/**
 * POST /datafn/query endpoint
 *
 * FIX-SRV-005: Thin composition layer — delegates to focused modules:
 *   - query/validate.ts   — DFQL structural validation
 *   - query/batch-executor.ts — bounded concurrency
 *   - query/execute.ts    — strategy classification + execution bridge
 */

import type { DatafnSchema } from "../core-types.js";
import type { DatafnServerComposablePlugin } from "../server.js";
import type { Adapter } from "@superfunctions/db";
import type { SearchProvider } from "../search-provider.js";
import { allowMissingResourcePolicy, canReadKv, isKvModel, kvAccessDenied, scopeKvReads, type KvKeyAccess } from "../kv-key-access.js";
import { getBodyFromContext, jsonResponse } from "../http/json.js";
import { errorResponse } from "../http/errors.js";
import {
  runBeforeQuery,
  runAfterQuery,
  withQueryRuleBody,
} from "../plugins/run-hooks.js";
import { buildSchemaIndex } from "../validation/index.js";
import { logRequest } from "../logging.js";
import type { DatafnLogger } from "../logger.js";
import { ExecutionTimer, type TimingEmitter } from "../middleware/timing.js";
import {
  isNamespaceOwnerActor,
  isPrivateShareableResource,
  canReadEveryField,
  withoutHiddenDeclaredFields,
  resolveAccessLevel,
  validateQueryAuthz,
} from "../validation/authz.js";
import {
  REVISION_FIELD,
  canonicalRow,
  isRevisionCertified,
  issuesRevisions,
  readWithRevisionsOrPlain,
} from "../execution/revisions.js";
import { runBounded } from "./query/batch-executor.js";
import { executeSingleQuery, relationQuerySelectTokens } from "./query/execute.js";
import { validateQueryBody } from "./query/validate.js";
import { injectCapabilityAutoFilters, type QueryMetadata } from "../execution/query/pushdown.js";
import { mergeSharedWithMeRows } from "../execution/query/execute.js";
import { resolveEffectivePrincipals } from "../execution/auth/principal-resolver.js";
import {
  canonicalizePrincipalFromLegacyUserId,
  getSpv2MigrationRuntimeConfig,
} from "../execution/migration/spv2.js";
import { endpointList, findRelationMatch, hasTemporalGrouping, relationTargetEndpoint } from "@datafn/core";
import { projectFieldsPushdown } from "../execution/query/pushdown.js";
import {
  getDatafnMultiRegionRuntimeConfig,
  queryDatafnPermissionGrants,
} from "../plugins/multi-region.js";

// Re-export query helpers for direct imports from routes/query.
export { validateQuery, validateFilters } from "./query/validate.js";
export { convertFiltersToWhere } from "./query/execute.js";
export { runBounded } from "./query/batch-executor.js";

/**
 * Options for query handler (VAL-001 through VAL-005, VAL-009)
 */
export interface QueryHandlerOpts {
  maxSelectTokens?: number;
  maxFilterKeysPerLevel?: number;
  maxSortFields?: number;
  maxAggregations?: number;
  /** FIX-SRV-003: Max in-flight query concurrency for batch queries (default 20) */
  maxBatchQueryConcurrency?: number;
  allowUnknownResources?: boolean;
  debug?: boolean;
  hasSearchProviderFallback?: boolean;
}

type QueryEnvelopeMetadata = QueryMetadata;
type RequestPrincipalResolutions = Map<string, Promise<string[]>>;

/**
 * DATA-41: the server passes a push's post-write read a probe as a handler
 * option; the handler records the namespace and queries it actually executed
 * (after every hook), so the push can tell the read selected the written
 * record.
 */
export interface PostWriteReadProbe {
  executed?: {
    namespace: string;
    queries: ReadonlyArray<{ resource: unknown; accessMode: unknown; namespaceFilter: boolean }>;
  };
}

/**
 * DATA-41: a query sent with `withRevisions: true` returns each complete row
 * of its own resource with its revision as `$rev`. Only a plain row read
 * qualifies: a relation traversal (rows of another resource), a projection
 * (`select` other than `*`, `omit`), grouping, aggregation or a temporal
 * clause gets none, and so does a resource whose fields the caller may not
 * all read.
 */
function isVersionedQuery(query: Record<string, unknown>, schema: DatafnSchema): boolean {
  if (query.withRevisions !== true || typeof query.resource !== "string") return false;
  if (!issuesRevisions(schema, query.resource) || !canReadEveryField(schema, query.resource)) return false;
  if (query.relation !== undefined || query.temporal !== undefined) return false;
  const select = query.select;
  if (Array.isArray(select) && !(select.length === 1 && select[0] === "*")) return false;
  if (Array.isArray(query.omit) && query.omit.length > 0) return false;
  return !query.groupBy && !query.aggregations && !hasTemporalGrouping(query);
}


/** The rows of a query result, or undefined. */
function rowsOf(result: unknown): Array<Record<string, unknown>> | undefined {
  const rows = (result as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : undefined;
}

/**
 * DATA-41: records on a push read-back's probe the namespace and queries the
 * handler executes, copied now: a later hook may change the query objects.
 */
function recordExecutedQueries(probe: PostWriteReadProbe | undefined, namespace: string, queries: readonly unknown[]): void {
  if (!probe) return;
  probe.executed = {
    namespace,
    queries: queries.map((q) => {
      const query = q as { resource?: unknown; metadata?: { accessMode?: unknown; namespaceFilter?: unknown } };
      return {
        resource: query.resource,
        accessMode: query.metadata?.accessMode,
        namespaceFilter: query.metadata?.namespaceFilter !== undefined,
      };
    }),
  };
}

/**
 * DATA-41: `result` without the fields of `resource` that the read policy
 * withholds. Only declared fields are removed, so aggregation aliases survive.
 */
function withoutHiddenFields<T>(schema: DatafnSchema, resource: string, result: T): T {
  const rows = rowsOf(result);
  rows?.forEach((row, index) => {
    rows[index] = withoutHiddenDeclaredFields(schema, resource, row);
  });
  return result;
}

/** DATA-41: a read sent with `withRevisions` never returns a field the read policy withholds. */
function withoutHiddenFieldsIfVersioned<T>(schema: DatafnSchema, query: Record<string, unknown>, result: T): T {
  if (query.withRevisions !== true || query.relation !== undefined || typeof query.resource !== "string") return result;
  return withoutHiddenFields(schema, query.resource, result);
}

/**
 * One execution of a query: on `readDb`, with its stored rows projected
 * (`projectRecords`), its row-level access resolved on `accessDb` with
 * `cache` (the request's cache when omitted).
 */
type QueryRun = (
  readDb: Adapter,
  projectRecords?: boolean,
  accessDb?: Adapter,
  cache?: RequestPrincipalResolutions,
) => Promise<unknown>;

/**
 * DATA-41: runs `query` on `db`. A query sent with `withRevisions` that does
 * not qualify (isVersionedQuery) returns no revision, and never a field of its
 * resource that the read policy withholds. A versioned query, including its
 * row-level access (owned rows, grants and principal memberships of a private
 * shareable resource, resolved without the request's cache), runs inside the
 * revision snapshot and returns its stored rows unprojected (as clone returns
 * them), so each row it selected is paired with the revision read in that
 * same snapshot. A row the server did not pair with a revision (an
 * unreadable field, a tombstone, no verified pairing, or a stored legacy
 * `$rev` value) is returned as the plain query projects it, without `$rev`.
 * If revision setup or any read inside the snapshot fails (thrown, or
 * swallowed by a push-down or in-memory fallback, which on PostgreSQL aborts
 * the transaction), the query is run again outside it, without revisions,
 * and with access resolved afresh too: an earlier query of the batch may have
 * cached a membership revoked since. Its query index (`versioned.index`) is
 * added to `versioned.indexes` when it is read with revisions.
 */
async function executeWithRevisions(
  query: Record<string, unknown>,
  schema: DatafnSchema,
  db: Adapter,
  namespace: string,
  run: QueryRun,
  versioned: { indexes: Set<number>; index: number },
): Promise<unknown> {
  if (!isVersionedQuery(query, schema)) return withoutHiddenFieldsIfVersioned(schema, query, await run(db));
  versioned.indexes.add(versioned.index);
  const resource = String(query.resource);
  const select = Array.isArray(query.select) ? (query.select as string[]) : undefined;
  let plain = false;
  const result = await readWithRevisionsOrPlain(
    db,
    namespace,
    resource,
    (readDb) => run(readDb, false, readDb, new Map()),
    () => {
      plain = true;
      return run(db, true, db, new Map());
    },
    rowsOf,
    (row: Record<string, unknown>) => canReadEveryField(schema, resource, row),
  );
  if (plain) return result;
  const rows = rowsOf(result);
  rows?.forEach((row, index) => {
    if (isRevisionCertified(row)) return;
    const projected = projectFieldsPushdown(row, resource, schema, select, undefined);
    delete projected[REVISION_FIELD];
    rows[index] = projected;
  });
  return result;
}

/**
 * Create query validation + execution route handler
 */
export function createQueryHandler(
  validatedSchema: DatafnSchema,
  maxLimit: number,
  extractNamespace: (ctx: any) => Promise<string>,
  extractActorId: ((ctx: any) => Promise<string | undefined>) | undefined,
  db?: Adapter,
  plugins: DatafnServerComposablePlugin[] = [],
  searchProvider?: SearchProvider,
  timingEmitter?: TimingEmitter | null,
  handlerOpts?: QueryHandlerOpts,
  logger?: DatafnLogger,
  /** Unwrapped adapter used only to discover grants in explicitly requested source namespaces. */
  crossNamespaceDb?: Adapter,
) {
  const multiRegionRuntime = getDatafnMultiRegionRuntimeConfig(plugins);
  // Build schema index once for efficient validation
  const schemaIndex = buildSchemaIndex(validatedSchema);

  const getPermissionsTable = (resource: string) => `__datafn_permissions_${resource}`;
  const globalPermissionsTable = "__datafn_permissions_global";
  const principalMembershipsTable = "__datafn_principal_memberships";
  const principalHierarchyTable = "__datafn_principal_hierarchy";

  const resolveShareableAccessIds = async (
    resource: string,
    namespace: string,
    actorId: string | undefined,
    cache: RequestPrincipalResolutions,
    // DATA-41: a versioned query resolves access on its revision snapshot.
    accessDb: Adapter | undefined = db,
  ): Promise<{ shareableAccessIds: string[]; hasShareableScopeAccess?: boolean } | undefined> => {
    if (!accessDb || !isPrivateShareableResource(validatedSchema, resource)) {
      return undefined;
    }
    const db = accessDb;
    if (!actorId) {
      return { shareableAccessIds: [] };
    }
    // The namespace owner can read every record in it (the same rule as
    // resolveAccessLevel): no id list, so no owned-row read and no `id IN`
    // filter, which for a large namespace exceeds bound-parameter limits and
    // hides owned rows whose createdBy is unset.
    if (isNamespaceOwnerActor(actorId, namespace)) {
      return { shareableAccessIds: [], hasShareableScopeAccess: true };
    }

    const ids = new Set<string>();
    const readMode = getSpv2MigrationRuntimeConfig().readMode;

    const ownedRows = await db.findMany({
      model: resource,
      where: [{ field: "createdBy", operator: "eq", value: actorId }],
      namespace,
    });
    for (const row of ownedRows) {
      if (typeof row.id === "string") {
        ids.add(row.id);
      }
    }

    if (readMode !== "v2") {
      const actorPrincipal = canonicalizePrincipalFromLegacyUserId(actorId);
      const legacySubjects = new Set<string>([actorId, actorPrincipal]);
      for (const legacySubject of legacySubjects) {
        try {
          const permissionRows = await db.findMany({
            model: getPermissionsTable(resource),
            where: [{ field: "userId", operator: "eq", value: legacySubject }],
            namespace,
          });
          for (const row of permissionRows) {
            if (typeof row.resourceId === "string") {
              ids.add(row.resourceId);
            }
          }
        } catch {
          // Legacy table may not exist in SPV2-only deployments.
        }
      }
    }

    if (readMode !== "v1") {
      const principals = await resolveActorPrincipals(namespace, actorId, cache, db);
      let hasScopeGrant = false;
      for (const principalId of principals) {
        const permissionRows = await db.findMany({
          model: globalPermissionsTable,
          where: [
            { field: "resourceType", operator: "eq", value: resource },
            { field: "resourceNs", operator: "eq", value: namespace },
            { field: "principalId", operator: "eq", value: principalId },
          ],
          namespace,
        });
        for (const row of permissionRows) {
          const grant = row as Record<string, unknown>;
          if (!isGrantActive(grant)) {
            continue;
          }
          if (grant.resourceId === null || grant.grantKind === "scope") {
            hasScopeGrant = true;
            continue;
          }
          if (typeof grant.resourceId === "string") {
            ids.add(grant.resourceId);
          }
        }
      }

      if (hasScopeGrant) {
        return {
          shareableAccessIds: [...ids].sort((a, b) => a.localeCompare(b)),
          hasShareableScopeAccess: true,
        };
      }
    }

    return {
      shareableAccessIds: [...ids].sort((a, b) => a.localeCompare(b)),
    };
  };

  const mergeFilters = (
    existingFilters: Record<string, unknown> | undefined,
    nextFilter: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (!existingFilters || Object.keys(existingFilters).length === 0) {
      return nextFilter;
    }
    if (
      Array.isArray(existingFilters.$and) &&
      Object.keys(existingFilters).length === 1
    ) {
      return {
        $and: [...(existingFilters.$and as Record<string, unknown>[]), nextFilter],
      };
    }
    return {
      $and: [existingFilters, nextFilter],
    };
  };

  const isGrantActive = (row: Record<string, unknown>): boolean =>
    row.revokedAt === undefined || row.revokedAt === null;

  const normalizePermissionGrantRow = (
    row: Record<string, unknown>,
  ): Record<string, unknown> => ({
    ...row,
    resourceType: row.resourceType ?? row.resource_type,
    resourceNs: row.resourceNs ?? row.resource_ns,
    resourceId: row.resourceId ?? row.resource_id,
    principalId: row.principalId ?? row.principal_id,
    grantKind: row.grantKind ?? row.grant_kind,
    sourceRef: row.sourceRef ?? row.source_ref,
    grantedBy: row.grantedBy ?? row.granted_by,
    grantedAt: row.grantedAt ?? row.granted_at,
    revokedAt: row.revokedAt ?? row.revoked_at,
    resourceRegion: row.resourceRegion ?? row.resource_region,
  });

  const resolveActorPrincipals = async (
    namespace: string,
    actorId: string,
    cache: RequestPrincipalResolutions,
    principalDb: Adapter | undefined = db,
  ): Promise<string[]> => {
    if (!principalDb) {
      return [];
    }
    const db = principalDb;
    const key = JSON.stringify([namespace, actorId]);
    const cached = cache.get(key);
    if (cached) return cached;

    const resolution = resolveEffectivePrincipals({
      namespace,
      actorId,
      store: {
        getDirectMemberships: async ({ namespace: actorNamespace, actorId: actor }) => {
          const rows = await db.findMany({
            model: principalMembershipsTable,
            where: [{ field: "actorId", operator: "eq", value: actor }],
            namespace: actorNamespace,
          });
          return rows
            .filter((row) => isGrantActive(row as Record<string, unknown>))
            .map((row) => (typeof row.principalId === "string" ? row.principalId : ""))
            .filter((principalId) => principalId.length > 0);
        },
        getHierarchyParents: async ({ namespace: actorNamespace, principalIds }) => {
          const edges: Array<{ principalId: string; parentPrincipalId: string }> = [];
          for (const principalId of principalIds) {
            const rows = await db.findMany({
              model: principalHierarchyTable,
              where: [{ field: "principalId", operator: "eq", value: principalId }],
              namespace: actorNamespace,
            });
            for (const row of rows) {
              const candidate = row as Record<string, unknown>;
              if (!isGrantActive(candidate)) {
                continue;
              }
              if (
                typeof candidate.principalId === "string" &&
                typeof candidate.parentPrincipalId === "string"
              ) {
                edges.push({
                  principalId: candidate.principalId,
                  parentPrincipalId: candidate.parentPrincipalId,
                });
              }
            }
          }
          return edges;
        },
      },
    }).then(({ effectivePrincipals }) => effectivePrincipals);
    cache.set(key, resolution);
    return resolution;
  };

  const resolveSharedWithMeNamespaceAccess = async (
    resource: string,
    namespace: string,
    actorId: string | undefined,
    metadata: QueryEnvelopeMetadata | undefined,
    cache: RequestPrincipalResolutions,
  ): Promise<Map<string, { scope: boolean; recordIds: Set<string> }>> => {
    const access = new Map<string, { scope: boolean; recordIds: Set<string> }>();
    if (!db || !actorId) {
      return access;
    }

    const namespaceFilterSet =
      Array.isArray(metadata?.namespaceFilter) && metadata.namespaceFilter.length > 0
        ? new Set(metadata.namespaceFilter.filter((value) => typeof value === "string"))
        : undefined;

    const principals = await resolveActorPrincipals(namespace, actorId, cache);
    const readPermissionRows = async (
      principalId: string,
    ): Promise<Record<string, unknown>[]> => {
      const directoryRows = await queryDatafnPermissionGrants({
        principalId,
        resourceType: resource,
      }, multiRegionRuntime);
      const rows: Record<string, unknown>[] = directoryRows
        .filter((grant) => grant.resourceRegion === multiRegionRuntime?.regionId)
        .map((grant) => ({
          id: grant.id,
          resourceType: grant.resourceType,
          resourceNs: grant.resourceNs,
          resourceId: grant.resourceId,
          principalId: grant.principalId,
          level: grant.level,
          grantKind: grant.grantKind,
          sourceRef: grant.sourceRef,
          grantedBy: grant.grantedBy,
          grantedAt: grant.grantedAt,
          revokedAt: grant.revokedAt,
          resourceRegion: grant.resourceRegion,
        }));
      if (rows.length > 0) {
        return rows;
      }
      try {
        rows.push(
          ...(
            await db.internal.findMany(globalPermissionsTable, [
              { field: "resourceType", op: "eq", value: resource },
              { field: "principalId", op: "eq", value: principalId },
            ])
          ).map((row) => normalizePermissionGrantRow(row)),
        );
      } catch {
      }
      try {
        rows.push(
          ...(
            await db.internal.findMany(globalPermissionsTable, [
              { field: "resource_type", op: "eq", value: resource },
              { field: "principal_id", op: "eq", value: principalId },
            ])
          ).map((row) => normalizePermissionGrantRow(row)),
        );
      } catch {
      }
      const permissionDb = crossNamespaceDb ?? db;
      const candidateNamespaces = namespaceFilterSet ?? new Set([namespace]);
      for (const sourceNamespace of candidateNamespaces) {
        rows.push(
          ...(
            await permissionDb.findMany({
              model: globalPermissionsTable,
              where: [
                { field: "resourceType", operator: "eq", value: resource },
                { field: "principalId", operator: "eq", value: principalId },
                { field: "resourceNs", operator: "eq", value: sourceNamespace },
              ],
              namespace: sourceNamespace,
            })
          ).map((row) => normalizePermissionGrantRow(row as Record<string, unknown>)),
        );
      }
      return multiRegionRuntime
        ? rows.filter(
            (row) =>
              row.resourceRegion === undefined ||
              row.resourceRegion === null ||
              row.resourceRegion === multiRegionRuntime.regionId,
          )
        : rows;
    };
    const seenGrantIds = new Set<string>();
    for (const principalId of principals) {
      const rows = await readPermissionRows(principalId);

      for (const row of rows) {
        const grant = row as Record<string, unknown>;
        if (
          typeof grant.__ns === "string" &&
          typeof grant.resourceNs === "string" &&
          grant.__ns !== grant.resourceNs
        ) {
          continue;
        }
        const grantId =
          typeof grant.id === "string"
            ? grant.id
            : `${String(grant.resourceType)}:${String(grant.resourceNs)}:${String(grant.resourceId ?? "*")}:${String(grant.principalId)}`;
        if (seenGrantIds.has(grantId)) {
          continue;
        }
        seenGrantIds.add(grantId);
        if (!isGrantActive(grant)) {
          continue;
        }
        if (typeof grant.resourceNs !== "string" || grant.resourceNs.length === 0) {
          continue;
        }
        if (namespaceFilterSet && !namespaceFilterSet.has(grant.resourceNs)) {
          continue;
        }

        const entry = access.get(grant.resourceNs) ?? {
          scope: false,
          recordIds: new Set<string>(),
        };
        const grantKind =
          typeof grant.grantKind === "string" ? grant.grantKind : "record";
        const isScopeGrant = grantKind === "scope" || grant.resourceId === null;
        if (isScopeGrant) {
          entry.scope = true;
        } else if (typeof grant.resourceId === "string") {
          entry.recordIds.add(grant.resourceId);
        }
        access.set(grant.resourceNs, entry);
      }
    }

    return access;
  };

  const executeSharedWithMeQuery = async (
    query: Record<string, unknown>,
    metadata: QueryEnvelopeMetadata | undefined,
    namespace: string,
    actorId: string | undefined,
    timer: ExecutionTimer | null | undefined,
    cache: RequestPrincipalResolutions,
    kvReadIds?: ReadonlySet<string>,
  ): Promise<unknown> => {
    if (query.groupBy) {
      return { groups: [], nextCursor: null };
    }
    const namespaceAccess = await resolveSharedWithMeNamespaceAccess(
      String(query.resource),
      namespace,
      actorId,
      metadata,
      cache,
    );

    if (namespaceAccess.size === 0) {
      return {
        data: [],
        nextCursor: null,
        ...(query.count === true ? { count: 0 } : {}),
      };
    }

    const perNamespaceRows: Array<{ namespace: string; data: Record<string, unknown>[] }> = [];
    const namespaces = Array.from(namespaceAccess.keys()).sort((a, b) => a.localeCompare(b));

    for (const sourceNamespace of namespaces) {
      const access = namespaceAccess.get(sourceNamespace);
      if (!access) {
        continue;
      }
      if (!access.scope && access.recordIds.size === 0) {
        continue;
      }

      const existingFilters =
        query.filters &&
        typeof query.filters === "object" &&
        !Array.isArray(query.filters)
          ? (query.filters as Record<string, unknown>)
          : undefined;

      const idFilter =
        access.scope
          ? undefined
          : { id: { $in: Array.from(access.recordIds).sort((a, b) => a.localeCompare(b)) } };
      const queryWithScopeFilters = {
        ...query,
        ...(idFilter ? { filters: mergeFilters(existingFilters, idFilter) } : {}),
        metadata: {
          ...(metadata ?? {}),
          accessMode: "sharedWithMe",
          namespaceFilter: undefined,
          shareableAccessIds: undefined,
        } satisfies QueryEnvelopeMetadata,
      };

      const queryWithAutoFilters = injectCapabilityAutoFilters(
        queryWithScopeFilters as any,
        validatedSchema,
      );
      const result = await executeSingleQuery(
        queryWithAutoFilters as unknown as Record<string, unknown>,
        validatedSchema,
        scopeKvReads(db as Adapter, kvReadIds),
        sourceNamespace,
        actorId,
        searchProvider,
        logger,
        timer,
        multiRegionRuntime,
        // Timezone "user" means the viewer's timezone history, not the owner's.
        { timezoneNamespace: namespace, allowUnknownResources: handlerOpts?.allowUnknownResources === true },
      );
      if (
        result &&
        typeof result === "object" &&
        "data" in (result as Record<string, unknown>) &&
        Array.isArray((result as Record<string, unknown>).data)
      ) {
        perNamespaceRows.push({
          namespace: sourceNamespace,
          data: (result as { data: Record<string, unknown>[] }).data,
        });
      }
    }

    return mergeSharedWithMeRows(perNamespaceRows, query as any);
  };

  const listPermissionsForInspection = async (
    resource: string,
    recordId: string,
    namespace: string,
    exactId: boolean,
  ): Promise<Record<string, unknown>[]> => {
    if (!db) {
      return [];
    }

    const grantKindOrder: Record<string, number> = {
      record: 0,
      scope: 1,
      relation_inherited: 2,
    };

    const globalRows = await db.findMany({
      model: globalPermissionsTable,
      where: [
        { field: "resourceType", operator: "eq", value: resource },
        { field: "resourceNs", operator: "eq", value: namespace },
      ],
      namespace,
    });
    const activeGlobalRows = globalRows
      .map((row) => row as Record<string, unknown>)
      .filter((row) => isGrantActive(row))
      .filter(
        (row) =>
          row.resourceId === null ||
          row.resourceId === recordId ||
          row.grantKind === "scope",
      );

    const normalizedGlobalRows = activeGlobalRows.map((row) => {
      const principalId =
        typeof row.principalId === "string"
          ? row.principalId
          : typeof row.userId === "string"
            ? row.userId
            : "";
      const grantKind =
        typeof row.grantKind === "string"
          ? row.grantKind
          : row.resourceId === null
            ? "scope"
            : "record";
      return {
        principalId,
        userId: principalId,
        level: row.level,
        grantKind,
        sourceRef: row.sourceRef ?? null,
        grantedBy: row.grantedBy ?? null,
        grantedAt: row.grantedAt ?? null,
      } as Record<string, unknown>;
    });

    const outputRows =
      normalizedGlobalRows.length > 0
        ? normalizedGlobalRows
        : (
            await db.findMany({
              model: getPermissionsTable(resource),
              where: [{ field: "resourceId", operator: "eq", value: recordId }],
              namespace,
            })
          ).filter((row) => !exactId || row.resourceId === recordId).map((row) => {
            const principalId =
              typeof row.userId === "string"
                ? row.userId
                : typeof row.principalId === "string"
                  ? row.principalId
                  : "";
            return {
              principalId,
              userId: principalId,
              level: row.level,
              grantKind: "record",
              sourceRef: null,
              grantedBy: row.grantedBy ?? null,
              grantedAt: row.grantedAt ?? null,
            } as Record<string, unknown>;
          });

    return outputRows.sort((a, b) => {
      const aGrant = typeof a.grantKind === "string" ? a.grantKind : "";
      const bGrant = typeof b.grantKind === "string" ? b.grantKind : "";
      const grantCompare =
        (grantKindOrder[aGrant] ?? Number.MAX_SAFE_INTEGER) -
        (grantKindOrder[bGrant] ?? Number.MAX_SAFE_INTEGER);
      if (grantCompare !== 0) {
        return grantCompare;
      }
      const principalCompare = String(a.principalId ?? "").localeCompare(
        String(b.principalId ?? ""),
      );
      if (principalCompare !== 0) {
        return principalCompare;
      }
      return String(a.level ?? "").localeCompare(String(b.level ?? ""));
    });
  };

    return async (
      req: Request,
      ctx?: { parsedBody?: unknown },
      options?: {
        postWriteReadProbe?: PostWriteReadProbe;
        kvAccess?: KvKeyAccess;
        queryKvAccess?: (KvKeyAccess | undefined)[];
      },
    ): Promise<Response> => {
      const startTime = Date.now();
      let resource: string | undefined;
      const timer = timingEmitter ? new ExecutionTimer() : null;
      // SRV-006: Per-query durations (populated inside if(db) block)
      const queryDurations: number[] = [];

      try {
        timer?.startPhase("validate");
        // Get body from context (pre-parsed by withAuth) or parse from request
        const parseResult = await getBodyFromContext(req, ctx);
        if (!parseResult.ok) {
          return errorResponse(parseResult.error);
        }
        const body = parseResult.data;

        // Check if it's object or array
        if (typeof body !== "object" || body === null) {
          return errorResponse({
            code: "DFQL_INVALID",
            message: "Invalid DFQL: expected object or array",
            details: { path: "$" },
          });
        }

        const q = body as Record<string, unknown>;
        resource = typeof q.resource === "string" ? q.resource : undefined;

        const combined = Array.isArray(body);
        const hookCtx = { plugins, schema: validatedSchema, context: ctx };
        const transformedReads: unknown[] = [];
        for (const read of combined ? body : [body]) {
          const beforeHookResult = await (combined
            ? withQueryRuleBody(ctx, read, () => runBeforeQuery(read, hookCtx, plugins))
            : runBeforeQuery(read, hookCtx, plugins));
          if (!beforeHookResult.ok) {
            return errorResponse(
              beforeHookResult.error as any,
              beforeHookResult.error.code === "FORBIDDEN" ? 403 : 400,
            );
          }
          if (combined && Array.isArray(beforeHookResult.query)) {
            return errorResponse({
              code: "DFQL_INVALID",
              message: "Invalid DFQL: a combined request requires one query object per read",
              details: { path: `[${transformedReads.length}]` },
            });
          }
          transformedReads.push(beforeHookResult.query);
        }
        const transformedBody = combined ? transformedReads : transformedReads[0];

        // Validate queries against schema using validation module
        const validationResult = validateQueryBody(transformedBody, schemaIndex, {
          maxLimit,
          hasSearchProvider: !!searchProvider || !!handlerOpts?.hasSearchProviderFallback,
          maxSelectTokens: handlerOpts?.maxSelectTokens,
          maxFilterKeysPerLevel: handlerOpts?.maxFilterKeysPerLevel,
          maxSortFields: handlerOpts?.maxSortFields,
          maxAggregations: handlerOpts?.maxAggregations,
          debug: handlerOpts?.debug,
        });
        if (!validationResult.ok) {
          // VAL-009: In production (debug: false), strip field/schema details from messages
          const debug = handlerOpts?.debug ?? false;
          const message = debug ? validationResult.error.message : "Validation error";
          return errorResponse({
            code: validationResult.error.code,
            message,
            details: { path: validationResult.error.path, ...(validationResult.error.details || {}) },
          });
        }

        const { isBatch, queries: transformedQueries } = validationResult.result;
        const kvAccessAt = (index: number) =>
          options?.queryKvAccess ? options.queryKvAccess[index] : options?.kvAccess;

        const applyResultHooks = async (results: unknown[]): Promise<unknown> => {
          if (!combined) {
            return runAfterQuery(transformedBody, isBatch ? results : results[0], { schema: validatedSchema }, plugins);
          }
          if (results.length === 0) return results;
          const hookedResults: unknown[] = [];
          for (const [index, read] of transformedQueries.entries()) {
            hookedResults.push(await withQueryRuleBody(ctx, read, () =>
              runAfterQuery(read, results[index], { schema: validatedSchema, context: ctx }, plugins, logger),
            ));
          }
          return runAfterQuery(
            transformedQueries, hookedResults, { schema: validatedSchema, context: ctx }, plugins, logger, "afterQueryList",
          );
        };

        // PHASE_11: Enforce read permissions for each query (VAL-001: deny-by-default)
        for (let i = 0; i < transformedQueries.length; i++) {
          const query = transformedQueries[i] as Record<string, unknown>;
          const kvAccess = kvAccessAt(i);
          if (kvAccess && query.search !== undefined) {
            return kvAccessDenied(isBatch ? `[${i}].search` : "search");
          }
          const metadata =
            query.metadata &&
            typeof query.metadata === "object" &&
            !Array.isArray(query.metadata)
              ? (query.metadata as QueryEnvelopeMetadata)
              : undefined;
          if (metadata?.accessMode !== undefined) {
            if (
              metadata.accessMode !== "namespace" &&
              metadata.accessMode !== "sharedWithMe"
            ) {
              return errorResponse(
                {
                  code: "DFQL_INVALID",
                  message:
                    "Invalid DFQL: metadata.accessMode must be one of [namespace, sharedWithMe]",
                  details: {
                    path: isBatch
                      ? `[${i}].metadata.accessMode`
                      : "metadata.accessMode",
                  },
                },
                400,
              );
            }
          }
          if (metadata?.namespaceFilter !== undefined) {
            if (!Array.isArray(metadata.namespaceFilter)) {
              return errorResponse(
                {
                  code: "DFQL_INVALID",
                  message: "Invalid DFQL: metadata.namespaceFilter must be array",
                  details: {
                    path: isBatch
                      ? `[${i}].metadata.namespaceFilter`
                      : "metadata.namespaceFilter",
                  },
                },
                400,
              );
            }
            if (metadata.accessMode !== "sharedWithMe") {
              return errorResponse(
                {
                  code: "DFQL_INVALID",
                  message:
                    'Invalid DFQL: metadata.namespaceFilter requires metadata.accessMode="sharedWithMe"',
                  details: {
                    path: isBatch
                      ? `[${i}].metadata.namespaceFilter`
                      : "metadata.namespaceFilter",
                  },
                },
                400,
              );
            }
            for (let idx = 0; idx < metadata.namespaceFilter.length; idx++) {
              const namespaceFilterValue = metadata.namespaceFilter[idx];
              if (
                typeof namespaceFilterValue !== "string" ||
                namespaceFilterValue.trim().length === 0
              ) {
                return errorResponse(
                  {
                    code: "DFQL_INVALID",
                    message:
                      "Invalid DFQL: metadata.namespaceFilter entries must be non-empty strings",
                    details: {
                      path: isBatch
                        ? `[${i}].metadata.namespaceFilter[${idx}]`
                        : `metadata.namespaceFilter[${idx}]`,
                    },
                  },
                  400,
                );
              }
            }
          }
          const authzQuery = typeof query.relation === "string" && typeof query.id === "string"
            ? { ...query, select: relationQuerySelectTokens(query.relation, query.select) }
            : query;
          const authzResult = validateQueryAuthz(authzQuery, validatedSchema, {
            allowUnknownResources: allowMissingResourcePolicy(handlerOpts?.allowUnknownResources, kvAccess, validatedSchema, query.resource),
            debug: handlerOpts?.debug,
          });
          if (!authzResult.ok) {
            return errorResponse({
              code: authzResult.code,
              message: authzResult.message,
              details: { path: isBatch ? `[${i}].${authzResult.path}` : authzResult.path },
            }, 403);
          }
        }

        // Execute queries
        if (db) {
          const namespace = await extractNamespace(ctx);
          recordExecutedQueries(options?.postWriteReadProbe, namespace, transformedQueries);
          const actorId = extractActorId ? await extractActorId(ctx) : undefined;
          // Membership and hierarchy are written by the host, outside this
          // handler, so a cache kept on the handler would survive revocation.
          // One cache per request still dedupes lookups inside a batch.
          const principalResolverCache: RequestPrincipalResolutions = new Map();
          // DATA-41: the query indexes read with revisions.
          const versionedIndexes = new Set<number>();

          timer?.startPhase("plan");
          // FIX-SRV-003: Bounded concurrency — queue excess queries instead of rejecting
          const concurrency = handlerOpts?.maxBatchQueryConcurrency ?? 20;
          const queryTasks = transformedQueries.map((q, queryIndex) => () => {
              const queryStart = Date.now();
              const query = q as Record<string, unknown>;
              const metadata =
                query.metadata &&
                typeof query.metadata === "object" &&
                !Array.isArray(query.metadata)
                  ? (query.metadata as QueryEnvelopeMetadata)
                  : undefined;
              const accessMode =
                metadata?.accessMode === "sharedWithMe" ? "sharedWithMe" : "namespace";
              const kvReadIds = kvAccessAt(queryIndex)?.readIds;
              if (query.operation === "getPermissions") {
                if (!canReadKv(kvReadIds, query.resource, query.id)) return Promise.resolve([]);
                return (async () => {
                  if (typeof query.id !== "string") {
                    throw new Error("Invalid DFQL: id must be string");
                  }
                  const resource = String(query.resource);
                  const exactId = kvReadIds !== undefined && isKvModel(resource);
                  // A key grant applies to the requested spelling, even when
                  // the allowlist also includes a collating alias.
                  const inspectionDb = exactId ? scopeKvReads(db, new Set([query.id])) : db;
                  const accessLevel = await resolveAccessLevel(
                    inspectionDb,
                    validatedSchema,
                    resource,
                    query.id,
                    actorId,
                    namespace,
                  );
                  if (accessLevel !== "owner") {
                    throw new Error("FORBIDDEN:getPermissions");
                  }
                  return listPermissionsForInspection(resource, query.id, namespace, exactId);
                })().then((result) => {
                  queryDurations.push(Date.now() - queryStart);
                  return result;
                });
              }

              if (accessMode === "sharedWithMe") {
                return executeSharedWithMeQuery(
                  query,
                  metadata,
                  namespace,
                  actorId,
                  timer,
                  principalResolverCache,
                  kvReadIds,
                ).then((result) => {
                  queryDurations.push(Date.now() - queryStart);
                  // DATA-41: shared rows come from other namespaces, whose
                  // revisions a client cannot pair with its own records, so
                  // they get none.
                  return withoutHiddenFieldsIfVersioned(validatedSchema, query, result);
                });
              }

              // Access fields are the server's to set: a client-supplied
              // hasShareableScopeAccess or shareableAccessIds must never
              // widen or replace the access filter.
              const {
                shareableAccessIds: _clientAccessIds,
                hasShareableScopeAccess: _clientScopeAccess,
                ...clientMetadata
              } = (metadata ?? {}) as QueryEnvelopeMetadata;
              const run = async (
                readDb: Adapter,
                projectRecords = true,
                accessDb: Adapter = readDb,
                cache: RequestPrincipalResolutions = principalResolverCache,
              ) => {
                const shareableAccess = await resolveShareableAccessIds(
                  String(query.resource),
                  namespace,
                  actorId,
                  cache,
                  accessDb,
                );
                const queryWithMetadata = {
                  ...query,
                  metadata: {
                    ...clientMetadata,
                    ...(shareableAccess ?? {}),
                  } satisfies QueryEnvelopeMetadata,
                };
                const queryWithAutoFilters = injectCapabilityAutoFilters(
                  queryWithMetadata as any,
                  validatedSchema,
                );
                return executeSingleQuery(
                  queryWithAutoFilters as unknown as Record<string, unknown>,
                  validatedSchema,
                  readDb,
                  namespace,
                  actorId,
                  searchProvider,
                  logger,
                  timer,
                  multiRegionRuntime,
                  { allowUnknownResources: handlerOpts?.allowUnknownResources === true, projectRecords },
                );
              };
              const versioned = { indexes: versionedIndexes, index: queryIndex };
              return executeWithRevisions(query, validatedSchema, scopeKvReads(db, kvReadIds), namespace, run, versioned).then((result) => {
                queryDurations.push(Date.now() - queryStart);
                return result;
              });
          });
          let results: unknown[];
          try {
            results = await runBounded(queryTasks, concurrency);
          } catch (error) {
            if (error instanceof Error && error.message === "FORBIDDEN:getPermissions") {
              return errorResponse({
                code: "FORBIDDEN",
                message: "Authorization denied",
                details: { path: "operation" },
              }, 403);
            }
            if (error instanceof Error && error.message === "Invalid DFQL: id must be string") {
              return errorResponse({
                code: "DFQL_INVALID",
                message: "Invalid DFQL: id must be string",
                details: { path: "id" },
              });
            }
            throw error;
          }

          timer?.startPhase("materialize");
          // DATA-41: a `$rev` belongs to the exact row it was certified with,
          // by the query (index) that certified it. What each query returned
          // is captured before the afterQuery hooks, which may change, add,
          // drop or reorder rows and results. Hook output is not modified.
          const ties = captureRevisionTies(transformedQueries, results, validatedSchema, versionedIndexes);

          const hookedResult = await applyResultHooks(results);

          // Serialize the result at its wire key so every serializer (toJSON)
          // sees the same key it would receive in the response. A
          // server `$rev` that cannot be tied back is removed from that wire
          // form, which is sent.
          const result = withTiedRevisionsOnly(hookedResult, isBatch, ties);
          if (timingEmitter && timer) {
            timingEmitter(timer.build("/datafn/query", resource, "query"));
          }

          return jsonResponse({ ok: true, result, rulesPerRead: true });
        } else {
          // Phase 01: Return empty results if no DB provided
          const results = transformedQueries.map((query) => query.groupBy || hasTemporalGrouping(query)
            ? { groups: [], nextCursor: null }
            : { data: [], nextCursor: null });
          const result = combined ? await applyResultHooks(results) : isBatch ? results : results[0];
          return jsonResponse({ ok: true, result, rulesPerRead: true });
        }
      } catch (error) {
        logger?.error("Query execution failed", { error: String(error), operation: "query" });
        return errorResponse({
            code: "INTERNAL",
            message: "Internal error",
            details: { path: "$" }
        });
      } finally {
          logRequest({
              timestamp: new Date().toISOString(),
              endpoint: "/datafn/query",
              resource: resource,
              operation: "query",
              duration_ms: Date.now() - startTime,
              // SRV-006: Include per-query timings when available
              ...(queryDurations.length > 0 ? { queryDurations } : {}),
          }, logger);
      }
    };}

/**
 * DATA-41: how the client reads one result slot (a query index), captured
 * before the afterQuery hooks. `versioned`: a query whose rows were read with
 * revisions (executeWithRevisions took its versioned path). `issuing`: any
 * other read of rows of resources that issue revisions, which therefore
 * cannot declare `$rev` (a plain or relation read, a shared-with-me read, a
 * permission listing). `application`: a read of rows that may declare `$rev`
 * as their own field (a resource that issues no revisions, an unknown
 * resource, or a relation reaching one). `own` holds the rows (canonical) the
 * query returned with a `$rev`, and `ids` their ids (as JSON).
 */
interface SlotTie {
  kind: "versioned" | "issuing" | "application";
  own: Set<string>;
  ids: Set<string>;
}

/** Where a row object with a `$rev` came from: its query index, slot kind and canonical form then. */
interface RowOrigin {
  index: number;
  application: boolean;
  canonical: string;
}

/**
 * DATA-41: what each query of a batch returned before the afterQuery hooks,
 * so a `$rev` after them is tied to the query it came from rather than to the
 * result slot a hook moved it to, or to a value it happens to equal.
 */
interface RevisionTies {
  /** Each query's slot, by query index. */
  slots: SlotTie[];
  /** The provenance of each row object that had a `$rev`, by identity. */
  origins: WeakMap<object, RowOrigin>;
  /** The rows (canonical) the `application` slots returned with their own `$rev`. */
  application: Set<string>;
  /** The `[id, $rev]` pairs (as JSON) the `versioned` slots certified. */
  certified: Set<string>;
}

/** The `[id, $rev]` pair of a wire row, as JSON. */
function revisionPair(row: Record<string, unknown>): string {
  return JSON.stringify([row.id ?? null, row[REVISION_FIELD] ?? null]);
}

/** The top-level rows of a query result (its `data` entries that are objects). */
function resultRows(value: unknown): Array<Record<string, unknown> | undefined> {
  const rows = value !== null && typeof value === "object" ? (value as { data?: unknown }).data : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => (row !== null && typeof row === "object" ? (row as Record<string, unknown>) : undefined));
}

/** The top-level rows of a query result that carry a `$rev`. */
function rowsWithRevision(value: unknown): Array<Record<string, unknown>> {
  return resultRows(value).filter((row): row is Record<string, unknown> => row !== undefined && REVISION_FIELD in row);
}

/** Whether every resource the rows of `query` belong to issues revisions. */
function readsIssuingRows(query: Record<string, unknown>, schema: DatafnSchema): boolean {
  if (typeof query.resource !== "string") return false;
  if (query.relation === undefined) return issuesRevisions(schema, query.resource);
  if (typeof query.relation !== "string") return false;
  const match = findRelationMatch(schema as any, query.resource, query.relation);
  if (!match) return false;
  return endpointList(relationTargetEndpoint(match.relation, match.direction))
    .every((target) => issuesRevisions(schema, target));
}

function slotKind(query: Record<string, unknown>, versioned: boolean, schema: DatafnSchema): SlotTie["kind"] {
  if (versioned) return "versioned";
  return readsIssuingRows(query, schema) ? "issuing" : "application";
}

/**
 * Captures `results` (by query index, before the afterQuery hooks), with the
 * query indexes read with revisions (`versioned`); undefined when none was.
 */
function captureRevisionTies(
  queries: readonly unknown[],
  results: readonly unknown[],
  schema: DatafnSchema,
  versioned: ReadonlySet<number>,
): RevisionTies | undefined {
  if (versioned.size === 0) return undefined;
  const ties: RevisionTies = { slots: [], origins: new WeakMap(), application: new Set(), certified: new Set() };
  queries.forEach((q, index) => {
    const kind = slotKind(q as Record<string, unknown>, versioned.has(index), schema);
    const slot: SlotTie = { kind, own: new Set(), ids: new Set() };
    ties.slots.push(slot);
    const application = kind === "application";
    for (const row of rowsWithRevision(results[index])) {
      const canonical = canonicalRow(row);
      const wire = JSON.parse(canonical) as Record<string, unknown>;
      slot.own.add(canonical);
      slot.ids.add(JSON.stringify(wire.id ?? null));
      if (application) ties.application.add(canonical);
      if (kind === "versioned") ties.certified.add(revisionPair(wire));
      if (!ties.origins.has(row)) ties.origins.set(row, { index, application, canonical });
    }
  });
  return ties;
}

/**
 * DATA-41: with a versioned query in the request (`ties`), serialize
 * `{ ok: true, result }` once and remove each `$rev` that cannot be tied back
 * to where it came from (keepsRevision). A result entry is read as the slot of
 * the query with its index; a batch result a hook reshaped (no longer an
 * array) or extended has entries no query answers. A wire row's provenance is
 * the hook output's row object at the same position, when that object was
 * captured and still serializes to the wire row. Only the rows of `data`
 * arrays are checked; nested values are left as they are. The returned value
 * is plain JSON, so the response re-serializes it byte-identically.
 */
function withTiedRevisionsOnly(result: unknown, isBatch: boolean, ties: RevisionTies | undefined): unknown {
  if (!ties) return result;
  const wire = JSON.parse(JSON.stringify({ ok: true, result })) as { result?: unknown };
  const slotted = !isBatch || Array.isArray(wire.result);
  const entries = isBatch && Array.isArray(wire.result) ? wire.result : [wire.result];
  const liveEntries: unknown[] = isBatch && Array.isArray(result) ? result : [result];
  entries.forEach((entry, index) => {
    const slot = slotted ? ties.slots[index] : undefined;
    const live = resultRows(liveEntries[index]);
    resultRows(entry).forEach((row, position) => {
      if (!row || !(REVISION_FIELD in row)) return;
      const canonical = canonicalRow(row);
      const origin = originOf(live[position], canonical, ties);
      if (!keepsRevision({ row, canonical, origin }, slot, ties)) delete row[REVISION_FIELD];
    });
  });
  return wire.result;
}

/**
 * The captured provenance of hook output row `live`, if it serializes to the
 * wire row `canonical`. A row whose serializer throws when serialized on its
 * own (its toJSON at the root key) has no provenance.
 */
function originOf(live: Record<string, unknown> | undefined, canonical: string, ties: RevisionTies): RowOrigin | undefined {
  const origin = live ? ties.origins.get(live) : undefined;
  if (!origin) return undefined;
  try {
    return canonicalRow(live as Record<string, unknown>) === canonical ? origin : undefined;
  } catch {
    return undefined;
  }
}

/** A wire row with a `$rev`: the row, its canonical form and its provenance. */
interface WireRow {
  row: Record<string, unknown>;
  canonical: string;
  origin: RowOrigin | undefined;
}

/**
 * DATA-41: whether a wire row keeps its `$rev` in `slot` (undefined for an
 * entry no query answers).
 *
 * - A row from an `application` slot (by identity) keeps it anywhere, edited
 *   or not: it is the row's declared field.
 * - Any other row with provenance (a certified row) keeps it only unchanged,
 *   in a revision-bearing slot whose own query returned that exact row: the
 *   versioned slot that certified it, or another query that certified the
 *   same row. Moved to another query index, into an `application` slot or
 *   where no query answers, or edited in place, it loses it.
 * - A row without provenance (a copy a hook made): see keepsCopiedRevision.
 */
function keepsRevision(wire: WireRow, slot: SlotTie | undefined, ties: RevisionTies): boolean {
  const { canonical, origin } = wire;
  if (origin?.application) return true;
  if (origin) return slot !== undefined && slot.kind !== "application" && canonical === origin.canonical && slot.own.has(canonical);
  return keepsCopiedRevision(wire, slot, ties);
}

/**
 * DATA-41: whether a hook's copy of a row (no provenance) keeps its `$rev`.
 *
 * - In a versioned slot a copy keeps it if it equals a row the slot's own
 *   query certified, or if it equals an `application` row whose `[id, $rev]`
 *   no versioned query certified (a declared `$rev` that cannot be a server
 *   one). A copy equal to an `application` row whose pair collides with a
 *   certified pair loses it, as does an edited copy: values cannot tell either
 *   from a certified row a hook rewrote, and keeping it could pair a record
 *   with a revision that slot's query never certified. An `application` row
 *   object itself keeps it by identity (see keepsRevision).
 * - In an issuing slot, or where no query answers, it keeps it only if it
 *   equals a row an `application` slot returned with its declared `$rev` (an
 *   issuing query returns no `$rev` of its own).
 * - In an `application` slot the `$rev` is the row's declared field and is
 *   kept, edited or not, unless it is a server `$rev` moved into a foreign
 *   slot: its `[id, $rev]` is a pair a versioned query certified, its id is
 *   none of the ids the slot's own query returned with a `$rev`, and it is not
 *   an unchanged copy of an `application` row.
 */
function keepsCopiedRevision({ row, canonical }: WireRow, slot: SlotTie | undefined, ties: RevisionTies): boolean {
  if (slot?.kind === "versioned") {
    return slot.own.has(canonical) || (ties.application.has(canonical) && !ties.certified.has(revisionPair(row)));
  }
  if (slot?.kind !== "application") return slot?.own.has(canonical) === true || ties.application.has(canonical);
  return ties.application.has(canonical)
    || !ties.certified.has(revisionPair(row))
    || slot.ids.has(JSON.stringify(row.id ?? null));
}
