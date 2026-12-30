/**
 * Offline Mutation Logic
 *
 * Handles offline mutations by:
 * 1. Appending to offline changelog
 * 2. Performing optimistic local write to storage
 * 3. Supporting relation mutations (relate, modifyRelation, unrelate)
 */

import type {
  DatafnRelationDeletePolicy,
  DatafnRelationDirection,
  DatafnRelationSchema,
  DatafnSchema,
} from "@datafn/core";
import { OPTIMISTIC_TRANSACTION_ESCAPED, OptimisticTransactionCommittedError, type DatafnChangelogEntry, type DatafnStorageAdapter } from "../storage.js";
import { createClientError } from "../errors.js";
import { detachedByRelate, detachedParents } from "../sync/outboxOrdering.js";
import {
  endpointIncludes,
  endpointList,
  findRelationMatch,
  firstEndpoint,
  relationFkFieldForManyOne,
  getJoinStoreKey,
  htreeLinkClosesCycle,
  linkedHtreeChildren,
  normalizeRelationPayload,
  resolveEndpointResource,
  resourceRequiresAncestorInactive,
} from "@datafn/core";
import {
  assertNoSystemFieldWrite,
  injectCapabilityFieldsForOptimisticRecord,
  sanitizeCapabilityReadonlyFields,
} from "../capability-fields.js";

function htreeFkField(relation: { fkField?: string; foreignKey?: string; inverse?: string }): string {
  return relation.fkField || relation.foreignKey || relation.inverse || "parentId";
}

function htreePathField(relation: { pathField?: string }): string {
  return relation.pathField || "parentPath";
}

function fkResourceFieldForRelation(
  relation: DatafnRelationSchema,
  side: "from" | "to",
): string {
  if (relation.fkResourceField) return relation.fkResourceField;
  if (relation.type === "htree") {
    return `${htreeFkField(relation).replace(/Id$/, "")}Resource`;
  }
  const base = side === "to"
    ? (relation.relation || "target")
    : (relation.inverse || relation.relation || "source");
  return `${base.replace(/Id$/, "")}Resource`;
}

function endpointIsPolymorphic(endpoint: string | readonly string[]): boolean {
  return (typeof endpoint === "string" ? [endpoint] : [...endpoint]).length > 1;
}

function fkResourcePatch(
  relation: DatafnRelationSchema,
  side: "from" | "to",
  resource: string | null,
): Record<string, unknown> {
  const endpoint = side === "to" ? relation.to : relation.from;
  if (!endpointIsPolymorphic(endpoint)) return {};
  return { [fkResourceFieldForRelation(relation, side)]: resource };
}

function resolveManyManyJoin(
  schema: DatafnSchema,
  relation: DatafnRelationSchema,
  direction: DatafnRelationDirection,
  resource: string,
  id: string,
  targetId: string,
  path: string,
) {
  const relationName = relation.relation || "";
  if (!relationName) {
    throw createClientError("DFQL_INVALID", "many-many relation requires relation name", { path });
  }

  const fromId = direction === "forward" ? id : targetId;
  const toId = direction === "forward" ? targetId : id;
  const fromResource =
    direction === "forward"
      ? resource
      : resolveEndpointResource(relation.from, targetId, schema);
  const toResource =
    direction === "forward"
      ? resolveEndpointResource(relation.to, targetId, schema)
      : resource;

  if (!fromResource || !toResource) {
    throw createClientError("DFQL_INVALID", `Invalid relation target: ${targetId}`, { path });
  }

  return {
    fromId,
    toId,
    fromResource,
    toResource,
    joinStore: getJoinStoreKey(fromResource, relationName, toResource),
  };
}

function joinHtreePath(parentPath: unknown, parentId: string | null): string {
  if (!parentId) return "";
  return typeof parentPath === "string" && parentPath.length > 0
    ? `${parentPath}-${parentId}`
    : parentId;
}

function isRecordInactive(record: Record<string, unknown> | null | undefined): boolean {
  return Boolean(
    record &&
    (record.isArchived === true ||
      (record.trashedAt !== null && record.trashedAt !== undefined)),
  );
}

function isRecordEffectivelyInactive(record: Record<string, unknown> | null | undefined): boolean {
  return isRecordInactive(record) || record?.isAncestorInactive === true;
}

function dependentEndpoint(relation: DatafnRelationSchema): string | readonly string[] {
  return relation.type === "many-one" ? relation.from : relation.to;
}

async function resolveAncestorInactive(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  record: Record<string, unknown>,
): Promise<boolean> {
  for (const relation of schema.relations ?? []) {
    if (relation.inheritsInactive !== true) continue;
    if (!endpointIncludes(dependentEndpoint(relation), resource)) continue;
    if (relation.type === "htree") {
      const parentId = record[htreeFkField(relation)];
      if (typeof parentId !== "string" || parentId.length === 0) continue;
      const parent = await storage.getRecord(resolveEndpointResource(relation.from, parentId, schema) ?? resource, parentId);
      const pathField = htreePathField(relation);
      const path = record[pathField];
      if (typeof path === "string" && path !== joinHtreePath(parent?.[pathField], parentId)) continue;
      if (isRecordEffectivelyInactive(parent) && !await htreeLinkClosesCycle(relation, record, (id) =>
        storage.getRecord(resource, id))) return true;
    } else if (relation.type === "many-one") {
      const parentId = record[relationFkFieldForManyOne(relation)];
      if (typeof parentId !== "string" || parentId.length === 0) continue;
      const parent = await storage.getRecord(resolveEndpointResource(relation.to, parentId, schema) ?? firstEndpoint(relation.to), parentId);
      if (isRecordEffectivelyInactive(parent)) return true;
    } else if (relation.type === "one-many") {
      const parentId = record[relation.fkField || relation.foreignKey || relation.inverse || `${firstEndpoint(relation.from)}Id`];
      if (typeof parentId !== "string" || parentId.length === 0) continue;
      const parent = await storage.getRecord(resolveEndpointResource(relation.from, parentId, schema) ?? firstEndpoint(relation.from), parentId);
      if (isRecordEffectivelyInactive(parent)) return true;
    }
  }
  return false;
}

