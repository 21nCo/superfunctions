import {
  endpointIncludes, endpointList, findRelationMatch, getRelationFkFieldsForResource,
  normalizeRelationPayload, relationFkFieldForManyOne, relationFkFieldForOneMany,
  relationTargetEndpoint, resolveEndpointResource, type DatafnSchema,
} from "@datafn/core";

type Footprint = {
  resource: string;
  id: string;
  related: ReadonlySet<string>;
  writes: ReadonlySet<string>;
  references: ReadonlySet<string>;
  unlinks?: ReadonlySet<string>;
} | undefined;

function recordKey(resource: string, id: string): string {
  return JSON.stringify([resource, id]);
}

/** The resources a relation foreign key `field` on `resource` can point at. */
function fkTargets(schema: DatafnSchema, resource: string, field: string): Set<string> {
  const targets = new Set<string>();
  for (const relation of schema.relations ?? []) {
    const own = relation.type === "many-one" ? endpointIncludes(relation.from, resource) && relationFkFieldForManyOne(relation) === field
      : relation.type === "one-many" ? endpointIncludes(relation.to, resource) && relationFkFieldForOneMany(relation) === field
      : relation.type === "htree" && endpointIncludes(relation.to, resource) &&
        (relation.fkField || relation.foreignKey || relation.inverse || "parentId") === field;
    if (own) for (const name of endpointList(relation.type === "many-one" ? relation.to : relation.from)) targets.add(name);
  }
  return targets;
}

/**
 * The records a write detaches its target from by changing a foreign key,
 * as `[resource, id]` keys, read from `existing`, the target before the write.
 */
export function detachedParents(
  schema: DatafnSchema, mutation: Record<string, unknown>, existing: Record<string, unknown> | null,
): string[] {
  const { resource, record, operation } = mutation;
  if (!existing || typeof resource !== "string" || typeof record !== "object" || record === null ||
      (operation !== "merge" && operation !== "replace")) return [];
  const keys = new Set<string>();
  for (const { field, resourceField } of getRelationFkFieldsForResource(schema, resource)) {
    const before = existing[field];
    // A replace writes the whole record, so a missing field is cleared.
    const next = field in record ? (record as Record<string, unknown>)[field] : operation === "replace" ? null : before;
    if (typeof before !== "string" || next === before) continue;
    const targets = fkTargets(schema, resource, field);
    const named = resourceField ? existing[resourceField] : undefined;
    for (const name of typeof named === "string" ? [named] : targets) keys.add(recordKey(name, before));
  }
  return [...keys];
}

/**
 * The records a `relate` or `modifyRelation` moves records away from by rewriting their foreign
 * key: the former parents of the records whose key it writes, read before the edit applies.
 */
export async function detachedByRelate(
  schema: DatafnSchema, mutation: Record<string, unknown>,
  getRecord: (resource: string, id: string) => Promise<Record<string, unknown> | null>,
): Promise<string[]> {
  const { resource, id, operation, relations } = mutation;
  if ((operation !== "relate" && operation !== "modifyRelation") || typeof resource !== "string" ||
      typeof id !== "string" || typeof relations !== "object" || relations === null) return [];
  const keys = new Set<string>();
  for (const [name, payload] of Object.entries(relations)) {
    const match = findRelationMatch(schema, resource, name);
    if (!match) continue;
    const { relation, direction } = match;
    // The key lives on the "many" side: the edited record's own when it is that side, else its targets'.
    const writesOwn = (direction === "forward" && relation.type === "many-one") ||
      (direction === "inverse" && (relation.type === "one-many" || relation.type === "htree"));
    const writesTargets = (direction === "forward" && (relation.type === "one-many" || relation.type === "htree")) ||
      (direction === "inverse" && relation.type === "many-one");
    if (!writesOwn && !writesTargets) continue;
    const field = relation.type === "many-one" ? relationFkFieldForManyOne(relation)
      : relation.type === "htree" ? (relation.fkField || relation.foreignKey || relation.inverse || "parentId")
      : relationFkFieldForOneMany(relation);
    try {
      for (const { toId } of normalizeRelationPayload(payload)) {
        const child = writesOwn ? { resource, id } : { resource: resolveEndpointResource(relationTargetEndpoint(relation, direction), toId, schema), id: toId };
        if (!child.resource) continue;
        const existing = await getRecord(child.resource, child.id);
        for (const key of detachedParents(schema, { resource: child.resource, operation: "merge", record: { [field]: writesOwn ? toId : id } }, existing)) keys.add(key);
      }
    } catch {
      // A stale or malformed payload is left to normal push validation.
    }
  }
  return [...keys];
}

