/**
 * Pull implementation - incremental updates since cursor using change tracking
 */

import type { DatafnErrorCode, DatafnSchema } from "../../core-types.js";
import type { Adapter } from "@superfunctions/db";
import type { SequenceStore } from "./sequence-store.js";
import { ChangeTrackingService, type ChangeEntry } from "./change-tracking.js";
import { getJoinStoreKey, getRelationJoinTableName, resolveEndpointResource } from "@datafn/core";
import {
  isNamespaceOwnerActor,
  isPrivateShareableResource,
  resolveAccessLevel,
} from "../../validation/authz.js";
import {
  canonicalizeActorPrincipal,
  resolveEffectivePrincipals,
} from "../auth/principal-resolver.js";
import {
  canonicalizePrincipalFromLegacyUserId,
  getLegacyPermissionsTable,
  getSpv2MigrationRuntimeConfig,
} from "../migration/spv2.js";

const GLOBAL_PERMISSIONS_RESOURCE = "__datafn_permissions_global";
const PRINCIPAL_MEMBERSHIPS_RESOURCE = "__datafn_principal_memberships";
const PRINCIPAL_HIERARCHY_RESOURCE = "__datafn_principal_hierarchy";
const ACTOR_FEED_CURSOR_KEY = "__datafn_actor_feed__";

const ACTOR_FEED_RESOURCES = [
  GLOBAL_PERMISSIONS_RESOURCE,
  PRINCIPAL_MEMBERSHIPS_RESOURCE,
  PRINCIPAL_HIERARCHY_RESOURCE,
] as const;

export interface ActorFeedEntry {
  serverSeq: number;
  type:
    | "permission_granted"
    | "permission_revoked"
    | "membership_added"
    | "membership_removed"
    | "hierarchy_changed";
  principalId?: string;
  resourceType?: string;
  resourceId?: string | null;
}

// Global-cursor pull (TV-SYNC-004)
export interface PullRequestGlobalCursor {
  clientId: string;
  cursor: string;
  limit?: number;
  actorId?: string;
}