async function updateAncestorInactive(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  record: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (!resourceRequiresAncestorInactive(schema.relations, resource)) return null;
  const next = await resolveAncestorInactive(storage, schema, resource, record);
  if (record.isAncestorInactive === next) return null;
  const updated = { ...record, isAncestorInactive: next };
  await storage.upsertRecord(resource, updated);
  return updated;
}

async function applyInactivePropagation(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  seeds: Array<{ resource: string; id: string }>,
): Promise<void> {
  const queue: Array<{ resource: string; id: string; changed?: boolean }> = [...seeds];
  // An unchanged visit can discover stale descendants. Allow one more visit
  // if another relation changes the row's flag later in the same pass.
  const processed = new Map<string, boolean>();
  while (queue.length > 0) {
    const seed = queue.shift();
    if (!seed) continue;
    const key = `${seed.resource}:${seed.id}`;
    const previous = processed.get(key);
    if (previous === true || (previous === false && !seed.changed)) continue;
    processed.set(key, seed.changed === true);
    const record = await storage.getRecord(seed.resource, seed.id);
    if (!record) continue;
    const updated = await updateAncestorInactive(storage, schema, seed.resource, record);
    if (updated) processed.set(key, true);
    const source = updated ?? record;
    for (const relation of schema.relations ?? []) {
      if (relation.inheritsInactive !== true) continue;
      if (relation.type === "htree" && endpointIncludes(relation.from, seed.resource)) {
        const targetResource = firstEndpoint(relation.to);
        const pathField = htreePathField(relation);
        const childPath = joinHtreePath(source[pathField], seed.id);
        const rows = await storage.listRecords(targetResource);
        const children = [
          ...rows.filter((child) => child[pathField] === childPath),
          ...linkedHtreeChildren(relation, rows, seed.id),
        ];
        for (const child of children) {
          const changed = await updateAncestorInactive(storage, schema, targetResource, child);
          // Legacy linked rows can still have stale descendants even when their own flag is current.
          if (changed || child[pathField] == null) {
            queue.push({ resource: targetResource, id: child.id as string, changed: changed !== null });
          }
        }
      } else if (relation.type === "many-one" && endpointIncludes(relation.to, seed.resource)) {
        const fkField = relationFkFieldForManyOne(relation);
        for (const childResource of typeof relation.from === "string" ? [relation.from] : relation.from) {
          const children = await storage.findRecords(childResource, fkField, seed.id);
          for (const child of children) {
            const changed = await updateAncestorInactive(storage, schema, childResource, child);
            if (changed) queue.push({ resource: childResource, id: child.id as string, changed: true });
          }
        }
      } else if (relation.type === "one-many" && endpointIncludes(relation.from, seed.resource)) {
        const fkField = relation.fkField || relation.foreignKey || relation.inverse || `${firstEndpoint(relation.from)}Id`;
        for (const childResource of typeof relation.to === "string" ? [relation.to] : relation.to) {
          const children = await storage.findRecords(childResource, fkField, seed.id);
          for (const child of children) {
            const changed = await updateAncestorInactive(storage, schema, childResource, child);
            if (changed) queue.push({ resource: childResource, id: child.id as string, changed: true });
          }
        }
      }
    }
  }
}

