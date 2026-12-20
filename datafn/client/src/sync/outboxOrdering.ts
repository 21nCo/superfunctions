import {
  endpointList, findRelationMatch, getRelationFkFieldsForResource,
  normalizeRelationPayload, relationTargetEndpoint, resolveEndpointResource, type DatafnSchema,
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

export function mutationFootprint(schema: DatafnSchema, mutation: Record<string, unknown>): Footprint {
  const { resource, id, operation, record, relations } = mutation;
  if (typeof resource !== "string" || typeof id !== "string") return undefined;

  const related = new Set<string>();
  const writes = new Set([recordKey(resource, id)]);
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
  const footprint = { resource, id, related, writes, references, unlinks: operation === "unrelate" ? references : undefined };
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

export function dependsOnRepair(
  schema: DatafnSchema, mutation: Record<string, unknown>, footprint: Footprint, repair: Footprint,
): boolean {
  if (!repair || !footprint) return false;
  if (writesOverlap(footprint, repair) || [...repair.writes].some((key) => footprint.references.has(key))) return true;
  if (mutation.operation === "delete" && repair.unlinks?.has(recordKey(footprint.resource, footprint.id))) return true;
  const { resource, record } = mutation;
  if (typeof resource !== "string") return false;
  const fields = schema.resources.find(({ name }) => name === resource)?.fields;
  const values = typeof record === "object" && record !== null ? record as Record<string, unknown> : {};
  return getRelationFkFieldsForResource(schema, resource).some(({ field, resourceField }) =>
    (!resourceField || !values[resourceField] || values[resourceField] === repair.resource) &&
    (field in values ? values[field] : fields?.find(({ name }) => name === field)?.default) === repair.id,
  );
}
