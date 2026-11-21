/**
 * Server-side authorization enforcement based on permissions policy.
 * Enforces read/write field policies and rejects unauthorized access with FORBIDDEN.
 */

import type {
  DatafnDefaultPermissionsFieldMode,
  DatafnDefaultPermissionsPolicy,
  DatafnSchema,
  DatafnResourceSchema,
  DatafnPermissionsPolicy
} from "../core-types.js";
import type { Adapter } from "@superfunctions/db";
import {
  endpointIncludes,
  endpointList,
  findRelationMatch,
  getCapabilityFields,
  getTemporalClauses,
  getTemporalGroupAliases,
  parseSortTerm,
  relationFkFieldForManyOne,
  relationTargetEndpoint,
  resolveCapabilities,
} from "@datafn/core";
import type { CapabilityEntry, ShareableCapability } from "@datafn/core";
import { canonicalizeActorPrincipal, resolveEffectivePrincipals } from "../execution/auth/principal-resolver.js";
import { resolveEffectiveLevel, type AccessGrant } from "../execution/auth/access-resolver.js";
import {
  getSpv2MigrationRuntimeConfig,
  resolveAccessLevelFromLegacyV1,
  resolveDualReadAccessDecision,
} from "../execution/migration/spv2.js";

/**
 * Error result for authorization failures
 */
export type AuthzError = {
  ok: false;
  code: "FORBIDDEN";
  message: string;
  path: string;
};

/**
 * Options for authorization validation
 */
export type AuthzOptions = {
  /** VAL-001: Allow queries/mutations on resources with no policy. Default: false (deny-by-default). */
  allowUnknownResources?: boolean;
  /** VAL-009: Debug mode — when false, strip field/schema details from error messages. Default: true. */
  debug?: boolean;
};

function isShareableCapability(entry: CapabilityEntry): entry is ShareableCapability {
  return typeof entry === "object" && entry !== null && "shareable" in entry;
}

function getCapabilityFieldSets(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
): {
  capabilityFields: Set<string>;
  readonlyCapabilityFields: Set<string>;
} {
  const resolvedCapabilities = resolveCapabilities(
    schema.capabilities as any,
    resource.capabilities as any,
  );
  const capabilityFieldDefs = getCapabilityFields(resolvedCapabilities as any);
  const capabilityFields = new Set<string>();
  const readonlyCapabilityFields = new Set<string>();

  for (const fieldDef of capabilityFieldDefs) {
    capabilityFields.add(fieldDef.name);
    if (fieldDef.readonly) {
      readonlyCapabilityFields.add(fieldDef.name);
    }
  }

  return { capabilityFields, readonlyCapabilityFields };
}

function getReadFields(policy: DatafnPermissionsPolicy | undefined): readonly string[] {
  return policy?.read?.fields || [];
}

function defaultPermissionModeEnabled(
  value: unknown,
): value is DatafnDefaultPermissionsFieldMode {
  return value === "allResourceFields";
}

function relationWriteModeEnabled(
  value: DatafnDefaultPermissionsPolicy,
): boolean {
  return typeof value === "object" && value.relationWrites === "all";
}

function resourceFieldNames(resource: DatafnResourceSchema): string[] {
  return [...new Set(["id", ...resource.fields.map((field) => field.name)])];
}

function relationWriteFields(schema: DatafnSchema, resourceName: string): string[] {
  const names = new Set<string>();
  for (const relation of schema.relations ?? []) {
    if (relation.relation && endpointIncludes(relation.from, resourceName)) {
      names.add(relation.relation);
    }
    if (relation.inverse && endpointIncludes(relation.to, resourceName)) {
      names.add(relation.inverse);
    }
  }
  return [...names];
}

function resolveDefaultPermissions(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
): DatafnPermissionsPolicy | undefined {
  if (resource.defaultPermissions === false) {
    return undefined;
  }

  const defaults = schema.defaultPermissions;
  if (!defaults) {
    return undefined;
  }

  const fields = resourceFieldNames(resource);
  const readDefault = typeof defaults === "string" ? defaults : defaults.read;
  const writeDefault = typeof defaults === "string" ? defaults : defaults.write;
  const readFields = defaultPermissionModeEnabled(readDefault) ? fields : undefined;
  const writeFields = defaultPermissionModeEnabled(writeDefault)
    ? fields.concat(
        relationWriteModeEnabled(defaults)
          ? relationWriteFields(schema, resource.name)
          : [],
      )
    : undefined;

  if (!readFields && !writeFields) {
    return undefined;
  }

  return {
    ...(readFields ? { read: { fields: readFields } } : {}),
    ...(writeFields ? { write: { fields: writeFields } } : {}),
  };
}

function resolvePermissions(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
): DatafnPermissionsPolicy | undefined {
  return resource.permissions ?? resolveDefaultPermissions(schema, resource);
}

function getResourceSchema(
  schema: DatafnSchema,
  resourceName: string,
): DatafnResourceSchema | undefined {
  return schema.resources.find((resource) => resource.name === resourceName);
}

function canReadField(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
  field: string,
): boolean {
  if (field === "id") {
    return true;
  }
  const { capabilityFields } = getCapabilityFieldSets(schema, resource);
  if (capabilityFields.has(field)) {
    return true;
  }
  return getReadFields(resolvePermissions(schema, resource)).includes(field);
}