function collectInactivePropagationSeeds(
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Array<{ resource: string; id: string }> {
  const seeds = new Map<string, { resource: string; id: string }>();
  const addSeed = (resource: string | undefined, id: string | undefined) => {
    if (!resource || !id) return;
    seeds.set(`${resource}:${id}`, { resource, id });
  };
  const resource = mutation.resource as string | undefined;
  const id = mutation.id as string | undefined;
  addSeed(resource, id);
  const relations = mutation.relations as Record<string, unknown> | undefined;
  if (!resource || !relations) return [...seeds.values()];
  for (const [relationName, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, relationName);
    if (!match) continue;
    const { relation, direction } = match;
    if (relation.inheritsInactive !== true && relation.type !== "htree") continue;
    const targetEndpoint = direction === "forward" ? relation.to : relation.from;
    for (const item of normalizeRelationPayload(payload)) {
      addSeed(resolveEndpointResource(targetEndpoint, item.toId, schema) ?? firstEndpoint(targetEndpoint), item.toId);
    }
  }
  return [...seeds.values()];
}

function relationDeletePolicy(
  relation: DatafnRelationSchema,
  side: "from" | "to",
): DatafnRelationDeletePolicy | undefined {
  const policy = relation.onDelete;
  if (typeof policy === "string") return policy;
  if (policy && typeof policy === "object") return policy[side];
  return undefined;
}

function fkFieldForOneMany(relation: DatafnRelationSchema): string {
  return relation.fkField || relation.foreignKey || relation.inverse || `${firstEndpoint(relation.from)}Id`;
}

function relationDeletePolicyLabel(relation: DatafnRelationSchema): string {
  return relation.relation ?? relation.inverse ?? relation.type;
}

function throwRelationRestricted(
  deletedId: string,
  relation: DatafnRelationSchema,
): never {
  return createClientError(
    "RELATION_RESTRICTED",
    `Cannot delete ${deletedId}; relation "${relationDeletePolicyLabel(relation)}" still references it`,
    { path: "id" },
  );
}

async function findFkPolicyRows(
  storage: DatafnStorageAdapter,
  resources: string[],
  fkField: string,
  deletedId: string,
  resourceField?: string,
  deletedResource?: string,
): Promise<Array<{ resource: string; row: Record<string, unknown> }>> {
  const rows: Array<{ resource: string; row: Record<string, unknown> }> = [];
  for (const resource of resources) {
    const candidates = await storage.findRecords(resource, fkField, deletedId);
    for (const row of candidates) {
      if (
        resourceField &&
        deletedResource &&
        row[resourceField] !== deletedResource
      ) {
        continue;
      }
      rows.push({ resource, row });
    }
  }
  return rows;
}

async function listManyManyRowsForDeletedResource(
  storage: DatafnStorageAdapter,
  relation: DatafnRelationSchema,
  resource: string,
  id: string,
  side: "from" | "to",
): Promise<Array<{ joinStore: string; row: Record<string, unknown> }>> {
  const relationName = relation.relation;
  if (!relationName) return [];
  const rows: Array<{ joinStore: string; row: Record<string, unknown> }> = [];
  if (side === "from") {
    for (const toResource of endpointList(relation.to)) {
      const joinStore = getJoinStoreKey(resource, relationName, toResource);
      for (const row of await storage.getJoinRows(joinStore, id)) {
        rows.push({ joinStore, row });
      }
    }
  } else {
    for (const fromResource of endpointList(relation.from)) {
      const joinStore = getJoinStoreKey(fromResource, relationName, resource);
      for (const row of await storage.getJoinRowsInverse(joinStore, id)) {
        rows.push({ joinStore, row });
      }
    }
  }
  return rows;
}

async function validateFkDeletePolicy(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  relation: DatafnRelationSchema,
  policy: DatafnRelationDeletePolicy,
  resources: string[],
  fkField: string,
  deletedId: string,
  visited: Set<string>,
  resourceField?: string,
  deletedResource?: string,
): Promise<void> {
  const rows = await findFkPolicyRows(
    storage,
    resources,
    fkField,
    deletedId,
    resourceField,
    deletedResource,
  );
  if (rows.length > 0 && policy === "restrict") {
    throwRelationRestricted(deletedId, relation);
  }
  if (policy === "cascade") {
    for (const { resource, row } of rows) {
      const rowId = String(row.id ?? "");
      if (!rowId) continue;
      await validateRelationDeletePolicies(
        storage,
        schema,
        resource,
        rowId,
        visited,
      );
    }
  }
}

async function validateRelationDeletePolicies(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  id: string,
  visited: Set<string> = new Set(),
): Promise<void> {
  const visitKey = `${resource}:${id}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);

  for (const relation of schema.relations ?? []) {
    if (relation.type === "many-many") {
      const side = endpointIncludes(relation.from, resource)
        ? "from"
        : endpointIncludes(relation.to, resource)
          ? "to"
          : null;
      if (!side) continue;
      const policy = relationDeletePolicy(relation, side);
      if (!policy) continue;
      const rows = await listManyManyRowsForDeletedResource(
        storage,
        relation,
        resource,
        id,
        side,
      );
      if (rows.length > 0 && policy === "restrict") {
        throwRelationRestricted(id, relation);
      }
    } else if (relation.type === "many-one" && endpointIncludes(relation.to, resource)) {
      const policy = relationDeletePolicy(relation, "to");
      if (!policy) continue;
      await validateFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.from),
        relationFkFieldForManyOne(relation),
        id,
        visited,
        endpointIsPolymorphic(relation.to)
          ? fkResourceFieldForRelation(relation, "to")
          : undefined,
        resource,
      );
    } else if (relation.type === "one-many" && endpointIncludes(relation.from, resource)) {
      const policy = relationDeletePolicy(relation, "from");
      if (!policy) continue;
      await validateFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.to),
        fkFieldForOneMany(relation),
        id,
        visited,
        endpointIsPolymorphic(relation.from)
          ? fkResourceFieldForRelation(relation, "from")
          : undefined,
        resource,
      );
    } else if (relation.type === "htree" && endpointIncludes(relation.from, resource)) {
      const policy = relationDeletePolicy(relation, "from");
      if (!policy) continue;
      await validateFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.to),
        htreeFkField(relation),
        id,
        visited,
        endpointIsPolymorphic(relation.from)
          ? fkResourceFieldForRelation(relation, "from")
          : undefined,
        resource,
      );
    }
  }
}

async function applyFkDeletePolicy(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  relation: DatafnRelationSchema,
  policy: DatafnRelationDeletePolicy,
  resources: string[],
  fkField: string,
  deletedId: string,
  visited: Set<string>,
  extraNullFields?: Record<string, unknown>,
  resourceField?: string,
  deletedResource?: string,
): Promise<void> {
  const rows = await findFkPolicyRows(
    storage,
    resources,
    fkField,
    deletedId,
    resourceField,
    deletedResource,
  );
  if (rows.length > 0 && policy === "restrict") {
    throwRelationRestricted(deletedId, relation);
  }
  if (policy === "setNull" || policy === "detach") {
    const seeds: Array<{ resource: string; id: string }> = [];
    for (const { resource, row } of rows) {
      const rowId = String(row.id ?? "");
      if (!rowId) continue;
      await storage.upsertRecord(resource, {
        ...row,
        [fkField]: null,
        ...(extraNullFields ?? {}),
      });
      seeds.push({ resource, id: rowId });
    }
    await applyInactivePropagation(storage, schema, seeds);
  } else if (policy === "cascade") {
    for (const { resource, row } of rows) {
      const rowId = String(row.id ?? "");
      if (!rowId) continue;
      await deleteRecordWithRelationPolicies(
        storage,
        schema,
        resource,
        rowId,
        visited,
      );
    }
  }
}

async function applyRelationDeletePolicies(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  id: string,
  visited: Set<string>,
): Promise<void> {
  for (const relation of schema.relations ?? []) {
    if (relation.type === "many-many") {
      const side = endpointIncludes(relation.from, resource)
        ? "from"
        : endpointIncludes(relation.to, resource)
          ? "to"
          : null;
      if (!side) continue;
      const policy = relationDeletePolicy(relation, side);
      if (!policy) continue;
      const rows = await listManyManyRowsForDeletedResource(
        storage,
        relation,
        resource,
        id,
        side,
      );
      if (rows.length > 0 && policy === "restrict") {
        throwRelationRestricted(id, relation);
      }
      if (policy === "detach" || policy === "cascade" || policy === "setNull") {
        for (const { joinStore, row } of rows) {
          const from = String(row.from ?? "");
          const to = String(row.to ?? "");
          if (!from || !to) continue;
          await storage.deleteJoinRow(joinStore, from, to);
        }
      }
    } else if (relation.type === "many-one" && endpointIncludes(relation.to, resource)) {
      const policy = relationDeletePolicy(relation, "to");
      if (!policy) continue;
      await applyFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.from),
        relationFkFieldForManyOne(relation),
        id,
        visited,
        fkResourcePatch(relation, "to", null),
        endpointIsPolymorphic(relation.to)
          ? fkResourceFieldForRelation(relation, "to")
          : undefined,
        resource,
      );
    } else if (relation.type === "one-many" && endpointIncludes(relation.from, resource)) {
      const policy = relationDeletePolicy(relation, "from");
      if (!policy) continue;
      await applyFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.to),
        fkFieldForOneMany(relation),
        id,
        visited,
        fkResourcePatch(relation, "from", null),
        endpointIsPolymorphic(relation.from)
          ? fkResourceFieldForRelation(relation, "from")
          : undefined,
        resource,
      );
    } else if (relation.type === "htree" && endpointIncludes(relation.from, resource)) {
      const policy = relationDeletePolicy(relation, "from");
      if (!policy) continue;
      await applyFkDeletePolicy(
        storage,
        schema,
        relation,
        policy,
        endpointList(relation.to),
        htreeFkField(relation),
        id,
        visited,
        {
          [htreePathField(relation)]: "",
          ...fkResourcePatch(relation, "from", null),
        },
        endpointIsPolymorphic(relation.from)
          ? fkResourceFieldForRelation(relation, "from")
          : undefined,
        resource,
      );
    }
  }
}

async function deleteRecordWithRelationPolicies(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  id: string,
  visited: Set<string> = new Set(),
): Promise<void> {
  const visitKey = `${resource}:${id}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);
  await applyRelationDeletePolicies(storage, schema, resource, id, visited);
  await storage.deleteRecord(resource, id);
  // Rows without a path that are still linked to the deleted row no longer inherit from it.
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "htree" || relation.inheritsInactive !== true || !endpointIncludes(relation.to, resource)) continue;
    const rows = await storage.findRecords(resource, htreeFkField(relation), id);
    await applyInactivePropagation(storage, schema,
      linkedHtreeChildren(relation, rows, id).map((row) => ({ resource, id: row.id as string })));
  }
}