export interface PullResultGlobalCursor {
  ok: boolean;
  changes: Array<{
    serverSeq: number;
    resource: string;
    id: string;
    op: "upsert" | "delete";
    record: Record<string, unknown> | null;
    reason?: "revoked" | "grant_backfill";
  }>;
  nextCursor: string | null;
  actorFeed?: ActorFeedEntry[];
  error?: {
    code: DatafnErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

// Canonical per-table cursor pull (TV-SYNC-003)
export interface PullRequestCanonical {
  clientId: string;
  cursors: Record<string, string>;
  limit?: number;
  includeJoins?: boolean;
  actorId?: string;
}

export interface PullResultCanonical {
  ok: boolean;
  records: Record<string, Array<Record<string, unknown>>>;
  merged?: Record<string, Array<Record<string, unknown>>>; // partial records applied via mergeRecord (FIX-A)
  deleted: Record<string, string[]>;
  joins?: Record<string, {
    upsert: Array<Record<string, unknown>>;
    delete: Array<{ from: string; to: string }>;
  }>;
  cursors: Record<string, string>;
  actorFeed?: ActorFeedEntry[];
  hasMore?: boolean; // CLIENT-PULL-001: true when changes were truncated
  error?: {
    code: DatafnErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

// Union type for request detection
export type PullRequest = PullRequestGlobalCursor | PullRequestCanonical;
export type PullResult = PullResultGlobalCursor | PullResultCanonical;

type PermissionGrantRecord = {
  resourceType: string;
  resourceNs: string;
  resourceId: string | null;
  principalId: string;
  level: string;
  grantKind?: string;
  revokedAt?: number | null;
};

type MembershipRecord = {
  actorId: string;
  principalId: string;
  revokedAt?: number | null;
};

type VisibilityChange = {
  serverSeq: number;
  resource: string;
  id: string;
  op: "upsert" | "delete";
  record: Record<string, unknown> | null;
  reason: "revoked" | "grant_backfill";
};

/** Append without spreading, so large arrays cannot exceed the argument limit. */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isGrantActive(row: Record<string, unknown>): boolean {
  return row.revokedAt === undefined || row.revokedAt === null;
}

function isGlobalCursorPull(request: PullRequest): request is PullRequestGlobalCursor {
  return "cursor" in request && typeof (request as PullRequestGlobalCursor).cursor === "string";
}

function isFeedResource(resource: string): boolean {
  return ACTOR_FEED_RESOURCES.includes(resource as (typeof ACTOR_FEED_RESOURCES)[number]);
}

/**
 * DFN-17: decides whether a join-row upsert may be sent to the actor. A row
 * is hidden when either endpoint is a private shareable record the actor
 * cannot access, so pull never reveals the ids of records the actor cannot
 * read (clone applies the same rule). Join deletes and record tombstones are
 * still sent: their records no longer exist or are being unlinked, and
 * clients need them to clear local state.
 */
function createJoinRowVisibility(input: {
  db: Adapter;
  schema: DatafnSchema;
  namespace: string;
  actorId: string | undefined;
  /** Records already known to be readable, as [resource, id]. */
  knownReadable?: Iterable<[string, string]>;
}): JoinRowVisibility {
  // A key can map to more than one endpoint pair when relation and resource
  // names collide (join_<from>_<relation>_<to> is not unambiguous). A change
  // carries no relation, so such a row is sent only if it is readable under
  // every pair it could belong to.
  const endpoints = new Map<string, Array<{ from: string; to: string }>>();
  for (const relation of input.schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    const froms = Array.isArray(relation.from) ? relation.from : [relation.from];
    const tos = Array.isArray(relation.to) ? relation.to : [relation.to];
    // Same naming as the mutation path's relationNameFor().
    const name = relation.relation ?? relation.inverse ?? tos[0];
    for (const from of froms) {
      for (const to of tos) {
        const key = getJoinStoreKey(from, name, to);
        const pairs = endpoints.get(key) ?? [];
        pairs.push({ from, to });
        endpoints.set(key, pairs);
      }
    }
  }
  const owner = isNamespaceOwnerActor(input.actorId, input.namespace);
  const cache = new Map<string, boolean>();
  for (const [resource, id] of input.knownReadable ?? []) cache.set(`${resource}\u0000${id}`, true);
  const endpointVisible = async (resource: string | undefined, id: unknown): Promise<boolean> => {
    if (owner) return true;
    if (!resource || !isPrivateShareableResource(input.schema, resource)) return true;
    if (typeof id !== "string" || !input.actorId) return false;
    const key = `${resource}\u0000${id}`;
    let visible = cache.get(key);
    if (visible === undefined) {
      visible = !!(await resolveAccessLevel(input.db, input.schema, resource, id, input.actorId, input.namespace));
      cache.set(key, visible);
    }
    return visible;
  };
  const visible = async (joinKey: string, record: Record<string, unknown> | null): Promise<boolean> => {
    if (owner) return true;
    const pairs = endpoints.get(joinKey);
    if (!pairs) {
      // Unknown join key: only the namespace owner may see it.
      return false;
    }
    const fromId = record?.from;
    const toId = record?.to;
    for (const pair of pairs) {
      const visible =
        (await endpointVisible(pair.from, fromId)) && (await endpointVisible(pair.to, toId));
      if (!visible) return false;
    }
    return true;
  };
  /**
   * Resolves many endpoints of one resource in a batch (owned rows, legacy
   * and SPV2 grants with principals resolved once), so a resource-wide grant
   * does not cost a full access lookup per related record.
   */
  const prefetch = async (resource: string, ids: readonly string[]): Promise<void> => {
    if (owner || !input.actorId || !isPrivateShareableResource(input.schema, resource)) return;
    const pending = [...new Set(ids)].filter((id) => !cache.has(`${resource}\u0000${id}`));
    if (pending.length === 0) return;
    const readable = await batchReadableIds(input.db, resource, pending, input.actorId, input.namespace, () => {
      principals ??= resolveActorPrincipals(input.db, input.namespace, input.actorId!);
      return principals;
    });
    for (const id of pending) cache.set(`${resource}\u0000${id}`, readable.has(id));
  };
  /** Batch-resolves every endpoint of a page of join rows before filtering. */
  const prefetchRows = async (
    rows: Iterable<{ key: string; record: Record<string, unknown> | null }>,
  ): Promise<void> => {
    if (owner) return;
    const idsByResource = new Map<string, string[]>();
    for (const { key, record } of rows) {
      for (const pair of endpoints.get(key) ?? []) {
        for (const [resource, id] of [[pair.from, record?.from], [pair.to, record?.to]] as Array<[string, unknown]>) {
          if (typeof id !== "string") continue;
          const list = idsByResource.get(resource) ?? [];
          list.push(id);
          idsByResource.set(resource, list);
        }
      }
    }
    for (const [resource, ids] of idsByResource) await prefetch(resource, ids);
  };
  let principals: Promise<string[]> | undefined;
  return { visible, prefetch, prefetchRows };
}

type JoinRowVisibility = {
  visible(joinKey: string, record: Record<string, unknown> | null): Promise<boolean>;
  prefetch(resource: string, ids: readonly string[]): Promise<void>;
  prefetchRows(rows: Iterable<{ key: string; record: Record<string, unknown> | null }>): Promise<void>;
};

const SHARE_LEVELS = new Set(["viewer", "editor", "owner"]);

/**
 * The ids among `ids` (records of one private shareable resource) the actor
 * can read, by the access resolver's rules: owner by createdBy, an active
 * legacy grant (per-resource table) or an active SPV2 grant (global table)
 * with a valid level; a grant without resourceId covers every existing record.
 */
async function batchReadableIds(
  db: Adapter,
  resource: string,
  ids: readonly string[],
  actorId: string,
  namespace: string,
  principals: () => Promise<string[]>,
): Promise<Set<string>> {
  const readable = new Set<string>();
  // Only records that still exist can be readable (a grant can outlive them).
  const existing = new Set<string>();
  const actorPrincipal = canonicalizeActorPrincipal(actorId);
  const active = (row: Record<string, unknown>) => row.revokedAt === undefined || row.revokedAt === null;
  const validLevel = (row: Record<string, unknown>) => typeof row.level === "string" && SHARE_LEVELS.has(row.level);
  for (let i = 0; i < ids.length; i += JOIN_BACKFILL_CHUNK) {
    const rows = (await db.findMany({
      model: resource,
      where: [{ field: "id", operator: "in", value: ids.slice(i, i + JOIN_BACKFILL_CHUNK) }],
      namespace,
    })) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (typeof row.id === "string") existing.add(row.id);
      const createdBy = normalizeNonEmptyString(row.createdBy);
      if (typeof row.id === "string" && createdBy &&
        (createdBy === actorId || canonicalizeActorPrincipal(createdBy) === actorPrincipal)) {
        readable.add(row.id);
      }
    }
  }
  const readMode = getSpv2MigrationRuntimeConfig().readMode;
  if (readMode !== "v2") {
    const subjects = new Set([actorId, canonicalizePrincipalFromLegacyUserId(actorId)]);
    let legacy: Array<Record<string, unknown>> = [];
    try {
      legacy = (await db.findMany({ model: getLegacyPermissionsTable(resource), where: [], namespace })) as Array<Record<string, unknown>>;
    } catch {
      // The legacy table may not exist in SPV2-only deployments.
    }
    for (const row of legacy) {
      // Same normalization as resolveAccessLevelFromLegacyV1.
      const userId = normalizeNonEmptyString(row.userId);
      if (!active(row) || !validLevel(row) || !userId || !subjects.has(userId)) continue;
      // As resolveAccessLevelFromLegacyV1: a missing or blank id is resource-wide.
      const resourceId =
        row.resourceId === null || row.resourceId === undefined ? null : normalizeNonEmptyString(row.resourceId);
      if (resourceId === null) return existing;
      readable.add(resourceId);
    }
  }
  if (readMode !== "v1") {
    for (const principalId of await principals()) {
      const grants = (await db.findMany({
        model: GLOBAL_PERMISSIONS_RESOURCE,
        where: [
          { field: "resourceType", operator: "eq", value: resource },
          { field: "resourceNs", operator: "eq", value: namespace },
          { field: "principalId", operator: "eq", value: principalId },
        ],
        namespace,
      })) as Array<Record<string, unknown>>;
      for (const grant of grants) {
        if (!active(grant) || !validLevel(grant)) continue;
        // As resolveAccessLevelFromV2 + resolveEffectiveLevel: a scope row
        // (grantKind "scope" or resourceId null) counts only without a record
        // id; any other row only for the record id it names.
        const resourceId = typeof grant.resourceId === "string" ? grant.resourceId : null;
        const scope = grant.grantKind === "scope" || grant.resourceId === null;
        if (scope) {
          if (resourceId === null) return existing;
          continue;
        }
        if (resourceId !== null) readable.add(resourceId);
      }
    }
  }
  return new Set([...readable].filter((id) => existing.has(id)));
}

/** Every join store key a resource can take part in. */
function joinKeysForResource(schema: DatafnSchema, resourceType: string): string[] {
  const keys: string[] = [];
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    const froms = Array.isArray(relation.from) ? relation.from : [relation.from];
    const tos = Array.isArray(relation.to) ? relation.to : [relation.to];
    const name = relation.relation ?? relation.inverse ?? tos[0];
    if (froms.includes(resourceType)) for (const to of tos) keys.push(getJoinStoreKey(resourceType, name, to));
    if (tos.includes(resourceType)) for (const from of froms) keys.push(getJoinStoreKey(from, name, resourceType));
  }
  return keys;
}

const generatedJoinKeysBySchema = new WeakMap<DatafnSchema, Set<string>>();

function generatedJoinKeys(schema: DatafnSchema): Set<string> {
  let keys = generatedJoinKeysBySchema.get(schema);
  if (!keys) {
    keys = new Set<string>();
    for (const relation of schema.relations ?? []) {
      if (relation.type !== "many-many") continue;
      const froms = Array.isArray(relation.from) ? relation.from : [relation.from];
      const tos = Array.isArray(relation.to) ? relation.to : [relation.to];
      const name = relation.relation ?? relation.inverse ?? tos[0];
      for (const from of froms) for (const to of tos) keys.add(getJoinStoreKey(from, name, to));
    }
    generatedJoinKeysBySchema.set(schema, keys);
  }
  return keys;
}

/**
 * A many-many join change key. A key the schema's relations generate is a
 * join even if a resource has the same name (as before); any other join_*
 * name that is a declared resource is a resource.
 */
function isJoinChangeKey(schema: DatafnSchema, resource: string): boolean {
  if (generatedJoinKeys(schema).has(resource)) return true;
  return resource.startsWith("join_") && !schema.resources.some((r) => r.name === resource);
}

/**
 * DFN-17 follow-up: join rows withheld while the actor could not read an
 * endpoint are sent when a grant makes a record readable. For each many-many
 * relation the record takes part in, its join rows whose other endpoint the
 * actor can also read are emitted as synthetic upserts.
 */
// The same chunk size clone uses: an "in" list plus the namespace stays under
// D1's 100 bound parameters.
const JOIN_BACKFILL_CHUNK = 90;

async function materializeJoinBackfill(
  db: Adapter,
  schema: DatafnSchema,
  actorId: string,
  namespace: string,
  resourceType: string,
  recordIds: readonly string[],
  serverSeq: number,
  wantKey: (key: string) => boolean = () => true,
): Promise<VisibilityChange[]> {
  if (recordIds.length === 0) return [];
  const out: VisibilityChange[] = [];
  // The granted records were already checked by the caller.
  const candidates: Array<{
    key: string;
    record: Record<string, unknown>;
    fromResource: string;
    toResource: string;
  }> = [];
  const visibility = createJoinRowVisibility({
    db,
    schema,
    namespace,
    actorId,
    knownReadable: recordIds.map((id) => [resourceType, id] as [string, string]),
  });
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    const froms = Array.isArray(relation.from) ? relation.from : [relation.from];
    const tos = Array.isArray(relation.to) ? relation.to : [relation.to];
    const name = relation.relation ?? relation.inverse ?? tos[0];
    const fromCol = relation.joinColumns?.from || "from";
    const toCol = relation.joinColumns?.to || "to";
    const sides: Array<{ column: string; isFrom: boolean }> = [];
    // Only read join tables whose keys were requested.
    const keysFor = (isFrom: boolean) =>
      isFrom
        ? tos.map((to) => getJoinStoreKey(resourceType, name, to))
        : froms.map((from) => getJoinStoreKey(from, name, resourceType));
    if (froms.includes(resourceType) && keysFor(true).some(wantKey)) sides.push({ column: fromCol, isFrom: true });
    if (tos.includes(resourceType) && keysFor(false).some(wantKey)) sides.push({ column: toCol, isFrom: false });
    for (const side of sides) {
      const tableName = getRelationJoinTableName(relation, side.isFrom ? resourceType : froms[0]);
      // Batched by id (a resource-wide grant can cover many records). A failed
      // read fails the pull, so the client retries from its cursor instead of
      // moving past the grant without these rows.
      const rows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < recordIds.length; i += JOIN_BACKFILL_CHUNK) {
        const chunk = recordIds.slice(i, i + JOIN_BACKFILL_CHUNK);
        const found = (await db.findMany({
          model: tableName,
          where: [{ field: side.column, operator: "in", value: chunk }],
          namespace,
        })) as Array<Record<string, unknown>>;
        for (const row of found) rows.push(row);
      }
      for (const row of rows) {
        // Read both ids before renaming, so custom columns named "from"/"to"
        // (e.g. joinColumns { from: "note_id", to: "from" }) are not overwritten.
        const fromId = row[fromCol];
        const toId = row[toCol];
        const record: Record<string, unknown> = { ...row };
        delete record[fromCol];
        delete record[toCol];
        record.from = fromId;
        record.to = toId;
        // Polymorphic joins may store their endpoint types; prefer those.
        const storedFrom = typeof record.fromResource === "string" && froms.includes(record.fromResource)
          ? record.fromResource
          : undefined;
        const storedTo = typeof record.toResource === "string" && tos.includes(record.toResource)
          ? record.toResource
          : undefined;
        const fromResource = storedFrom ?? resolveEndpointResource(relation.from, record.from, schema as any);
        const toResource = storedTo ?? resolveEndpointResource(relation.to, record.to, schema as any);
        if (!fromResource || !toResource) continue;
        const key = getJoinStoreKey(fromResource, name, toResource);
        // Unrequested keys are skipped before any endpoint lookup.
        if (!wantKey(key)) continue;
        candidates.push({ key, record, fromResource, toResource });
      }
    }
  }