/**
 * A relation of `resource` whose foreign key is stored on `resource` under
 * the relation's own name (e.g. a many-one `parent` with fkField "parent").
 */
function isForeignKeyNamedManyOne(schema: DatafnSchema, resource: string, name: string): boolean {
  const match = findRelationMatch(schema as any, resource, name);
  if (!match) return false;
  const relation = match.relation as any;
  if (relation.type === "many-one" && match.direction === "forward") {
    return relationFkFieldForManyOne(relation) === name;
  }
  if (relation.type === "one-many" && match.direction === "inverse") {
    return (relation.fkField || relation.foreignKey || `${relation.inverse}Id`) === name;
  }
  return false;
}

function resolveRelationTargetResources(
  schema: DatafnSchema,
  sourceResource: string,
  relationName: string,
): string[] {
  if (!Array.isArray(schema.relations)) {
    return [];
  }
  const match = findRelationMatch(schema, sourceResource, relationName);
  return match ? endpointList(relationTargetEndpoint(match.relation, match.direction)) : [];
}

/**
 * Validate that a query adheres to read permissions policy
 */
export function validateQueryAuthz(
  query: Record<string, unknown>,
  schema: DatafnSchema,
  opts?: AuthzOptions,
): { ok: true } | AuthzError {
  const resource = schema.resources.find((r) => r.name === query.resource);
  if (!resource) {
    // Resource not found should be caught by schema validation first
    return { ok: true };
  }

  const policy = resolvePermissions(schema, resource);
  if (!policy) {
    // VAL-001: Deny-by-default — resources without a policy are FORBIDDEN unless escape hatch enabled
    if (!opts?.allowUnknownResources) {
      const message = opts?.debug === false
        ? "Authorization denied"
        : `No authorization policy found for resource '${query.resource}'. Define a policy or use allowUnknownResources: true to allow.`;
      return {
        ok: false,
        code: "FORBIDDEN",
        message,
        path: "resource",
      };
    }
    return { ok: true };
  }

  const { capabilityFields } = getCapabilityFieldSets(schema, resource);

  // Validate select fields (including nested relation target fields)
  if (query.select && Array.isArray(query.select)) {
    for (let i = 0; i < query.select.length; i++) {
      const token = query.select[i];
      if (typeof token !== "string") continue;
      if (token === "*") continue;

      const parts = token.split(".");
      let currentResourceNames = [resource.name];

      for (let segmentIndex = 0; segmentIndex < parts.length; segmentIndex++) {
        const segment = parts[segmentIndex];
        const isLastSegment = segmentIndex === parts.length - 1;
        const isDirective = segment === "*" || segment === "#" || segment === "*#";

        if (isDirective && isLastSegment) {
          break;
        }

        const relationTargets = [
          ...new Set(
            currentResourceNames.flatMap((currentResourceName) =>
              resolveRelationTargetResources(schema, currentResourceName, segment),
            ),
          ),
        ];
        if (relationTargets.length > 0) {
          // A many-one relation that stores its id under its own name (e.g.
          // node.parent) returns that field's value; it needs read access to
          // the field as well.
          const hidesUnreadableField = currentResourceNames.some((currentResourceName) => {
            const currentResource = getResourceSchema(schema, currentResourceName);
            return (
              !!currentResource &&
              isForeignKeyNamedManyOne(schema, currentResourceName, segment) &&
              !canReadField(schema, currentResource, segment)
            );
          });
          if (hidesUnreadableField) {
            return {
              ok: false,
              code: "FORBIDDEN",
              message: "Read access denied",
              path: `select[${i}]`,
            };
          }
          currentResourceNames = relationTargets;
          continue;
        }

        const readable = currentResourceNames.every((currentResourceName) => {
          const currentResource = getResourceSchema(schema, currentResourceName);
          return currentResource ? canReadField(schema, currentResource, segment) : true;
        });
        if (!readable) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Read access denied",
            path: `select[${i}]`,
          };
        }

        // Field segment terminates traversal.
        break;
      }
    }
  }

  // Validate filter fields
  if (query.filters && typeof query.filters === "object") {
    const filterFieldsResult = extractFieldsFromFilter(
      query.filters as Record<string, unknown>,
      resource,
      policy,
      capabilityFields,
      schema,
      opts,
    );
    if (!filterFieldsResult.ok) {
      return filterFieldsResult;
    }
  }

  const readFields = policy.read?.fields || [];
  const temporalAliases = getTemporalGroupAliases(query);

  for (const clause of getTemporalClauses(query)) {
    const field = clause.field;
    if (field === "id" || capabilityFields.has(field)) continue;
    if (!readFields.includes(field)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Authorization denied",
        path: "temporal.field",
      };
    }
  }

  // SEC-003: Validate aggregation fields
  if (query.aggregations && typeof query.aggregations === "object" && !Array.isArray(query.aggregations)) {
    const aggs = query.aggregations as Record<string, Record<string, unknown>>;
    for (const [alias, def] of Object.entries(aggs)) {
      if (typeof def === "object" && def !== null && typeof def.field === "string") {
        const field = def.field;
        if (field === "*" || field === "id") continue;
        if (!capabilityFields.has(field) && !readFields.includes(field)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Authorization denied",
            path: `aggregations.${alias}.field`,
          };
        }
      }
    }
  }

  // SEC-003: Validate groupBy fields
  if (query.groupBy && Array.isArray(query.groupBy)) {
    for (let i = 0; i < query.groupBy.length; i++) {
      const field = query.groupBy[i];
      if (typeof field !== "string") continue;
      if (field === "id" || capabilityFields.has(field)) continue;
      if (!readFields.includes(field)) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Authorization denied",
          path: `groupBy[${i}]`,
        };
      }
    }
  }

  // SEC-003: Validate having clause (recursive field extraction)
  if (query.having && typeof query.having === "object" && !Array.isArray(query.having)) {
    const havingResult = extractFieldsFromFilter(
      query.having as Record<string, unknown>,
      resource,
      policy,
      capabilityFields,
    );
    if (!havingResult.ok) {
      return { ...havingResult, path: `having.${havingResult.path.replace(/^filters\./, "")}` };
    }
  }

  // SEC-003: Validate sort fields
  if (query.sort && Array.isArray(query.sort)) {
    for (let i = 0; i < query.sort.length; i++) {
      const sortItem = query.sort[i];
      let field: string;
      try {
        field = parseSortTerm(sortItem).field;
      } catch {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Authorization denied",
          path: `sort[${i}]`,
        };
      }
      if (field === "id" || capabilityFields.has(field)) continue;
      // Allow sorting by aggregation aliases
      if (query.aggregations && typeof query.aggregations === "object" && field in (query.aggregations as object)) {
        continue;
      }
      if (temporalAliases.has(field)) {
        continue;
      }
      const isField = resource.fields.some((f) => f.name === field) ||
                      capabilityFields.has(field);
      if (isField && !readFields.includes(field)) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Authorization denied",
          path: `sort[${i}]`,
        };
      }
    }
  }

  // SEC-003: Validate search.fields
  if (query.search && typeof query.search === "object" && !Array.isArray(query.search)) {
    const search = query.search as Record<string, unknown>;
    if (search.fields && Array.isArray(search.fields)) {
      for (let i = 0; i < search.fields.length; i++) {
        const field = search.fields[i];
        if (typeof field !== "string") continue;
        if (field === "id" || capabilityFields.has(field)) continue;
        if (!readFields.includes(field)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Authorization denied",
            path: `search.fields[${i}]`,
          };
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Extract and validate fields from a filter object
 */
function extractFieldsFromFilter(
  filter: Record<string, unknown>,
  resource: DatafnResourceSchema,
  policy: DatafnPermissionsPolicy,
  capabilityFields: Set<string>,
  schema?: DatafnSchema,
  opts?: AuthzOptions,
  depth = 0,
): { ok: true } | AuthzError {
  const readFields = policy.read?.fields || [];

  for (const [key, value] of Object.entries(filter)) {
    // Skip logical operators
    if (key === "$and" || key === "$or") {
      if (Array.isArray(value)) {
        for (const subFilter of value) {
          if (typeof subFilter === "object" && subFilter !== null) {
            const result = extractFieldsFromFilter(
              subFilter as Record<string, unknown>,
              resource,
              policy,
              capabilityFields,
              schema,
              opts,
              depth,
            );
            if (!result.ok) return result;
          }
        }
      }
      continue;
    }

    // Extract base field name (handle dot-paths like "goal.label")
    const parts = key.split(".");
    const baseField = parts[0];

    // id and capability-managed fields are always allowed for filtering
    if (baseField === "id") continue;
    if (capabilityFields.has(baseField)) continue;

    // Check if it's a direct field (not a relation). A scalar filter on a
    // relation that stores its id under its own name (e.g. node.parent)
    // filters that field, declared or not; quantifier objects stay relation
    // filters.
    const isQuantifier =
      parts.length === 1 &&
      typeof value === "object" && value !== null && !Array.isArray(value) &&
      ("$any" in value || "$all" in value || "$none" in value);
    const isField = resource.fields.some((f) => f.name === baseField) ||
                    capabilityFields.has(baseField) ||
                    (!!schema && parts.length === 1 && !isQuantifier &&
                      isForeignKeyNamedManyOne(schema, resource.name, baseField));

    if (isField && !readFields.includes(baseField)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Authorization denied",
        path: `filters.${key}`,
      };
    }

    // DFN-09: a filter through a relation ("employer.taxId", or a quantifier
    // { employer: { $any: {...} } }) is checked against the read policy of the
    // resource it reaches, so it cannot test fields the caller cannot read.
    // A declared field that is also an FK-named relation is filtered as a
    // relation when the key is a dot path or the value is a quantifier.
    const isRelationQuantifier =
      typeof value === "object" && value !== null && !Array.isArray(value) &&
      ("$any" in value || "$all" in value || "$none" in value);
    // When the name is also a relation, the evaluator can follow it (always
    // for quantifiers; for a dot path when the stored value is missing), so
    // the target's policy applies too, even for a declared json/object field.
    if (schema && (!isField || parts.length > 1 || isRelationQuantifier)) {
      const targets = resolveRelationTargetResources(schema, resource.name, baseField);
      if (targets.length > 0) {
        const denied: AuthzError = { ok: false, code: "FORBIDDEN", message: "Authorization denied", path: `filters.${key}` };
        if (depth >= 8) return denied;
        for (const targetName of targets) {
          const target = getResourceSchema(schema, targetName);
          if (!target) continue;
          const targetPolicy = resolvePermissions(schema, target);
          if (!targetPolicy) {
            if (opts?.allowUnknownResources) continue;
            return denied;
          }
          const targetCapabilities = getCapabilityFieldSets(schema, target).capabilityFields;
          let subFilters: Record<string, unknown>[] = [];
          if (parts.length > 1) {
            subFilters = [{ [parts.slice(1).join(".")]: value }];
          } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            for (const quantifier of ["$any", "$all", "$none"]) {
              const sub = (value as Record<string, unknown>)[quantifier];
              if (sub && typeof sub === "object" && !Array.isArray(sub)) {
                subFilters.push(sub as Record<string, unknown>);
              }
            }
          }
          for (const subFilter of subFilters) {
            const result = extractFieldsFromFilter(
              subFilter,
              target,
              targetPolicy,
              targetCapabilities,
              schema,
              opts,
              depth + 1,
            );
            if (!result.ok) return { ...result, path: `filters.${key}` };
          }
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Validate that a mutation adheres to write permissions policy
 */
export function validateMutationAuthz(
  mutation: Record<string, unknown>,
  schema: DatafnSchema,
  opts?: AuthzOptions,
): { ok: true } | AuthzError {
  const resource = schema.resources.find((r) => r.name === mutation.resource);
  if (!resource) {
    // Resource not found should be caught by schema validation first
    return { ok: true };
  }

  const policy = resolvePermissions(schema, resource);
  if (!policy) {
    // VAL-001: Deny-by-default — resources without a policy are FORBIDDEN unless escape hatch enabled
    if (!opts?.allowUnknownResources) {
      const message = opts?.debug === false
        ? "Authorization denied"
        : `No authorization policy found for resource '${mutation.resource}'. Define a policy or use allowUnknownResources: true to allow.`;
      return {
        ok: false,
        code: "FORBIDDEN",
        message,
        path: "resource",
      };
    }
    return { ok: true };
  }

  const { readonlyCapabilityFields } = getCapabilityFieldSets(schema, resource);

  const writeFields = policy.write?.fields || [];

  // Validate record fields for insert/merge/replace operations
  if (mutation.record && typeof mutation.record === "object") {
    const record = mutation.record as Record<string, unknown>;
    for (const fieldName of Object.keys(record)) {
      // id is a special case - always allowed for upsert/merge semantics
      if (fieldName === "id") continue;
      // readonly capability fields are excluded from write policy checks
      if (readonlyCapabilityFields.has(fieldName)) continue;

      // Check write policy
      if (!writeFields.includes(fieldName)) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Authorization denied",
          path: `record.${fieldName}`,
        };
      }
    }
  }

  // DFN-09: a mutation `if` guard may only test fields the caller can read.
  if (mutation.if && typeof mutation.if === "object") {
    const guardResult = validateMutationGuardAuthz(mutation, schema, opts);
    if (!guardResult.ok) {
      return guardResult;
    }
  }

  // SEC-009: Validate relation mutations for relate/modifyRelation/unrelate
  const op = mutation.operation as string;
  if (op === "relate" || op === "modifyRelation" || op === "unrelate") {
    const relationAuthzResult = validateRelationAuthz(mutation, resource, writeFields);
    if (!relationAuthzResult.ok) {
      return relationAuthzResult;
    }
  }

  return { ok: true };
}

/**
 * Validate relation operation against write fields policy (SEC-009)
 * The "field" for relation authz is the FK field or relation name.
 */
export function validateRelationAuthz(
  mutation: Record<string, unknown>,
  resource: { fields: readonly { name: string }[]; name?: string },
  writeFields: readonly string[],
): { ok: true } | AuthzError {
  // The relation field name can be: mutation.relation (relation name) or mutation.fkField
  const relation = mutation.relation as string | undefined;

  if (!relation) {
    // No relation name to check — cannot validate, allow by default
    return { ok: true };
  }

  // Check if the relation name is in the write fields policy
  if (!writeFields.includes(relation)) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "Authorization denied",
      path: `relation`,
    };
  }

  return { ok: true };
}

export type ShareAccessLevel = "viewer" | "editor" | "owner";

const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";
const PRINCIPAL_MEMBERSHIPS_TABLE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_TABLE = "__datafn_principal_hierarchy";

function isGrantActive(row: Record<string, unknown>): boolean {
  return row.revokedAt === undefined || row.revokedAt === null;
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function canonicalizePrincipalFromUserId(value: string): string {
  return value.includes(":") ? value : `user:${value}`;
}

function getShareableCapability(resource: DatafnResourceSchema, schema: DatafnSchema):
  | ShareableCapability
  | undefined {
  const resolved = resolveCapabilities(schema.capabilities as any, resource.capabilities as any);
  return resolved.find(isShareableCapability);
}

/**
 * True when the actor is the namespace's own principal. Such an actor owns
 * every record in the namespace (see `resolveAccessLevel`), so callers that
 * filter rows they have just loaded from that namespace can keep them all
 * without resolving access row by row.
 */
export function isNamespaceOwnerActor(
  actorId: string | undefined,
  namespace: string,
): boolean {
  if (!actorId) return false;
  const namespacePrincipal = normalizeNonEmptyString(namespace);
  return !!namespacePrincipal && canonicalizeActorPrincipal(actorId) === namespacePrincipal;
}

export function isPrivateShareableResource(
  schema: DatafnSchema,
  resourceName: string,
): boolean {
  const resource = schema.resources.find((r) => r.name === resourceName);
  if (!resource) return false;
  const capability = getShareableCapability(resource, schema);
  return capability?.shareable.default === "private";
}

async function resolveAccessLevelFromV2(
  db: Adapter,
  resource: string,
  recordId: string,
  actorId: string,
  namespace: string,
): Promise<ShareAccessLevel | null> {
  const principalResult = await resolveEffectivePrincipals({
    namespace,
    actorId,
    store: {
      getDirectMemberships: async ({ namespace: actorNamespace, actorId: actor }) => {
        const rows = await db.findMany({
          model: PRINCIPAL_MEMBERSHIPS_TABLE,
          where: [{ field: "actorId", operator: "eq", value: actor }],
          namespace: actorNamespace,
        });
        return rows
          .map((row) => row as Record<string, unknown>)
          .filter((row) => isGrantActive(row))
          .map((row) =>
            typeof row.principalId === "string" ? row.principalId : "",
          )
          .filter((principalId) => principalId.length > 0);
      },
      getHierarchyParents: async ({ namespace: actorNamespace, principalIds }) => {
        const edges: Array<{ principalId: string; parentPrincipalId: string }> = [];
        for (const principalId of principalIds) {
          const rows = await db.findMany({
            model: PRINCIPAL_HIERARCHY_TABLE,
            where: [{ field: "principalId", operator: "eq", value: principalId }],
            namespace: actorNamespace,
          });
          for (const row of rows) {
            const edge = row as Record<string, unknown>;
            if (!isGrantActive(edge)) {
              continue;
            }
            if (
              typeof edge.principalId === "string" &&
              typeof edge.parentPrincipalId === "string"
            ) {
              edges.push({
                principalId: edge.principalId,
                parentPrincipalId: edge.parentPrincipalId,
              });
            }
          }
        }
        return edges;
      },
    },
  });

  const grants: AccessGrant[] = [];
  for (const principalId of principalResult.effectivePrincipals) {
    const rows = await db.findMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      where: [
        { field: "resourceType", operator: "eq", value: resource },
        { field: "resourceNs", operator: "eq", value: namespace },
        { field: "principalId", operator: "eq", value: principalId },
      ],
      namespace,
    });

    for (const row of rows) {
      const grant = row as Record<string, unknown>;
      if (!isGrantActive(grant)) {
        continue;
      }
      const level = grant.level;
      if (level !== "viewer" && level !== "editor" && level !== "owner") {
        continue;
      }

      const grantKind =
        grant.grantKind === "scope" || grant.resourceId === null
          ? "scope"
          : grant.grantKind === "relation_inherited"
            ? "relation_inherited"
            : "record";

      grants.push({
        principalId,
        level,
        grantKind,
        resourceId:
          typeof grant.resourceId === "string" ? grant.resourceId : null,
        sourceRef:
          typeof grant.sourceRef === "string" ? grant.sourceRef : null,
      });
    }
  }

  const effective = resolveEffectiveLevel({
    resourceId: recordId,
    effectivePrincipals: principalResult.effectivePrincipals,
    grants,
  });
  if (effective.effectiveLevel) {
    return effective.effectiveLevel;
  }
  return null;
}

export async function hasResourceScopeOwnerAccess(
  db: Adapter,
  resource: string,
  actorId: string | undefined,
  namespace: string,
): Promise<boolean> {
  if (!actorId) {
    return false;
  }

  const principalResult = await resolveEffectivePrincipals({
    namespace,
    actorId,
    store: {
      getDirectMemberships: async ({ namespace: actorNamespace, actorId: actor }) => {
        const rows = await db.findMany({
          model: PRINCIPAL_MEMBERSHIPS_TABLE,
          where: [{ field: "actorId", operator: "eq", value: actor }],
          namespace: actorNamespace,
        });
        return rows
          .map((row) => row as Record<string, unknown>)
          .filter((row) => isGrantActive(row))
          .map((row) =>
            typeof row.principalId === "string" ? row.principalId : "",
          )
          .filter((principalId) => principalId.length > 0);
      },
      getHierarchyParents: async ({ namespace: actorNamespace, principalIds }) => {
        const edges: Array<{ principalId: string; parentPrincipalId: string }> = [];
        for (const principalId of principalIds) {
          const rows = await db.findMany({
            model: PRINCIPAL_HIERARCHY_TABLE,
            where: [{ field: "principalId", operator: "eq", value: principalId }],
            namespace: actorNamespace,
          });
          for (const row of rows) {
            const edge = row as Record<string, unknown>;
            if (!isGrantActive(edge)) {
              continue;
            }
            if (
              typeof edge.principalId === "string" &&
              typeof edge.parentPrincipalId === "string"
            ) {
              edges.push({
                principalId: edge.principalId,
                parentPrincipalId: edge.parentPrincipalId,
              });
            }
          }
        }
        return edges;
      },
    },
  });

  if (principalResult.effectivePrincipals.includes(namespace)) {
    return true;
  }

  for (const principalId of principalResult.effectivePrincipals) {
    const rows = await db.findMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      where: [
        { field: "resourceType", operator: "eq", value: resource },
        { field: "resourceNs", operator: "eq", value: namespace },
        { field: "principalId", operator: "eq", value: principalId },
        { field: "level", operator: "eq", value: "owner" },
      ],
      namespace,
    });

    const hasScopeOwnerGrant = rows.some((row) => {
      const grant = row as Record<string, unknown>;
      if (!isGrantActive(grant)) {
        return false;
      }
      return grant.grantKind === "scope" || grant.resourceId === null;
    });

    if (hasScopeOwnerGrant) {
      return true;
    }
  }

  return false;
}