async function updateHtreeDescendantPaths(
  storage: DatafnStorageAdapter,
  resource: string,
  relation: { pathField?: string },
  childId: string,
  oldChildPath: string,
  newChildPath: string,
): Promise<void> {
  const pathField = htreePathField(relation);
  const oldPrefix = joinHtreePath(oldChildPath, childId);
  const newPrefix = joinHtreePath(newChildPath, childId);
  const records = await storage.listRecords(resource);
  for (const record of records) {
    const currentPath = record[pathField];
    if (typeof currentPath !== "string") continue;
    if (currentPath !== oldPrefix && !currentPath.startsWith(`${oldPrefix}-`)) {
      continue;
    }
    const suffix = currentPath.slice(oldPrefix.length);
    await storage.upsertRecord(resource, {
      ...record,
      [pathField]: `${newPrefix}${suffix}`,
    });
  }
}

async function setHtreeParent(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  resource: string,
  childId: string,
  parentId: string | null,
  parentResource: string | null,
  relation: DatafnRelationSchema,
): Promise<void> {
  const child = await storage.getRecord(resource, childId);
  if (!child) return;
  const fkField = htreeFkField(relation);
  const pathField = htreePathField(relation);
  const oldChildPath = typeof child[pathField] === "string" ? child[pathField] as string : "";
  const parent = parentId ? await storage.getRecord(parentResource ?? resource, parentId) : null;
  const newChildPath = parentId ? joinHtreePath(parent?.[pathField], parentId) : "";
  await storage.upsertRecord(resource, {
    ...child,
    [fkField]: parentId,
    [pathField]: newChildPath,
    ...fkResourcePatch(relation, "from", parentResource),
  });
  await updateHtreeDescendantPaths(
    storage,
    resource,
    relation,
    childId,
    oldChildPath,
    newChildPath,
  );
  await applyInactivePropagation(storage, schema, [{ resource, id: childId }]);
}

/**
 * Handle a mutation when remote is unavailable.
 *
 * @param storage Storage adapter
 * @param schema Schema definition (required for relation operations)
 * @param mutation The full mutation object (including resource, version, clientId, mutationId)
 * @param timestampMs Client timestamp
 * @returns Optimistic mutation result
 */
export async function handleOfflineMutation(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
  timestampMs: number,
): Promise<any> {
  // Validate required fields
  if (!mutation.clientId) {
    throw new Error("Missing clientId in mutation - mutation must be enriched before calling handleOfflineMutation");
  }
  if (!mutation.mutationId) {
    throw new Error("Missing mutationId in mutation - mutation must be enriched before calling handleOfflineMutation");
  }

  // 1. Append to changelog (handling dedupe)
  // CLIENT-CHANGELOG-001, CLIENT-OFFLINE-MUT-001
  const clientId = mutation.clientId as string;
  const mutationId = mutation.mutationId as string;
  const id = mutation.id as string;
  const sanitizedMutation = sanitizeCapabilityReadonlyFields(schema, mutation);

  const unlinks = typeof mutation.resource === "string" && typeof id === "string"
    ? [...new Set([
      ...detachedParents(schema, sanitizedMutation, await storage.getRecord(mutation.resource, id)),
      ...await detachedByRelate(schema, sanitizedMutation, (resource, recordId) => storage.getRecord(resource, recordId)),
    ])] : [];
  const entry = {
    clientId,
    mutationId,
    mutation: sanitizedMutation,
    timestampMs,
    timestamp: new Date(timestampMs).toISOString(),
    sentAt: null,
    ...(unlinks.length > 0 && { unlinks }),
  };
  const apply = async (target: DatafnStorageAdapter, preserveMergeCreation?: boolean) => {
    await validateOfflineMutation(target, schema, sanitizedMutation);
    // A delete cascades through relations. Record exactly which records it removed.
    const removed: string[] = [];
    const recorded = sanitizedMutation.operation !== "delete" ? target : new Proxy(target, {
      get(live, property) {
        const value = Reflect.get(live, property, live);
        if (property === "deleteRecord") {
          return (deleted: string, deletedId: string) => {
            if (deleted !== sanitizedMutation.resource || deletedId !== id) removed.push(JSON.stringify([deleted, deletedId]));
            return live.deleteRecord(deleted, deletedId);
          };
        }
        return typeof value === "function" ? value.bind(live) : value;
      },
    });
    const existed = sanitizedMutation.operation === "merge" && typeof id === "string" && typeof sanitizedMutation.resource === "string"
      ? await target.getRecord(sanitizedMutation.resource, id) : undefined;
    await applyOptimisticMutationToStorage(
      recorded, schema, sanitizedMutation, timestampMs, clientId, storage, preserveMergeCreation,
    );
    const patch: EntryPatch = {
      ...(removed.length > 0 && { cascades: removed }),
      // A retry after the write committed finds the row its first attempt made.
      ...(sanitizedMutation.operation === "merge" && { creates: !existed || preserveMergeCreation === true }),
    };
    return Object.keys(patch).length > 0 ? patch : undefined;
  };
  await stageOfflineWrite(storage, (target, staging) => target.changelogAppend({ ...entry, staging }), apply);

  // 5. Return optimistic success result
  return {
    ok: true,
    mutationId,
    affectedIds: [id],
    deduped: false, // local apply is fresh
  };
}