  // Endpoints are resolved in one batch per resource before filtering.
  const idsByResource = new Map<string, string[]>();
  for (const candidate of candidates) {
    for (const [resource, id] of [
      [candidate.fromResource, candidate.record.from],
      [candidate.toResource, candidate.record.to],
    ] as Array<[string, unknown]>) {
      if (typeof id !== "string") continue;
      const list = idsByResource.get(resource) ?? [];
      list.push(id);
      idsByResource.set(resource, list);
    }
  }
  for (const [resource, ids] of idsByResource) await visibility.prefetch(resource, ids);

  for (const { key, record } of candidates) {
    if (!(await visibility.visible(key, record))) continue;
    out.push({
      serverSeq,
      resource: key,
      id: typeof record.id === "string" ? record.id : `${String(record.from)}:${String(record.to)}`,
      op: "upsert",
      record,
      reason: "grant_backfill",
    });
  }
  return out;
}

function isDataResourceKey(resource: string, schema?: DatafnSchema): boolean {
  if (schema && generatedJoinKeys(schema).has(resource)) return false;
  if (schema?.resources.some((r) => r.name === resource)) return true;
  return !resource.startsWith("join_") && !resource.startsWith("__datafn_");
}

function validateCursor(cursor: string): boolean {
  return /^\d+$/.test(cursor);
}