export async function resolveAccessLevel(
  db: Adapter,
  schema: DatafnSchema,
  resource: string,
  recordId: string,
  actorId: string | undefined,
  namespace: string,
): Promise<ShareAccessLevel | null> {
  if (!actorId) {
    return null;
  }

  const resourceSchema = schema.resources.find((r) => r.name === resource);
  if (!resourceSchema) {
    return null;
  }

  const shareable = getShareableCapability(resourceSchema, schema);
  if (!shareable) {
    return null;
  }

  const record = await db.findOne({
    model: resource,
    where: [{ field: "id", operator: "eq", value: recordId }],
    namespace,
  });
  if (!record) {
    return null;
  }

  const recordObject = record as Record<string, unknown>;
  const actorPrincipal = canonicalizeActorPrincipal(actorId);
  if (isNamespaceOwnerActor(actorId, namespace)) {
    return "owner";
  }

  const createdByValue = normalizeNonEmptyString(recordObject.createdBy);
  if (
    createdByValue &&
    (createdByValue === actorId ||
      canonicalizePrincipalFromUserId(createdByValue) === actorPrincipal)
  ) {
    return "owner";
  }

  const readMode = getSpv2MigrationRuntimeConfig().readMode;
  if (readMode === "v1") {
    return await resolveAccessLevelFromLegacyV1({
      db,
      namespace,
      resource,
      recordId,
      actorId,
    });
  }

  const v2Level = await resolveAccessLevelFromV2(
    db,
    resource,
    recordId,
    actorId,
    namespace,
  );
  if (readMode === "v2") {
    return v2Level;
  }

  const v1Level = await resolveAccessLevelFromLegacyV1({
    db,
    namespace,
    resource,
    recordId,
    actorId,
  });
  return resolveDualReadAccessDecision({
    v1Level,
    v2Level,
  }).level;
}