/** What applying a write learned about its journal entry. */
type EntryPatch = { cascades?: string[]; creates?: boolean };

export async function stageOfflineWrite(
  storage: DatafnStorageAdapter,
  append: (target: DatafnStorageAdapter, staging?: true) => Promise<DatafnChangelogEntry>,
  apply: (target: DatafnStorageAdapter, preserveMergeCreation?: boolean) => Promise<EntryPatch | void>,
  shouldApply: (entry: DatafnChangelogEntry) => boolean = () => true,
): Promise<DatafnChangelogEntry> {
  const committed = new Set<number>();
  const lastSeq = storage.hasWrappedOptimisticMethods && storage.changelogUpdate
    ? (await storage.changelogList({ limit: 0xffffffff, includeDeferred: true })).reduce((last, entry) => Math.max(last, entry.seq), 0)
    : undefined;
  try {
    return await stageEntry(storage, append, apply, shouldApply, (seq) => committed.add(seq));
  } catch (error) {
    // A wrapper can persist the row and then reject. Its staging entry would
    // fence every later write that depends on it, so settle what appeared.
    if (lastSeq !== undefined) {
      const orphans = (await storage.changelogList({ limit: 0xffffffff, includeDeferred: true }).catch(() => []))
        .filter((entry) => entry.seq > lastSeq && entry.staging && !entry.settled && !committed.has(entry.seq));
      await storage.changelogUpdate!(orphans.map(({ seq }) => ({ seq, settled: true }))).catch(() => {});
    }
    throw error;
  }
}

async function stageEntry(
  storage: DatafnStorageAdapter,
  stage: (target: DatafnStorageAdapter, staging?: true) => Promise<DatafnChangelogEntry>,
  apply: (target: DatafnStorageAdapter, preserveMergeCreation?: boolean) => Promise<EntryPatch | void>,
  shouldApply: (entry: DatafnChangelogEntry) => boolean,
  onCommitted: (seq: number) => void,
): Promise<DatafnChangelogEntry> {
  // A retry under the same mutation ID dedupes onto the entry; its first apply recorded the creation outcome.
  const settledPatch = (entry: DatafnChangelogEntry, patch: EntryPatch | undefined): EntryPatch | undefined => {
    if (!patch || entry.creates === undefined) return patch;
    const { creates: _first, ...rest } = patch;
    return Object.keys(rest).length > 0 ? rest : undefined;
  };
  const append = async (target: DatafnStorageAdapter, staging?: true) => {
    const entry = await stage(target, staging);
    // Reusing a repair-only entry would report success for a write that is never sent.
    if (entry.repairPending && !entry.settled) {
      throw createClientError("CONFLICT", "This mutation is waiting for offline repair and cannot be retried yet", { path: "$" });
    }
    return entry;
  };
  const trackLiveWrite = storage.hasWrappedOptimisticMethods && storage.optimisticWriteRevision !== undefined;
  const retainRefusal = (seq: number, repairPending = false) => storage.changelogUpdate?.([
    repairPending ? { seq, repairPending: true, staging: false, deferredUntil: undefined } : { seq, settled: true },
  ]).catch(() => {});
  let prestaged: DatafnChangelogEntry | undefined;
  let revisionBeforeScope: number | undefined;
  let preserveMergeCreation = false;
  if (storage.withOptimisticTransaction && storage.supportsOptimisticTransaction !== false) {
    // A bound method can change the live adapter before the scoped copy commits.
    if (trackLiveWrite && storage.changelogUpdate) {
      prestaged = await append(storage, true);
      revisionBeforeScope = storage.optimisticWriteRevision;
    }
    let stagedSeq: number | undefined;
    let afterCommit = false;
    try {
      const wrapped = storage.hasWrappedOptimisticMethods;
      let patch: EntryPatch | undefined;
      const committed = await storage.withOptimisticTransaction(async (target) => {
        const entry = prestaged ?? await append(target, wrapped || undefined);
        if (shouldApply(entry)) {
          if (entry.staging) stagedSeq = entry.seq;
          patch = settledPatch(entry, (await apply(target)) || undefined);
          // A wrapper can bind the journal update to the live adapter, which would
          // make the entry sendable before its record commits. Release it afterwards.
          if (!wrapped && (entry.staging || patch)) {
            await target.changelogUpdate?.([{ seq: entry.seq, ...(entry.staging && { staging: false }), ...patch }]);
          }
        }
        return entry;
      });
      afterCommit = true;
      onCommitted(committed.seq);
      if (wrapped && committed.staging && stagedSeq === committed.seq) {
        const release = () => storage.changelogUpdate?.([{ seq: committed.seq, staging: false, ...patch }]);
        try {
          await release();
        } catch (error) {
          // The record has committed. Retry once, then leave the entry as repair
          // work: settling it would drop an edit that is already applied.
          try {
            await release();
          } catch {
            await retainRefusal(committed.seq, true);
            throw error;
          }
        }
      }
      return committed;
    } catch (error) {
      // Past the commit the entry is already repair work: nothing more to settle.
      if (afterCommit) throw error;
      if (error instanceof OptimisticTransactionCommittedError) {
        if (!error.canRetry) {
          if (stagedSeq !== undefined) await retainRefusal(stagedSeq);
          throw error.original;
        }
        preserveMergeCreation = true;
      } else if (error !== OPTIMISTIC_TRANSACTION_ESCAPED) {
        if (prestaged?.staging) await retainRefusal(prestaged.seq, revisionBeforeScope !== storage.optimisticWriteRevision);
        throw error;
      }
    }
  }
  if (!storage.changelogUpdate) {
    // Older adapters cannot roll back an append. Publish only after the
    // optimistic write succeeds.
    await apply(storage, preserveMergeCreation);
    return append(storage);
  }
  const entry = prestaged ?? await append(storage, true);
  if (!entry.staging || !shouldApply(entry)) return entry;
  const liveRevision = prestaged ? revisionBeforeScope : storage.optimisticWriteRevision;
  let patch: EntryPatch | undefined;
  try {
    patch = settledPatch(entry, (await apply(storage, preserveMergeCreation)) || undefined);
    // The record is applied: a failed release below must not let orphan cleanup settle the entry.
    onCommitted(entry.seq);
  } catch (error) {
    // A failed cleanup still leaves the entry ineligible for any send.
    await retainRefusal(entry.seq, trackLiveWrite && liveRevision !== storage.optimisticWriteRevision);
    throw error;
  }
  await storage.changelogUpdate([{ seq: entry.seq, staging: false, ...patch }]);
  return entry;
}