function parsePermissionGrantRecord(value: unknown): PermissionGrantRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  const resourceType = normalizeNonEmptyString(row.resourceType);
  const resourceNs = normalizeNonEmptyString(row.resourceNs);
  const principalId = normalizeNonEmptyString(row.principalId);
  const level = normalizeNonEmptyString(row.level);
  if (!resourceType || !resourceNs || !principalId || !level) {
    return null;
  }
  const resourceId = row.resourceId === null
    ? null
    : normalizeNonEmptyString(row.resourceId);
  if (row.resourceId !== null && !resourceId) {
    return null;
  }
  return {
    resourceType,
    resourceNs,
    resourceId,
    principalId,
    level,
    grantKind: normalizeNonEmptyString(row.grantKind) ?? undefined,
    revokedAt: typeof row.revokedAt === "number" ? row.revokedAt : null,
  };
}

function parseMembershipRecord(value: unknown): MembershipRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  const actorId = normalizeNonEmptyString(row.actorId);
  const principalId = normalizeNonEmptyString(row.principalId);
  if (!actorId || !principalId) {
    return null;
  }
  return {
    actorId,
    principalId,
    revokedAt: typeof row.revokedAt === "number" ? row.revokedAt : null,
  };
}

async function resolveActorPrincipals(
  db: Adapter,
  namespace: string,
  actorId: string,
): Promise<string[]> {
  const resolved = await resolveEffectivePrincipals({
    namespace,
    actorId,
    store: {
      getDirectMemberships: async ({ namespace: actorNs, actorId: actor }) => {
        const rows = await db.findMany({
          model: PRINCIPAL_MEMBERSHIPS_RESOURCE,
          where: [{ field: "actorId", operator: "eq", value: actor }],
          namespace: actorNs,
        });
        return rows
          .map((row) => row as Record<string, unknown>)
          .filter((row) => isGrantActive(row))
          .map((row) => normalizeNonEmptyString(row.principalId))
          .filter((value): value is string => value !== null);
      },
      getHierarchyParents: async ({ namespace: actorNs, principalIds }) => {
        const edges: Array<{ principalId: string; parentPrincipalId: string }> = [];
        for (const principalId of principalIds) {
          const rows = await db.findMany({
            model: PRINCIPAL_HIERARCHY_RESOURCE,
            where: [{ field: "principalId", operator: "eq", value: principalId }],
            namespace: actorNs,
          });
          for (const row of rows) {
            const edge = row as Record<string, unknown>;
            if (!isGrantActive(edge)) {
              continue;
            }
            const p = normalizeNonEmptyString(edge.principalId);
            const parent = normalizeNonEmptyString(edge.parentPrincipalId);
            if (p && parent) {
              edges.push({ principalId: p, parentPrincipalId: parent });
            }
          }
        }
        return edges;
      },
    },
  });
  return resolved.effectivePrincipals;
}

async function hasActorRecordAccess(
  db: Adapter,
  schema: DatafnSchema,
  resource: string,
  recordId: string,
  actorId: string | undefined,
  namespace: string,
): Promise<boolean> {
  if (!isPrivateShareableResource(schema, resource)) {
    return true;
  }
  if (!actorId) {
    return false;
  }
  const level = await resolveAccessLevel(
    db,
    schema,
    resource,
    recordId,
    actorId,
    namespace,
  );
  return !!level;
}

async function materializeGrantBackfill(
  db: Adapter,
  schema: DatafnSchema,
  actorId: string,
  grant: PermissionGrantRecord,
  requestedResources: Set<string> | null,
  serverSeq: number,
): Promise<VisibilityChange[]> {
  // Records and join rows are scoped independently to what was requested.
  // Canonical requests keep a generated join key's precedence over a resource
  // of the same name; global-cursor pulls (no requested set) backfill records
  // as before.
  const wantRecord = requestedResources
    ? isDataResourceKey(grant.resourceType, schema) && requestedResources.has(grant.resourceType)
    : true;
  const wantJoins =
    !requestedResources ||
    joinKeysForResource(schema, grant.resourceType).some((key) => requestedResources.has(key));
  if (!wantRecord && !wantJoins) {
    return [];
  }

  const out: VisibilityChange[] = [];
  const grantNamespace = grant.resourceNs;
  const joinBackfill = async (recordIds: readonly string[]) => {
    if (!wantJoins) return;
    const wanted = (key: string) => !requestedResources || requestedResources.has(key);
    const joins = await materializeJoinBackfill(db, schema, actorId, grantNamespace, grant.resourceType, recordIds, serverSeq, wanted);
    // Appended one by one: a high fan-out grant can exceed the argument limit of push(...).
    for (const join of joins) {
      if (wanted(join.resource)) out.push(join);
    }
  };

  if (grant.resourceId) {
    const record = await db.findOne({
      model: grant.resourceType,
      where: [{ field: "id", operator: "eq", value: grant.resourceId }],
      namespace: grantNamespace,
    });
    if (record && await hasActorRecordAccess(db, schema, grant.resourceType, grant.resourceId, actorId, grantNamespace)) {
      if (wantRecord) {
        out.push({
          serverSeq,
          resource: grant.resourceType,
          id: grant.resourceId,
          op: "upsert",
          record: record as Record<string, unknown>,
          reason: "grant_backfill",
        });
      }
      await joinBackfill([grant.resourceId]);
    }
    return out;
  }

  const rows = await db.findMany({
    model: grant.resourceType,
    where: [],
    orderBy: [{ field: "id", direction: "asc" }],
    namespace: grantNamespace,
  });

  const visibleIds: string[] = [];
  for (const row of rows) {
    const recordId = normalizeNonEmptyString(row.id);
    if (!recordId) {
      continue;
    }
    if (!await hasActorRecordAccess(db, schema, grant.resourceType, recordId, actorId, grantNamespace)) {
      continue;
    }
    visibleIds.push(recordId);
    if (wantRecord) {
      out.push({
        serverSeq,
        resource: grant.resourceType,
        id: recordId,
        op: "upsert",
        record: row as Record<string, unknown>,
        reason: "grant_backfill",
      });
    }
  }
  // One batched join read for every record the grant made readable.
  await joinBackfill(visibleIds);

  return out;
}

