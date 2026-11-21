/**
 * DFN-03: access rules for /datafn/search and server.search(). Search must
 * return no more than a query would: resources without a read policy are
 * skipped (deny-by-default), private shareable records in the caller's own
 * namespace need the caller's access, only readable fields are searched, and
 * returned rows are projected through the read policy.
 */
import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../core-types.js";
import {
  isNamespaceOwnerActor,
  isPrivateShareableResource,
  type AuthzOptions,
} from "../../validation/authz.js";
import { ReadPolicy } from "../read-policy-results.js";
import { createAuthResolverCache } from "../auth/cache.js";
import { canonicalizeActorPrincipal, resolveEffectivePrincipals } from "../auth/principal-resolver.js";
import {
  canonicalizePrincipalFromLegacyUserId,
  getLegacyPermissionsTable,
  getSpv2MigrationRuntimeConfig,
} from "../migration/spv2.js";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";

type Row = Record<string, unknown>;

export interface SearchAccess {
  canSearchResource(resource: string): boolean;
  /** Fields of `resource` the caller may read, among `fields`. */
  readableFields(resource: string, fields: string[]): string[];
  /** True when every field in `fields` is readable for `resource`. */
  allReadable(resource: string, fields: readonly string[]): boolean;
  visibleOwnRows(resource: string, rows: Row[]): Promise<Row[]>;
  project(resource: string, row: Row): Row;
}

const isActive = (row: Row): boolean => row.revokedAt === undefined || row.revokedAt === null;
const LEVELS = new Set(["viewer", "editor", "owner"]);
/** A grant row with a valid share level, as the access resolvers require. */
const hasValidLevel = (row: Row): boolean => typeof row.level === "string" && LEVELS.has(row.level);

export function createSearchAccess(input: {
  schema: DatafnSchema;
  db: Adapter;
  namespace: string;
  actorId: string | undefined;
  readPolicy?: AuthzOptions;
  /** False when the caller applies record visibility itself (query.search). */
  recordVisibility?: boolean;
}): SearchAccess {
  const { db, schema, namespace, actorId } = input;
  const policy = new ReadPolicy(schema, input.readPolicy);
  const owner = isNamespaceOwnerActor(actorId, namespace);
  let principals: Promise<string[]> | undefined;

  const actorPrincipals = (): Promise<string[]> => {
    principals ??= (async () => {
      if (!actorId) return [];
      const result = await resolveEffectivePrincipals({
        namespace,
        actorId,
        cache: createAuthResolverCache(),
        store: {
          getDirectMemberships: async ({ namespace: actorNamespace, actorId: actor }) => {
            const rows = (await db.findMany({
              model: PRINCIPAL_MEMBERSHIPS_TABLE,
              where: [{ field: "actorId", operator: "eq", value: actor }],
              namespace: actorNamespace,
            })) as Row[];
            return rows
              .filter(isActive)
              .map((row) => (typeof row.principalId === "string" ? row.principalId : ""))
              .filter((principalId) => principalId.length > 0);
          },
          getHierarchyParents: async ({ namespace: actorNamespace, principalIds }) => {
            const edges: Array<{ principalId: string; parentPrincipalId: string }> = [];
            for (const principalId of principalIds) {
              const rows = (await db.findMany({
                model: PRINCIPAL_HIERARCHY_TABLE,
                where: [{ field: "principalId", operator: "eq", value: principalId }],
                namespace: actorNamespace,
              })) as Row[];
              for (const row of rows) {
                if (!isActive(row)) continue;
                if (typeof row.principalId === "string" && typeof row.parentPrincipalId === "string") {
                  edges.push({ principalId: row.principalId, parentPrincipalId: row.parentPrincipalId });
                }
              }
            }
            return edges;
          },
        },
      });
      return result.effectivePrincipals;
    })();
    return principals;
  };

  /**
   * The ids among `ids` the actor can read: owned rows (createdBy), plus
   * record and scope grants, resolved once per call for the whole batch the
   * same way the query path's shareable access filter does.
   */
  const accessibleIds = async (resource: string, rows: Row[]): Promise<Set<string> | "all"> => {
    const ids = new Set<string>();
    const pending: string[] = [];
    const actorPrincipal = canonicalizeActorPrincipal(actorId!);
    for (const row of rows) {
      const id = row.id;
      if (typeof id !== "string") continue;
      const createdBy = typeof row.createdBy === "string" ? row.createdBy : undefined;
      if (createdBy && (createdBy === actorId || canonicalizeActorPrincipal(createdBy) === actorPrincipal)) {
        ids.add(id);
      } else {
        pending.push(id);
      }
    }
    if (pending.length === 0) return ids;

    const readMode = getSpv2MigrationRuntimeConfig().readMode;
    if (readMode !== "v2") {
      // Same rules as resolveAccessLevelFromLegacyV1: active rows of the
      // per-resource legacy table, for the actor or its canonical principal;
      // a row without resourceId grants the whole resource.
      const subjects = new Set([actorId!, canonicalizePrincipalFromLegacyUserId(actorId!)]);
      let legacy: Row[] = [];
      try {
        legacy = (await db.findMany({ model: getLegacyPermissionsTable(resource), where: [], namespace })) as Row[];
      } catch {
        // The legacy table may not exist in SPV2-only deployments.
      }
      for (const row of legacy) {
        if (!isActive(row) || !hasValidLevel(row) || typeof row.userId !== "string" || !subjects.has(row.userId)) continue;
        if (row.resourceId === null || row.resourceId === undefined) return "all";
        if (typeof row.resourceId === "string") ids.add(row.resourceId);
      }
    }
    if (readMode !== "v1") {
      for (const principalId of await actorPrincipals()) {
        const grants = (await db.findMany({
          model: GLOBAL_PERMISSIONS_TABLE,
          where: [
            { field: "resourceType", operator: "eq", value: resource },
            { field: "resourceNs", operator: "eq", value: namespace },
            { field: "principalId", operator: "eq", value: principalId },
          ],
          namespace,
        })) as Row[];
        for (const grant of grants) {
          if (!isActive(grant) || !hasValidLevel(grant)) continue;
          if (grant.resourceId === null || grant.grantKind === "scope") return "all";
          if (typeof grant.resourceId === "string") ids.add(grant.resourceId);
        }
      }
    }
    return ids;
  };

  return {
    canSearchResource: (resource) => policy.canRead(resource),
    readableFields: (resource, fields) => fields.filter((field) => policy.canReadField(resource, field)),
    allReadable: (resource, fields) => fields.every((field) => policy.canReadField(resource, field)),
    async visibleOwnRows(resource, rows) {
      if (input.recordVisibility === false) return rows;
      if (owner || !isPrivateShareableResource(schema, resource)) return rows;
      if (!actorId) return [];
      const allowed = await accessibleIds(resource, rows);
      if (allowed === "all") return rows;
      return rows.filter((row) => typeof row.id === "string" && allowed.has(row.id));
    },
    project: (resource, row) => policy.redact(resource, row),
  };
}