export async function validateShareableOperationAccess(input: {
  db: Adapter;
  schema: DatafnSchema;
  resource: string;
  operation: string;
  id?: string;
  actorId: string | undefined;
  namespace: string;
  requireActorForPrivate?: boolean;
}): Promise<{ ok: true } | AuthzError> {
  const resourceSchema = getResourceSchema(input.schema, input.resource);
  if (!resourceSchema) {
    return { ok: true };
  }

  const shareable = getShareableCapability(resourceSchema, input.schema);
  if (!shareable) {
    return { ok: true };
  }

  if (
    input.requireActorForPrivate &&
    !input.actorId &&
    shareable.shareable.default === "private" &&
    input.operation !== "insert"
  ) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "Actor required for private shareable operation",
      path: "operation",
    };
  }

  if (
    input.operation === "insert"
  ) {
    return { ok: true };
  }

  if (
    (input.operation === "share" || input.operation === "unshare") &&
    (typeof input.id !== "string" || input.id.length === 0)
  ) {
    if (
      !(await hasResourceScopeOwnerAccess(
        input.db,
        input.resource,
        input.actorId,
        input.namespace,
      ))
    ) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Authorization denied",
        path: "operation",
      };
    }
    return { ok: true };
  }

  if (typeof input.id !== "string" || input.id.length === 0) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "Authorization denied",
      path: "operation",
    };
  }

  if (
    input.operation === "merge" ||
    input.operation === "replace" ||
    input.operation === "delete"
  ) {
    const existingRecord = await input.db.findOne({
      model: input.resource,
      where: [{ field: "id", operator: "eq", value: input.id }],
      namespace: input.namespace,
    });
    if (!existingRecord) {
      return { ok: true };
    }
  }

  const accessLevel = await resolveAccessLevel(
    input.db,
    input.schema,
    input.resource,
    input.id,
    input.actorId,
    input.namespace,
  );

  const isOwner = accessLevel === "owner";
  const isEditor = accessLevel === "editor";
  const allowed = isOwner
    ? true
    : isEditor
      ? input.operation !== "delete" &&
        input.operation !== "share" &&
        input.operation !== "unshare"
      : false;

  if (!allowed) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "Authorization denied",
      path: "operation",
    };
  }

  return { ok: true };
}