async function materializeRevokeTombstones(
  db: Adapter,
  schema: DatafnSchema,
  actorId: string,
  grant: PermissionGrantRecord,
  requestedResources: Set<string> | null,
  serverSeq: number,
): Promise<VisibilityChange[]> {
  if (requestedResources && !requestedResources.has(grant.resourceType)) {
    return [];
  }

  const out: VisibilityChange[] = [];
  const grantNamespace = grant.resourceNs;

  if (grant.resourceId) {
    const stillVisible = await hasActorRecordAccess(
      db,
      schema,
      grant.resourceType,
      grant.resourceId,
      actorId,
      grantNamespace,
    );
    if (!stillVisible) {
      out.push({
        serverSeq,
        resource: grant.resourceType,
        id: grant.resourceId,
        op: "delete",
        record: null,
        reason: "revoked",
      });
    }
    return out;
  }

  const rows = await db.findMany({
    model: grant.resourceType,
    where: [],
    orderBy: [{ field: "id", direction: "asc" }],
    namespace: grantNamespace,
  });

  for (const row of rows) {
    const recordId = normalizeNonEmptyString(row.id);
    if (!recordId) {
      continue;
    }
    const stillVisible = await hasActorRecordAccess(
      db,
      schema,
      grant.resourceType,
      recordId,
      actorId,
      grantNamespace,
    );
    if (!stillVisible) {
      out.push({
        serverSeq,
        resource: grant.resourceType,
        id: recordId,
        op: "delete",
        record: null,
        reason: "revoked",
      });
    }
  }

  return out;
}

async function getPermissionRecordForDelete(
  changeTracking: ChangeTrackingService,
  change: ChangeEntry,
): Promise<PermissionGrantRecord | null> {
  const prior = await changeTracking.getLatestChangeForRecord({
    resource: GLOBAL_PERMISSIONS_RESOURCE,
    id: change.id,
    atOrBeforeSeq: change.serverSeq - 1,
  });
  if (!prior) {
    return null;
  }
  return parsePermissionGrantRecord(prior.record);
}

async function getMembershipRecordForDelete(
  changeTracking: ChangeTrackingService,
  change: ChangeEntry,
): Promise<MembershipRecord | null> {
  const prior = await changeTracking.getLatestChangeForRecord({
    resource: PRINCIPAL_MEMBERSHIPS_RESOURCE,
    id: change.id,
    atOrBeforeSeq: change.serverSeq - 1,
  });
  if (!prior) {
    return null;
  }
  return parseMembershipRecord(prior.record);
}

async function listActivePrincipalGrants(
  db: Adapter,
  namespace: string,
  principalId: string,
): Promise<PermissionGrantRecord[]> {
  const rows = await db.findMany({
    model: GLOBAL_PERMISSIONS_RESOURCE,
    where: [{ field: "principalId", operator: "eq", value: principalId }],
    namespace,
  });
  return rows
    .map((row) => parsePermissionGrantRecord(row))
    .filter((grant): grant is PermissionGrantRecord => !!grant)
    .filter((grant) => grant.revokedAt === null || grant.revokedAt === undefined);
}

function finalizeVisibilityChanges(changes: VisibilityChange[]): VisibilityChange[] {
  const sorted = [...changes].sort((a, b) => {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
    const resourceCmp = a.resource.localeCompare(b.resource);
    if (resourceCmp !== 0) {
      return resourceCmp;
    }
    const idCmp = a.id.localeCompare(b.id);
    if (idCmp !== 0) {
      return idCmp;
    }
    // Apply upsert before delete so delete deterministically wins on exact tie
    if (a.op === b.op) {
      return 0;
    }
    return a.op === "upsert" ? -1 : 1;
  });

  const deduped = new Map<string, VisibilityChange>();
  for (const change of sorted) {
    deduped.set(`${change.resource}:${change.id}`, change);
  }

  return Array.from(deduped.values()).sort((a, b) => {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
    const resourceCmp = a.resource.localeCompare(b.resource);
    if (resourceCmp !== 0) {
      return resourceCmp;
    }
    return a.id.localeCompare(b.id);
  });
}

async function buildActorFeedEffects(params: {
  actorId: string;
  schema: DatafnSchema;
  db: Adapter;
  namespace: string;
  changeTracking: ChangeTrackingService;
  feedChanges: ChangeEntry[];
  requestedResources: Set<string> | null;
}): Promise<{
  actorFeed: ActorFeedEntry[];
  visibilityChanges: VisibilityChange[];
  latestFeedSeq: number;
}> {
  const actorPrincipal = canonicalizeActorPrincipal(params.actorId);
  const currentPrincipals = new Set(
    await resolveActorPrincipals(params.db, params.namespace, params.actorId),
  );
  currentPrincipals.add(actorPrincipal);

  const actorFeed: ActorFeedEntry[] = [];
  const visibilityChanges: VisibilityChange[] = [];
  const actorMembershipPrincipals = new Set<string>();
  let latestFeedSeq = 0;

  const orderedFeed = [...params.feedChanges].sort(
    (a, b) => a.serverSeq - b.serverSeq,
  );

  for (const change of orderedFeed) {
    latestFeedSeq = Math.max(latestFeedSeq, change.serverSeq);

    if (change.resource === GLOBAL_PERMISSIONS_RESOURCE) {
      const permission = change.record
        ? parsePermissionGrantRecord(change.record)
        : await getPermissionRecordForDelete(params.changeTracking, change);
      if (!permission) {
        continue;
      }

      const relevantPrincipal =
        permission.principalId === actorPrincipal ||
        currentPrincipals.has(permission.principalId) ||
        actorMembershipPrincipals.has(permission.principalId);
      if (!relevantPrincipal) {
        continue;
      }

      actorFeed.push({
        serverSeq: change.serverSeq,
        type: change.op === "delete" ? "permission_revoked" : "permission_granted",
        principalId: permission.principalId,
        resourceType: permission.resourceType,
        resourceId: permission.resourceId,
      });

      if (change.op === "delete") {
        appendAll(
          visibilityChanges,
          await materializeRevokeTombstones(
            params.db,
            params.schema,
            params.actorId,
            permission,
            params.requestedResources,
            change.serverSeq,
          ),
        );
      } else {
        appendAll(
          visibilityChanges,
          await materializeGrantBackfill(
            params.db,
            params.schema,
            params.actorId,
            permission,
            params.requestedResources,
            change.serverSeq,
          ),
        );
      }
      continue;
    }

    if (change.resource === PRINCIPAL_MEMBERSHIPS_RESOURCE) {
      const membership = change.record
        ? parseMembershipRecord(change.record)
        : await getMembershipRecordForDelete(params.changeTracking, change);
      if (!membership || membership.actorId !== params.actorId) {
        continue;
      }

      actorMembershipPrincipals.add(membership.principalId);
      actorFeed.push({
        serverSeq: change.serverSeq,
        type: change.op === "delete" ? "membership_removed" : "membership_added",
        principalId: membership.principalId,
      });

      const grants = await listActivePrincipalGrants(
        params.db,
        params.namespace,
        membership.principalId,
      );

      for (const grant of grants) {
        if (change.op === "delete") {
          appendAll(
            visibilityChanges,
            await materializeRevokeTombstones(
              params.db,
              params.schema,
              params.actorId,
              grant,
              params.requestedResources,
              change.serverSeq,
            ),
          );
        } else {
          appendAll(
            visibilityChanges,
            await materializeGrantBackfill(
              params.db,
              params.schema,
              params.actorId,
              grant,
              params.requestedResources,
              change.serverSeq,
            ),
          );
        }
      }
      continue;
    }

    if (change.resource === PRINCIPAL_HIERARCHY_RESOURCE) {
      const row = (change.record ?? {}) as Record<string, unknown>;
      const principalId = normalizeNonEmptyString(row.principalId);
      const parentPrincipalId = normalizeNonEmptyString(row.parentPrincipalId);
      if (
        !principalId ||
        !parentPrincipalId ||
        (!currentPrincipals.has(principalId) && !currentPrincipals.has(parentPrincipalId))
      ) {
        continue;
      }

      actorFeed.push({
        serverSeq: change.serverSeq,
        type: "hierarchy_changed",
        principalId,
      });
    }
  }

  return {
    actorFeed,
    visibilityChanges: finalizeVisibilityChanges(visibilityChanges),
    latestFeedSeq,
  };
}