/**
 * Whether a recent local merge created its record, per storage, client and
 * mutation id. The event emitter reads it once so live queries can tell an
 * edit from a creation. Scoping by storage and client keeps clients apart,
 * including clients that share a store and reuse a mutation id. Entries
 * nobody reads (a merge that failed after its write) age out past the cap.
 */
const mergeCreatedByStorage = new WeakMap<object, Map<string, boolean>>();
const MAX_TRACKED_MERGES = 1000;

function mergeOutcomeKey(clientId: unknown, mutationId: unknown): string | undefined {
  if (typeof mutationId !== "string" || mutationId.length === 0) return undefined;
  return `${typeof clientId === "string" ? clientId : ""}\u0000${mutationId}`;
}

export function rememberMergeCreated(
  storage: DatafnStorageAdapter,
  clientId: unknown,
  mutationId: unknown,
  created: boolean,
  preservePrior = false,
): void {
  const key = mergeOutcomeKey(clientId, mutationId);
  if (!key) return;
  let tracked = mergeCreatedByStorage.get(storage);
  if (!tracked) {
    tracked = new Map();
    mergeCreatedByStorage.set(storage, tracked);
  }
  const outcome = created || (preservePrior && tracked.get(key) === true);
  tracked.delete(key);
  tracked.set(key, outcome);
  if (tracked.size > MAX_TRACKED_MERGES) {
    const oldest = tracked.keys().next().value;
    if (oldest !== undefined) tracked.delete(oldest);
  }
}

/**
 * Returns and forgets whether the local merge with this client and mutation
 * id created its record in `storage`.
 */
export function takeMergeCreated(
  storage: DatafnStorageAdapter | undefined,
  clientId: unknown,
  mutationId: unknown,
): boolean | undefined {
  const key = mergeOutcomeKey(clientId, mutationId);
  if (!storage || !key) return undefined;
  const tracked = mergeCreatedByStorage.get(storage);
  const created = tracked?.get(key);
  tracked?.delete(key);
  return created;
}

export async function applyOptimisticMutationToStorage(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
  timestampMs: number,
  actorId?: string,
  mergeOutcomeStorage = storage,
  preserveMergeCreation = false,
): Promise<void> {
  const resource = mutation.resource as string;
  const id = mutation.id as string;
  const operation = mutation.operation as string;
  const sanitizedMutation = sanitizeCapabilityReadonlyFields(schema, mutation);

  if (operation === "delete") {
    await deleteRecordWithRelationPolicies(storage, schema, resource, id);
  } else if (operation === "trash") {
    await storage.mergeRecord(resource, id, {
      trashedAt: timestampMs,
      trashedBy: null,
    });
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "restore") {
    await storage.mergeRecord(resource, id, {
      trashedAt: null,
      trashedBy: null,
    });
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "archive") {
    await storage.mergeRecord(resource, id, {
      isArchived: true,
    });
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "unarchive") {
    await storage.mergeRecord(resource, id, {
      isArchived: false,
    });
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "merge") {
    // Keep the existence decision and default application inside the adapter's
    // atomic read-modify-write. Concurrent creates must not receive defaults
    // computed from an earlier missing-record read.
    const optimisticPatch = injectCapabilityFieldsForOptimisticRecord(
      schema,
      sanitizedMutation,
      {
        timestampMs,
        actorId,
        existingRecord: {},
      },
    );
    const optimisticCreate = injectCapabilityFieldsForOptimisticRecord(
      schema,
      sanitizedMutation,
      {
        timestampMs,
        actorId,
        existingRecord: null,
      },
    );
    if (storage.capabilities?.atomicMergeIfMissing === true) {
      // Whether the merge created the record comes from inside the atomic
      // write; a separate read could race a concurrent delete. When the
      // adapter does not report it, it stays unknown.
      // Only adapters that say they report the outcome get the callback; it
      // is not data and must not reach adapters that serialise options.
      await storage.mergeRecord(resource, id, optimisticPatch, {
        ifMissing: optimisticCreate,
        ...(storage.capabilities?.reportsMergeOutcome === true
          ? {
              onResolved: ({ created }: { created: boolean }) =>
                rememberMergeCreated(
                  mergeOutcomeStorage,
                  actorId ?? mutation.clientId,
                  mutation.mutationId,
                  created,
                  preserveMergeCreation,
                ),
            }
          : {}),
      });
    } else {
      // DatafnStorageAdapter implementations written before the optional
      // ifMissing argument remain structurally compatible with the interface.
      // Their existence check cannot be made atomic from the client: applying
      // create-only defaults after a racy read could overwrite a concurrent
      // create. Use the merge-safe patch; adapters that need complete atomic
      // create defaults must advertise atomicMergeIfMissing.
      await storage.mergeRecord(resource, id, optimisticPatch);
    }
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "insert" || operation === "replace") {
    // Insert/Replace: Overwrite (simple upsert)
    // Ensure id matches mutation target
    const existing =
      operation === "replace" ? await storage.getRecord(resource, id) : null;
    const optimisticRecord = injectCapabilityFieldsForOptimisticRecord(
      schema,
      sanitizedMutation,
      {
        timestampMs,
        actorId,
        existingRecord: existing,
      },
    );
    const toWrite = { ...optimisticRecord, id };
    await storage.upsertRecord(resource, toWrite);
    await applyInactivePropagation(storage, schema, [{ resource, id }]);
  } else if (operation === "relate") {
    // Handle relation mutations
    await applyRelate(storage, schema, sanitizedMutation);
    await applyInactivePropagation(storage, schema, collectInactivePropagationSeeds(schema, sanitizedMutation));
  } else if (operation === "modifyRelation") {
    await applyModifyRelation(storage, schema, sanitizedMutation);
    await applyInactivePropagation(storage, schema, collectInactivePropagationSeeds(schema, sanitizedMutation));
  } else if (operation === "unrelate") {
    await applyUnrelate(storage, schema, sanitizedMutation);
    await applyInactivePropagation(storage, schema, collectInactivePropagationSeeds(schema, sanitizedMutation));
  }
}

