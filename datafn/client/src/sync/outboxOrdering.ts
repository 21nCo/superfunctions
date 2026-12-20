import { endpointList, getRelationFkFieldsForResource, type DatafnSchema } from "@datafn/core";

type Footprint = {
  resource: string;
  id: string;
  related: ReadonlySet<string>;
} | undefined;

export function mutationFootprint(schema: DatafnSchema, mutation: Record<string, unknown>): Footprint {
  const { resource, id, operation, record, relations } = mutation;
  if (typeof resource !== "string" || typeof id !== "string") return undefined;

  const related = new Set<string>();
  if (operation === "merge" || operation === "insert" || operation === "replace") {
    const fkFields = getRelationFkFieldsForResource(schema, resource);
    const fields = schema.resources.find(({ name }) => name === resource)?.fields ?? [];
    const changesRelation = fkFields.some(({ field, resourceField }) =>
      operation !== "merge" || fields.some((definition) => definition.name === field && definition.default != null) ||
      (typeof record === "object" && record !== null &&
        (Object.prototype.hasOwnProperty.call(record, field) || (resourceField !== undefined && Object.prototype.hasOwnProperty.call(record, resourceField)))),
    );
    if (!relations && !changesRelation) return { resource, id, related };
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
  return { resource, id, related };
}

export function overlaps(left: Footprint, right: Footprint): boolean {
  if (!left || !right) return true;
  return (left.resource === right.resource && left.id === right.id) ||
    left.related.has(right.resource) || right.related.has(left.resource) ||
    [...left.related].some((table) => right.related.has(table));
}