function compareCanonicalChangeEntries(
  a: { resource: string; change: ChangeEntry },
  b: { resource: string; change: ChangeEntry },
): number {
  if (a.change.serverSeq !== b.change.serverSeq) {
    return a.change.serverSeq - b.change.serverSeq;
  }
  const resourceCmp = a.resource.localeCompare(b.resource);
  if (resourceCmp !== 0) {
    return resourceCmp;
  }
  return a.change.id.localeCompare(b.change.id);
}

/**
 * PERF-002: Deterministic bounded k-way merge for canonical pull windows.
 * Avoids materializing a globally flattened/sorted array.
 */
export function mergeCanonicalChangeStreamsBounded(
  streams: Array<{ resource: string; changes: ChangeEntry[] }>,
  limit: number,
): {
  merged: Array<{ resource: string; change: ChangeEntry }>;
  latestCursorPerResource: Record<string, number>;
  hasMore: boolean;
  peakWindow: number;
} {
  const heads = streams
    .filter((stream) => stream.changes.length > 0)
    .map((stream) => ({ resource: stream.resource, changes: stream.changes, index: 0 }));

  const merged: Array<{ resource: string; change: ChangeEntry }> = [];
  const latestCursorPerResource: Record<string, number> = Object.create(null);
  let peakWindow = heads.length;

  while (heads.length > 0 && merged.length < limit) {
    let bestIdx = 0;
    for (let idx = 1; idx < heads.length; idx++) {
      const candidate = {
        resource: heads[idx].resource,
        change: heads[idx].changes[heads[idx].index],
      };
      const best = {
        resource: heads[bestIdx].resource,
        change: heads[bestIdx].changes[heads[bestIdx].index],
      };
      if (compareCanonicalChangeEntries(candidate, best) < 0) {
        bestIdx = idx;
      }
    }

    const selected = heads[bestIdx];
    const change = selected.changes[selected.index];
    merged.push({ resource: selected.resource, change });
    latestCursorPerResource[selected.resource] = Math.max(
      latestCursorPerResource[selected.resource] || 0,
      change.serverSeq,
    );

    selected.index += 1;
    if (selected.index >= selected.changes.length) {
      heads.splice(bestIdx, 1);
    }
    peakWindow = Math.max(peakWindow, heads.length + merged.length);
  }

  return {
    merged,
    latestCursorPerResource,
    hasMore: heads.length > 0,
    peakWindow,
  };
}

export async function executePull(
  request: PullRequest,
  schema: DatafnSchema,
  db: Adapter,
  namespace: string,
  sequenceStore?: SequenceStore,
  maxPullLimit?: number,
): Promise<PullResult> {
  // Validate clientId (common to both protocols)
  if (!request.clientId || typeof request.clientId !== "string") {
    return {
      ok: false,
      changes: [],
      nextCursor: null,
      error: {
        code: "DFQL_INVALID",
        message: "Invalid DFQL: clientId must be string",
        details: { path: "clientId" },
      },
    } as PullResultGlobalCursor;
  }

  if (isGlobalCursorPull(request)) {
    return executePullGlobalCursor(request, schema, db, namespace, sequenceStore);
  }
  return executePullCanonical(
    request as PullRequestCanonical,
    schema,
    db,
    namespace,
    sequenceStore,
    maxPullLimit,
  );
}