/**
 * DFN-05: the read policy applied to results. `isResourceReadable` is false
 * for a resource with no policy unless `allowUnknownResources` is set
 * (deny-by-default). `redactRecord` removes the schema fields of a record
 * that the policy does not let the caller read, recursing into expanded
 * relations; id and capability fields are always readable, and keys that are
 * not schema fields (computed values) are kept. Policies that grant every
 * field leave records unchanged.
 */
export interface ReadPolicyRedactor {
  isResourceReadable(resourceName: string): boolean;
  isFieldReadable(resourceName: string, field: string): boolean;
  /**
   * `projections`: for keys of the top-level record, what the query's select
   * put there ("join" for "rel.#": endpoint ids and relation metadata;
   * "expand" for "rel.*", "rel.field" and similar: target records).
   */
  redactRecord(
    resourceName: string,
    record: Record<string, unknown>,
    projections?: ReadonlyMap<string, "join" | "expand">,
  ): Record<string, unknown>;
  /**
   * A stored row (clone, pull, search): it holds no relation expansions, so
   * only the field policy applies.
   */
  redactStoredRow(resourceName: string, record: Record<string, unknown>): Record<string, unknown>;
}

const MAX_REDACT_DEPTH = 8;

type ResourceReadInfo = {
  /** Declared and capability fields: the keys the policy governs. */
  schemaFields: Set<string>;
  /** id, capability fields and read.fields. */
  readable: Set<string>;
  /** Every governed field is readable: nothing to remove at this level. */
  allReadable: boolean;
  /** Relation names of the resource that are not also declared fields. */
  relationKeys: Map<string, string[]>;
  /** Declared fields that are also FK-named relations: name -> targets. */
  fieldRelations: Map<string, string[]>;
  /** Declared json/object fields: an object there may be stored data. */
  objectFields: Set<string>;
};