/**
 * Validate relation mutation (no side effects)
 * Throws if validation fails
 */
export async function validateOfflineMutation(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Promise<void> {
  const operation = mutation.operation as string;
  assertNoSystemFieldWrite(schema, mutation);
  if (operation === "relate" || operation === "modifyRelation" || operation === "unrelate") {
    await validateRelationMutation(storage, schema, mutation);
  } else if (operation === "delete") {
    const resource = mutation.resource as string;
    const id = mutation.id as string;
    if (resource && id) {
      await validateRelationDeletePolicies(storage, schema, resource, id);
    }
  }
}

async function validateRelationMutation(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Promise<void> {
  const resource = mutation.resource as string;
  const id = mutation.id as string;
  const operation = mutation.operation as string;
  const relations = mutation.relations as Record<string, unknown>;

  if (!relations) return;

  for (const [relationName, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, relationName);
    if (!match) {
      throw createClientError(
        "DFQL_UNKNOWN_RELATION",
        `Unknown relation: ${relationName}`,
        { path: `relations.${relationName}` },
      );
    }
    const { relation, direction } = match;

    // Validate payload structure
    const items = normalizeRelationPayload(payload);

    // For modifyRelation, check that join rows exist
    if (operation === "modifyRelation") {
      if (relation.type !== "many-many") {
        throw createClientError(
          "DFQL_UNSUPPORTED",
          "modifyRelation only supported for many-many relations",
          { path: `relations.${relationName}` },
        );
      }

      for (const item of items) {
        const join = resolveManyManyJoin(
          schema,
          relation,
          direction,
          resource,
          id,
          item.toId,
          `relations.${relationName}`,
        );
        const existingRows = await storage.getJoinRows(join.joinStore, join.fromId);
        const existingRow = existingRows.find((r) => r.to === join.toId);

        if (!existingRow) {
          throw createClientError(
            "NOT_FOUND",
            `Relation not found between ${id} and ${item.toId}`,
            { path: `relations.${relationName}` },
          );
        }
      }
    }

    // For relate with many-one, validate single target
    if (operation === "relate" && relation.type === "many-one") {
      if (items.length !== 1) {
        throw createClientError(
          "DFQL_INVALID",
          "many-one relation expects single target",
          { path: `relations.${relationName}` },
        );
      }
    }
  }
}

/**
 * Apply relate operation offline
 */
async function applyRelate(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Promise<void> {
  const resource = mutation.resource as string;
  const id = mutation.id as string;
  const relations = mutation.relations as Record<string, unknown>;

  if (!relations) return;

  for (const [relationName, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, relationName);
    if (!match) continue;
    const { relation, direction } = match;

    const items = normalizeRelationPayload(payload);

    // Apply based on relation type
    if (relation.type === "many-one" && direction === "forward") {
      const fkField = relation.fkField || relation.foreignKey || `${relationName}Id`;
      const targetResource = resolveEndpointResource(relation.to, items[0].toId, schema);
      const existing = await storage.getRecord(resource, id);
      if (existing) {
        await storage.upsertRecord(resource, {
          ...existing,
          [fkField]: items[0].toId,
          ...fkResourcePatch(relation, "to", targetResource ?? null),
        });
      }
    } else if (relation.type === "many-one" && direction === "inverse") {
      const fkField = relationFkFieldForManyOne(relation);
      for (const item of items) {
        const targetResource = resolveEndpointResource(relation.from, item.toId, schema);
        if (!targetResource) continue;
        const existing = await storage.getRecord(targetResource, item.toId);
        if (existing) {
          await storage.upsertRecord(targetResource, {
            ...existing,
            [fkField]: id,
            ...fkResourcePatch(relation, "to", resource),
          });
        }
      }
    } else if (relation.type === "one-many" && direction === "forward") {
      const fkField =
        relation.fkField || relation.foreignKey || relation.inverse || `${resource}Id`;

      for (const item of items) {
        const targetResource = resolveEndpointResource(relation.to, item.toId, schema);
        if (!targetResource) continue;
        const targetRecord = await storage.getRecord(
          targetResource,
          item.toId,
        );
        if (targetRecord) {
          await storage.upsertRecord(targetResource, {
            ...targetRecord,
            [fkField]: id,
            ...fkResourcePatch(relation, "from", resource),
          });
        }
      }
    } else if (relation.type === "one-many" && direction === "inverse") {
      const fkField = relation.fkField || relation.foreignKey || relation.inverse || `${firstEndpoint(relation.from)}Id`;
      const targetResource = resolveEndpointResource(relation.from, items[0].toId, schema);
      const existing = await storage.getRecord(resource, id);
      if (existing) {
        await storage.upsertRecord(resource, {
          ...existing,
          [fkField]: items[0].toId,
          ...fkResourcePatch(relation, "from", targetResource ?? null),
        });
      }
    } else if (relation.type === "htree") {
      const isForward =
        endpointIncludes(relation.from, resource) &&
        relation.relation === relationName;
      const treeResource = isForward
        ? firstEndpoint(relation.to)
        : firstEndpoint(relation.from);
      for (const item of items) {
        await setHtreeParent(
          storage,
          schema,
          treeResource,
          isForward ? item.toId : id,
          isForward ? id : item.toId,
          isForward ? resource : resolveEndpointResource(relation.from, item.toId, schema) ?? null,
          relation,
        );
      }
    } else if (relation.type === "many-many") {
      for (const item of items) {
        const join = resolveManyManyJoin(
          schema,
          relation,
          direction,
          resource,
          id,
          item.toId,
          `relations.${relationName}`,
        );
        const existingRows = await storage.getJoinRows(join.joinStore, join.fromId);
        const existingRow = existingRows.find((r) => r.to === join.toId);

        if (existingRow) {
          if (Object.keys(item.metadata).length > 0) {
            await storage.upsertJoinRow(join.joinStore, {
              from: join.fromId,
              to: join.toId,
              fromResource: join.fromResource,
              toResource: join.toResource,
              ...existingRow,
              ...item.metadata,
            });
          }
        } else {
          await storage.upsertJoinRow(join.joinStore, {
            from: join.fromId,
            to: join.toId,
            fromResource: join.fromResource,
            toResource: join.toResource,
            ...item.metadata,
          });
        }
      }
    }
  }
}

/**
 * Apply modifyRelation operation offline
 */
async function applyModifyRelation(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Promise<void> {
  const resource = mutation.resource as string;
  const id = mutation.id as string;
  const relations = mutation.relations as Record<string, unknown>;

  if (!relations) return;

  for (const [relationName, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, relationName);
    if (!match) continue;
    const { relation, direction } = match;

    const items = normalizeRelationPayload(payload);

    for (const item of items) {
      const join = resolveManyManyJoin(
        schema,
        relation,
        direction,
        resource,
        id,
        item.toId,
        `relations.${relationName}`,
      );
      const existingRows = await storage.getJoinRows(join.joinStore, join.fromId);
      const existingRow = existingRows.find((r) => r.to === join.toId);

      await storage.upsertJoinRow(join.joinStore, {
        from: join.fromId,
        to: join.toId,
        fromResource: join.fromResource,
        toResource: join.toResource,
        ...existingRow,
        ...item.metadata,
      });
    }
  }
}

/**
 * Apply unrelate operation offline
 */
async function applyUnrelate(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  mutation: Record<string, unknown>,
): Promise<void> {
  const resource = mutation.resource as string;
  const id = mutation.id as string;
  const relations = mutation.relations as Record<string, unknown>;

  if (!relations) return;

  for (const [relationName, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, relationName);
    if (!match) continue;
    const { relation, direction } = match;

    const items = normalizeRelationPayload(payload);

    if (relation.type === "many-one" && direction === "forward") {
      const fkField = relation.fkField || relation.foreignKey || `${relationName}Id`;
      const existing = await storage.getRecord(resource, id);
      if (existing) {
        await storage.upsertRecord(resource, {
          ...existing,
          [fkField]: null,
          ...fkResourcePatch(relation, "to", null),
        });
      }
    } else if (relation.type === "many-one" && direction === "inverse") {
      const fkField = relationFkFieldForManyOne(relation);
      for (const item of items) {
        const targetResource = resolveEndpointResource(relation.from, item.toId, schema);
        if (!targetResource) continue;
        const targetRecord = await storage.getRecord(targetResource, item.toId);
        if (targetRecord) {
          await storage.upsertRecord(targetResource, {
            ...targetRecord,
            [fkField]: null,
            ...fkResourcePatch(relation, "to", null),
          });
        }
      }
    } else if (relation.type === "one-many" && direction === "forward") {
      const fkField =
        relation.fkField || relation.foreignKey || relation.inverse || `${resource}Id`;

      for (const item of items) {
        const targetResource = resolveEndpointResource(relation.to, item.toId, schema);
        if (!targetResource) continue;
        const targetRecord = await storage.getRecord(
          targetResource,
          item.toId,
        );
        if (targetRecord) {
          await storage.upsertRecord(targetResource, {
            ...targetRecord,
            [fkField]: null,
            ...fkResourcePatch(relation, "from", null),
          });
        }
      }
    } else if (relation.type === "one-many" && direction === "inverse") {
      const fkField = relation.fkField || relation.foreignKey || relation.inverse || `${firstEndpoint(relation.from)}Id`;
      const existing = await storage.getRecord(resource, id);
      if (existing) {
        await storage.upsertRecord(resource, {
          ...existing,
          [fkField]: null,
          ...fkResourcePatch(relation, "from", null),
        });
      }
    } else if (relation.type === "htree") {
      const isForward =
        endpointIncludes(relation.from, resource) &&
        relation.relation === relationName;
      const treeResource = isForward
        ? firstEndpoint(relation.to)
        : firstEndpoint(relation.from);
      for (const item of items) {
        await setHtreeParent(
          storage,
          schema,
          treeResource,
          isForward ? item.toId : id,
          null,
          null,
          relation,
        );
      }
    } else if (relation.type === "many-many") {
      for (const item of items) {
        const join = resolveManyManyJoin(
          schema,
          relation,
          direction,
          resource,
          id,
          item.toId,
          `relations.${relationName}`,
        );
        await storage.deleteJoinRow(join.joinStore, join.fromId, join.toId);
      }
    }
  }
}