async function executePullGlobalCursor(
  request: PullRequestGlobalCursor,
  schema: DatafnSchema,
  db: Adapter,
  namespace: string,
  sequenceStore?: SequenceStore,
): Promise<PullResultGlobalCursor> {
  if (typeof request.cursor !== "string" || !validateCursor(request.cursor)) {
    return {
      ok: false,
      changes: [],
      nextCursor: null,
      error: {
        code: "DFQL_INVALID",
        message: "Invalid DFQL: cursor must be an integer string",
        details: { path: "cursor" },
      },
    };
  }

  const limit = request.limit ?? 100;
  if (!Number.isInteger(limit) || limit <= 0) {
    return {
      ok: false,
      changes: [],
      nextCursor: null,
      error: {
        code: "DFQL_INVALID",
        message: "Invalid DFQL: limit must be a positive integer",
        details: { path: "limit" },
      },
    };
  }

  const changeTracking = new ChangeTrackingService(db, namespace, sequenceStore);
  const sinceSeq = parseInt(request.cursor, 10);
  const rawChanges = await changeTracking.getGlobalChanges({
    sinceSeq,
    limit,
  });

  const actorId = normalizeNonEmptyString((request as { actorId?: string }).actorId) ?? undefined;

  const visibleChanges: Array<{
    serverSeq: number;
    resource: string;
    id: string;
    op: "upsert" | "delete";
    record: Record<string, unknown> | null;
    reason?: "revoked" | "grant_backfill";
  }> = [];

  const feedChanges: ChangeEntry[] = [];
  const joinRowVisible = createJoinRowVisibility({ db, schema, namespace, actorId });
  // One batched access check per endpoint resource for the whole page.
  await joinRowVisible.prefetchRows(
    rawChanges
      .filter((change) => isJoinChangeKey(schema, change.resource) && change.op !== "delete")
      .map((change) => ({ key: change.resource, record: change.record })),
  );
  for (const change of rawChanges) {
    if (isFeedResource(change.resource)) {
      feedChanges.push(change);
      continue;
    }

    if (
      isJoinChangeKey(schema, change.resource) &&
      change.op !== "delete" &&
      !(await joinRowVisible.visible(change.resource, change.record))
    ) {
      continue;
    }

    if (
      isDataResourceKey(change.resource, schema) &&
      isPrivateShareableResource(schema, change.resource)
    ) {
      if (!actorId) {
        continue;
      }
      if (change.op === "delete") {
        // keep deletes for private resources to clear stale local state deterministically
        visibleChanges.push({
          serverSeq: change.serverSeq,
          resource: change.resource,
          id: change.id,
          op: "delete",
          record: null,
        });
        continue;
      }
      const visible = await hasActorRecordAccess(
        db,
        schema,
        change.resource,
        change.id,
        actorId,
        namespace,
      );
      if (!visible) {
        continue;
      }
    }

    visibleChanges.push({
      serverSeq: change.serverSeq,
      resource: change.resource,
      id: change.id,
      op: change.op === "delete" ? "delete" : "upsert",
      record: change.op === "delete" ? null : change.record,
    });
  }

  let actorFeed: ActorFeedEntry[] | undefined;
  if (actorId) {
    const feedEffects = await buildActorFeedEffects({
      actorId,
      schema,
      db,
      namespace,
      changeTracking,
      feedChanges,
      requestedResources: null,
    });
    if (feedEffects.actorFeed.length > 0) {
      actorFeed = feedEffects.actorFeed;
    }
    const alreadySent = new Set(
      visibleChanges
        .filter((change) => change.op === "upsert" && isJoinChangeKey(schema, change.resource))
        .map((change) => `${change.resource}\u0000${change.id}`),
    );
    for (const synthetic of feedEffects.visibilityChanges) {
      // A join row already in this page needs no backfill copy.
      if (
        synthetic.op === "upsert" &&
        isJoinChangeKey(schema, synthetic.resource) &&
        alreadySent.has(`${synthetic.resource}\u0000${synthetic.id}`)
      ) {
        continue;
      }
      visibleChanges.push({
        serverSeq: synthetic.serverSeq,
        resource: synthetic.resource,
        id: synthetic.id,
        op: synthetic.op,
        record: synthetic.record,
        reason: synthetic.reason,
      });
    }
  }

  visibleChanges.sort((a, b) => {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
    const resourceCmp = a.resource.localeCompare(b.resource);
    if (resourceCmp !== 0) {
      return resourceCmp;
    }
    return a.id.localeCompare(b.id);
  });

  let nextCursor: string | null = null;
  if (rawChanges.length > 0) {
    nextCursor = String(rawChanges[rawChanges.length - 1].serverSeq);
  }

  return {
    ok: true,
    changes: visibleChanges,
    nextCursor,
    actorFeed,
  };
}