export function createReadPolicyRedactor(
  schema: DatafnSchema,
  opts?: AuthzOptions,
): ReadPolicyRedactor {
  const readableCache = new Map<string, boolean>();
  const infoCache = new Map<string, ResourceReadInfo | null>();

  const isResourceReadable = (resourceName: string): boolean => {
    let cached = readableCache.get(resourceName);
    if (cached === undefined) {
      const resource = getResourceSchema(schema, resourceName);
      cached = !resource
        ? !!opts?.allowUnknownResources
        : !!resolvePermissions(schema, resource) || !!opts?.allowUnknownResources;
      readableCache.set(resourceName, cached);
    }
    return cached;
  };

  // Computed once per resource. null: unknown resource.
  const infoFor = (resourceName: string): ResourceReadInfo | null => {
    if (infoCache.has(resourceName)) return infoCache.get(resourceName)!;
    const resource = getResourceSchema(schema, resourceName);
    let info: ResourceReadInfo | null = null;
    if (resource) {
      const { capabilityFields } = getCapabilityFieldSets(schema, resource);
      const declared = resource.fields.map((f) => f.name);
      const schemaFields = new Set<string>([...declared, ...capabilityFields]);
      const policy = resolvePermissions(schema, resource);
      const readable = policy
        ? new Set<string>(["id", ...capabilityFields, ...getReadFields(policy)])
        : new Set<string>(schemaFields); // no policy: only reached with allowUnknownResources
      const relationKeys = new Map<string, string[]>();
      const fieldRelations = new Map<string, string[]>();
      for (const relation of schema.relations ?? []) {
        for (const name of [relation.relation, relation.inverse]) {
          if (typeof name !== "string" || relationKeys.has(name) || fieldRelations.has(name)) continue;
          const targets = resolveRelationTargetResources(schema, resourceName, name);
          if (targets.length === 0) continue;
          (schemaFields.has(name) ? fieldRelations : relationKeys).set(name, targets);
        }
      }
      info = {
        schemaFields,
        readable,
        allReadable: [...schemaFields].every((field) => readable.has(field)),
        relationKeys,
        fieldRelations,
        objectFields: new Set(
          resource.fields
            .filter((f) => (f as { type?: string }).type === "json" || (f as { type?: string }).type === "object")
            .map((f) => f.name),
        ),
      };
    }
    infoCache.set(resourceName, info);
    return info;
  };

  const redact = (
    resourceName: string,
    record: Record<string, unknown>,
    depth: number,
    projections?: ReadonlyMap<string, "join" | "expand">,
    path = "",
  ): Record<string, unknown> => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return record;
    const info = infoFor(resourceName);
    if (!info) return record;
    let out: Record<string, unknown> | undefined;
    const drop = (key: string) => {
      out ??= { ...record };
      delete out[key];
    };
    const replace = (key: string, value: unknown) => {
      out ??= { ...record };
      out[key] = value;
    };
    for (const [key, value] of Object.entries(record)) {
      // Declared and capability fields follow the field policy. A declared
      // FK-named relation ("parent" stored under its own name) holding an
      // object is an expansion ("parent.*"): it also needs the field to be
      // readable, then the target's policy applies.
      // "join" (a many-many "rel.#" select) keeps join rows; anything else
      // under a relation name is projected through the target's policy.
      const keyPath = path ? `${path}.${key}` : key;
      const projection = projections?.get(keyPath);
      let targets: string[] | undefined;
      if (info.schemaFields.has(key)) {
        if (!info.allReadable && !info.readable.has(key)) {
          drop(key);
          continue;
        }
        const fieldTargets = info.fieldRelations.get(key);
        if (!fieldTargets) continue;
        // An object under a non-JSON declared field (e.g. a string FK named
        // like its relation, or an htree "parent") can only be an expansion.
        // Under a json/object field it is stored data unless the select
        // traverses that path (projection set for it).
        if (info.objectFields.has(key) && projection === undefined) continue;
        targets = fieldTargets;
      } else {
        targets = info.relationKeys.get(key);
      }
      if (!targets || value === null || typeof value !== "object") continue;
      if (projection === "join") {
        // Join rows: keep them unless a target resource is unreadable.
        if (!targets.every((target) => isResourceReadable(target))) drop(key);
        continue;
      }
      if (depth >= MAX_REDACT_DEPTH) {
        drop(key);
        continue;
      }
      const redactTarget = (item: unknown): unknown => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const row = item as Record<string, unknown>;
        const known = targets.length === 1 ? targets[0] : strictEndpointResource(schema, targets, row.id);
        if (known) {
          if (!isResourceReadable(known)) return undefined;
          return redact(known, row, depth + 1, projections, keyPath);
        }
        // A polymorphic value whose resource the id does not prove: it must
        // be readable under every candidate and is projected through each.
        if (!targets.every((candidate) => isResourceReadable(candidate))) return undefined;
        let projected = row;
        for (const candidate of targets) projected = redact(candidate, projected, depth + 1, projections, keyPath);
        return projected;
      };
      if (Array.isArray(value)) {
        const next = value.map(redactTarget).filter((item) => item !== undefined);
        replace(key, next);
      } else {
        const next = redactTarget(value);
        if (next === undefined) drop(key);
        else if (next !== value) replace(key, next);
      }
    }
    return out ?? record;
  };

  return {
    isResourceReadable,
    isFieldReadable: (resourceName, field) => {
      if (!isResourceReadable(resourceName)) return false;
      const info = infoFor(resourceName);
      return !info || !info.schemaFields.has(field) || info.readable.has(field);
    },
    redactRecord: (resourceName, record, projections) => redact(resourceName, record, 0, projections),
    redactStoredRow: (resourceName, record) => {
      const info = infoFor(resourceName);
      if (!info || info.allReadable || !record || typeof record !== "object") return record;
      let out: Record<string, unknown> | undefined;
      for (const key of Object.keys(record)) {
        if (info.schemaFields.has(key) && !info.readable.has(key)) {
          out ??= { ...record };
          delete out[key];
        }
      }
      return out ?? record;
    },
  };
}