export function mutationFootprint(
  schema: DatafnSchema, mutation: Record<string, unknown>, detached: readonly string[] = [],
  cascaded: readonly string[] = [],
): Footprint {
  const { resource, id, operation, record, relations } = mutation;
  if (typeof resource !== "string" || typeof id !== "string") return undefined;

  const related = new Set<string>();
  // Edits to records a withheld delete removed locally must wait with it.
  const writes = new Set([recordKey(resource, id), ...cascaded]);
  const references = new Set<string>();
  for (const [name, payload] of Object.entries(relations ?? {})) {
    const match = findRelationMatch(schema, resource, name);
    if (!match) continue;
    const { relation, direction } = match;
    const endpoint = relationTargetEndpoint(relation, direction);
    const writesFk = (direction === "forward" && (relation.type === "one-many" || relation.type === "htree")) ||
      (direction === "inverse" && relation.type === "many-one");
    try {
      for (const { toId } of normalizeRelationPayload(payload)) {
        const target = resolveEndpointResource(endpoint, toId, schema);
        for (const name of target ? [target] : endpointList(endpoint)) {
          const key = recordKey(name, toId);
          references.add(key);
          if (writesFk) writes.add(key);
        }
      }
    } catch {
      // Leave stale or malformed relation payloads to normal push validation.
    }
  }
  const unlinks = operation === "unrelate" ? references : detached.length > 0 ? new Set([...references, ...detached]) : undefined;
  const footprint = { resource, id, related, writes, references, unlinks };
  if (operation === "merge" || operation === "insert" || operation === "replace") {
    const fkFields = getRelationFkFieldsForResource(schema, resource);
    const fields = schema.resources.find(({ name }) => name === resource)?.fields ?? [];
    const changesRelation = fkFields.some(({ field, resourceField }) =>
      operation !== "merge" || fields.some((definition) => definition.name === field && definition.default != null) ||
      (typeof record === "object" && record !== null &&
        (Object.prototype.hasOwnProperty.call(record, field) || (resourceField !== undefined && Object.prototype.hasOwnProperty.call(record, resourceField)))),
    );
    if (references.size === 0 && !changesRelation) return footprint;
  }

  // Cascades, FK rewrites and relation operations can reach records beyond the
  // mutation's explicit target. Fence those resources while this edit waits.
  const tables = new Set([resource]);
  for (const table of tables) {
    for (const relation of schema.relations ?? []) {
      const endpoints = [...endpointList(relation.from), ...endpointList(relation.to)];
      if (endpoints.includes(table)) {
        for (const endpoint of endpoints) {
          tables.add(endpoint);
          related.add(endpoint);
        }
      }
    }
  }
  return footprint;
}

function writesOverlap(left: Footprint, right: Footprint): boolean {
  return !!left && !!right && [...left.writes].some((key) => right.writes.has(key));
}

export function overlaps(left: Footprint, right: Footprint): boolean {
  if (!left || !right) return true;
  return writesOverlap(left, right) ||
    left.related.has(right.resource) || right.related.has(left.resource) ||
    [...left.related].some((table) => right.related.has(table));
}

/**
 * Whether an edit must wait for a repair. `createsRow` holds the records that
 * merges will create; a merge of an existing row applies no creation default.
 * Without it, every merge is treated as possibly creating its row.
 */
export function dependsOnRepair(
  schema: DatafnSchema, mutation: Record<string, unknown>, footprint: Footprint, repair: Footprint,
  createsRow?: ReadonlySet<string>,
): boolean {
  if (!repair || !footprint) return false;
  if (writesOverlap(footprint, repair) || [...repair.writes].some((key) => footprint.references.has(key))) return true;
  if (mutation.operation === "delete" && repair.unlinks?.has(recordKey(footprint.resource, footprint.id))) return true;
  const { resource, record } = mutation;
  if (typeof resource !== "string") return false;
  const fields = schema.resources.find(({ name }) => name === resource)?.fields;
  const values = typeof record === "object" && record !== null ? record as Record<string, unknown> : {};
  const applyDefaults = mutation.operation !== "merge" || !createsRow || createsRow.has(recordKey(resource, footprint.id));
  return getRelationFkFieldsForResource(schema, resource).some(({ field, resourceField }) =>
    (resourceField && values[resourceField] ? values[resourceField] === repair.resource : fkTargets(schema, resource, field).has(repair.resource)) &&
    (field in values ? values[field] : applyDefaults ? fields?.find(({ name }) => name === field)?.default : undefined) === repair.id,
  );
}