async function executePullCanonical(
  request: PullRequestCanonical,
  schema: DatafnSchema,
  db: Adapter,
  namespace: string,
  sequenceStore?: SequenceStore,
  maxPullLimit?: number,
): Promise<PullResultCanonical> {
  if (!request.cursors || typeof request.cursors !== "object") {
    return {
      ok: false,
      records: {},
      deleted: {},
      cursors: {},
      error: {
        code: "DFQL_INVALID",
        message: "Invalid DFQL: cursors must be an object",
        details: { path: "cursors" },
      },
    };
  }

  for (const [resource, cursor] of Object.entries(request.cursors)) {
    if (typeof cursor !== "string" || !validateCursor(cursor)) {
      return {
        ok: false,
        records: {},
        deleted: {},
        cursors: {},
        error: {
          code: "DFQL_INVALID",
          message: "Invalid DFQL: cursor must be an integer string",
          details: { path: `cursors.${resource}` },
        },
      };
    }
  }

  const requestLimit = request.limit ?? 200;
  if (!Number.isInteger(requestLimit) || requestLimit <= 0) {
    return {
      ok: false,
      records: {},
      deleted: {},
      cursors: {},
      error: {
        code: "DFQL_INVALID",
        message: "Invalid DFQL: limit must be a positive integer",
        details: { path: "limit" },
      },
    };
  }

  const effectiveMaxPullLimit = maxPullLimit && maxPullLimit > 0 ? maxPullLimit : 1000;
  const limit = Math.min(requestLimit, effectiveMaxPullLimit);

  const changeTracking = new ChangeTrackingService(db, namespace, sequenceStore);
  const actorId = normalizeNonEmptyString((request as { actorId?: string }).actorId) ?? undefined;

  const requestedResourceKeys = Object.keys(request.cursors).filter(
    (resource) => resource !== ACTOR_FEED_CURSOR_KEY,
  );

  const records: Record<string, Array<Record<string, unknown>>> = Object.create(null);
  const merged: Record<string, Array<Record<string, unknown>>> = Object.create(null);
  const deleted: Record<string, string[]> = Object.create(null);
  const joins: Record<string, { upsert: Array<Record<string, unknown>>; delete: Array<{ from: string; to: string }> }> = Object.create(null);
  const cursors: Record<string, string> = Object.create(null);

  for (const resource of requestedResourceKeys) {
    if (isDataResourceKey(resource, schema)) {
      records[resource] = [];
      deleted[resource] = [];
    }
    cursors[resource] = request.cursors[resource];
  }
  if (request.cursors[ACTOR_FEED_CURSOR_KEY] !== undefined) {
    cursors[ACTOR_FEED_CURSOR_KEY] = request.cursors[ACTOR_FEED_CURSOR_KEY];
  }

  const resourceEntries = requestedResourceKeys.filter(
    (resource) => resource !== ACTOR_FEED_CURSOR_KEY,
  ).map((resource) => [resource, request.cursors[resource]] as const);

  const allResourceChanges = await Promise.all(
    resourceEntries.map(async ([resource, cursor]) => {
      const sinceSeq = parseInt(cursor, 10);
      const changes = await changeTracking.getChangesSince({
        resource,
        sinceSeq,
        limit: limit + 1,
      });
      return { resource, changes };
    }),
  );
  const {
    merged: limitedChanges,
    latestCursorPerResource,
    hasMore: baseHasMore,
  } = mergeCanonicalChangeStreamsBounded(allResourceChanges, limit);

  const joinRowVisible = createJoinRowVisibility({ db, schema, namespace, actorId });
  if (request.includeJoins) {
    // One batched access check per endpoint resource for the whole page.
    await joinRowVisible.prefetchRows(
      limitedChanges
        .filter(({ resource, change }) => isJoinChangeKey(schema, resource) && change.op !== "delete")
        .map(({ resource, change }) => ({ key: resource, record: change.record })),
    );
  }
  // Join change ids already in this page, so grant backfill does not repeat them.
  const sentJoinIds = new Set<string>();
  for (const { resource, change } of limitedChanges) {
    if (isJoinChangeKey(schema, resource)) {
      if (!joins[resource]) {
        joins[resource] = { upsert: [], delete: [] };
      }
      if ((change.op === "upsert" || change.op === "insert" || change.op === "replace") && change.record) {
        // Joins are only returned with includeJoins; skip the lookups otherwise.
        if (!request.includeJoins) continue;
        if (!(await joinRowVisible.visible(resource, change.record))) continue;
        joins[resource].upsert.push(change.record);
        sentJoinIds.add(`${resource}\u0000${change.id}`);
      } else if (change.op === "delete") {
        const from = normalizeNonEmptyString((change.record as Record<string, unknown> | null)?.from)
          ?? change.id.split(":")[0];
        const to = normalizeNonEmptyString((change.record as Record<string, unknown> | null)?.to)
          ?? change.id.split(":")[1];
        joins[resource].delete.push({ from, to });
      }
      continue;
    }

    if (!isDataResourceKey(resource, schema)) {
      continue;
    }

    const isPrivate = isPrivateShareableResource(schema, resource);
    if (isPrivate && !actorId) {
      continue;
    }

    if ((change.op === "merge") && change.record) {
      if (isPrivate) {
        const visible = await hasActorRecordAccess(
          db,
          schema,
          resource,
          change.id,
          actorId,
          namespace,
        );
        if (!visible) {
          continue;
        }
      }
      if (!merged[resource]) {
        merged[resource] = [];
      }
      merged[resource].push(change.record);
      continue;
    }

    if ((change.op === "insert" || change.op === "replace" || change.op === "upsert") && change.record) {
      if (isPrivate) {
        const visible = await hasActorRecordAccess(
          db,
          schema,
          resource,
          change.id,
          actorId,
          namespace,
        );
        if (!visible) {
          continue;
        }
      }
      records[resource].push(change.record);
      continue;
    }

    if (change.op === "delete") {
      deleted[resource].push(change.id);
    }
  }

  let actorFeed: ActorFeedEntry[] | undefined;
  let feedHasMore = false;
  if (actorId) {
    // Record keys and join keys: grant backfill returns each only when
    // requested (join keys only when the request includes joins).
    const requestedResources = new Set(
      requestedResourceKeys.filter(
        (resource) =>
          isDataResourceKey(resource, schema) ||
          (request.includeJoins === true && isJoinChangeKey(schema, resource)),
      ),
    );
    const actorFeedCursor = request.cursors[ACTOR_FEED_CURSOR_KEY]
      ?? Object.values(request.cursors).sort((a, b) => Number(a) - Number(b))[0]
      ?? "0";
    const feedChanges = await changeTracking.getChangesForResourcesSince({
      resources: [...ACTOR_FEED_RESOURCES],
      sinceSeq: parseInt(actorFeedCursor, 10),
      limit: limit + 1,
    });
    feedHasMore = feedChanges.length > limit;

    const feedEffects = await buildActorFeedEffects({
      actorId,
      schema,
      db,
      namespace,
      changeTracking,
      feedChanges: feedChanges.slice(0, limit),
      requestedResources,
    });

    if (feedEffects.actorFeed.length > 0) {
      actorFeed = feedEffects.actorFeed;
    }

    for (const synthetic of feedEffects.visibilityChanges) {
      if (isJoinChangeKey(schema, synthetic.resource)) {
        if (synthetic.op === "upsert" && synthetic.record) {
          if (!joins[synthetic.resource]) {
            joins[synthetic.resource] = { upsert: [], delete: [] };
          }
          // Change ids are the join's composite id (identity metadata
          // included), the same for change-log rows and backfilled rows.
          const key = `${synthetic.resource}\u0000${synthetic.id}`;
          if (!sentJoinIds.has(key)) {
            sentJoinIds.add(key);
            joins[synthetic.resource].upsert.push(synthetic.record);
          }
        }
        continue;
      }
      if (!records[synthetic.resource]) {
        records[synthetic.resource] = [];
      }
      if (!deleted[synthetic.resource]) {
        deleted[synthetic.resource] = [];
      }
      if (synthetic.op === "upsert" && synthetic.record) {
        records[synthetic.resource].push(synthetic.record);
      } else if (synthetic.op === "delete") {
        deleted[synthetic.resource].push(synthetic.id);
      }
    }

    if (feedEffects.latestFeedSeq > 0) {
      cursors[ACTOR_FEED_CURSOR_KEY] = String(feedEffects.latestFeedSeq);
    }
  }

  for (const [resource, latestSeq] of Object.entries(latestCursorPerResource)) {
    cursors[resource] = String(latestSeq);
  }

  for (const resource of Object.keys(records)) {
    const byId = new Map<string, Record<string, unknown>>();
    for (const record of records[resource]) {
      const id = normalizeNonEmptyString(record.id);
      if (!id) {
        continue;
      }
      byId.set(id, { ...record, id });
    }
    records[resource] = Array.from(byId.values()).sort((a, b) =>
      String(a.id).localeCompare(String(b.id)),
    );
  }

  for (const resource of Object.keys(merged)) {
    const byId = new Map<string, Record<string, unknown>>();
    for (const record of merged[resource]) {
      const id = normalizeNonEmptyString(record.id);
      if (!id) {
        continue;
      }
      const existing = byId.get(id) ?? { id };
      byId.set(id, { ...existing, ...record, id });
    }
    merged[resource] = Array.from(byId.values()).sort((a, b) =>
      String(a.id).localeCompare(String(b.id)),
    );
  }

  for (const resource of Object.keys(deleted)) {
    deleted[resource] = Array.from(new Set(deleted[resource])).sort((a, b) =>
      a.localeCompare(b),
    );
  }

  for (const resource of Object.keys(joins)) {
    joins[resource].upsert.sort((a, b) =>
      String(a.id ?? `${a.from}:${a.to}`).localeCompare(
        String(b.id ?? `${b.from}:${b.to}`),
      ),
    );
    joins[resource].delete.sort((a, b) => {
      const aKey = `${a.from}:${a.to}`;
      const bKey = `${b.from}:${b.to}`;
      return aKey.localeCompare(bKey);
    });
  }

  const result: PullResultCanonical = {
    ok: true,
    records,
    deleted,
    cursors,
    hasMore: baseHasMore || feedHasMore,
  };

  if (Object.keys(merged).length > 0) {
    result.merged = merged;
  }

  if (request.includeJoins && Object.keys(joins).length > 0) {
    result.joins = joins;
  }

  if (actorFeed && actorFeed.length > 0) {
    result.actorFeed = actorFeed;
  }

  return result;
}