/**
 * The resource of a polymorphic record, only when its id proves it: every
 * candidate declares an explicit idPrefix and exactly one matches.
 * Otherwise undefined (the caller treats every candidate as possible).
 */
export function strictEndpointResource(
  schema: DatafnSchema,
  candidates: readonly string[],
  id: unknown,
): string | undefined {
  if (typeof id !== "string") return undefined;
  const prefixes: Array<[string, string]> = [];
  for (const name of candidates) {
    const prefix = (getResourceSchema(schema, name) as { idPrefix?: unknown } | undefined)?.idPrefix;
    if (typeof prefix !== "string" || prefix.length === 0) return undefined;
    prefixes.push([name, prefix]);
  }
  const matches = prefixes.filter(([, prefix]) => id.startsWith(prefix));
  return matches.length === 1 ? matches[0][0] : undefined;
}

/**
 * Validate the filter paths of a mutation `if` guard against the read policy
 * (DFN-09): a guard must not test fields the caller cannot read.
 */
export function validateMutationGuardAuthz(
  mutation: Record<string, unknown>,
  schema: DatafnSchema,
  opts?: AuthzOptions,
): { ok: true } | AuthzError {
  const guard = mutation.if;
  if (!guard || typeof guard !== "object" || Array.isArray(guard)) return { ok: true };
  const result = validateQueryAuthz(
    { resource: mutation.resource, filters: guard },
    schema,
    opts,
  );
  if (!result.ok) {
    return { ...result, path: result.path.replace(/^filters/, "if") };
  }
  return { ok: true };
}

/**
 * Validate the per-resource filters of a search request against each
 * resource's read policy (DFN-03/DFN-09).
 */
export function validateSearchFiltersAuthz(
  filters: Record<string, unknown> | undefined,
  schema: DatafnSchema,
  opts?: AuthzOptions,
  resources?: readonly string[],
): { ok: true } | AuthzError {
  if (!filters || typeof filters !== "object") return { ok: true };
  for (const [resource, filter] of Object.entries(filters)) {
    if (!filter || typeof filter !== "object" || Array.isArray(filter)) continue;
    // Filters for resources outside the requested scope are never evaluated.
    if (resources && !resources.includes(resource)) continue;
    // Search skips resources the caller cannot read at all (deny-by-default),
    // so their filters (e.g. ones generated from a top-level temporal filter)
    // are never evaluated.
    const resourceSchema = getResourceSchema(schema, resource);
    if (resourceSchema && !resolvePermissions(schema, resourceSchema) && !opts?.allowUnknownResources) continue;
    const result = validateQueryAuthz({ resource, filters: filter }, schema, opts);
    if (!result.ok) {
      return { ...result, path: result.path.replace(/^filters/, `filters.${resource}`) };
    }
  }
  return { ok: true };
}
