import { resolveCapabilities } from "./capabilities.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import type { DatafnRelationSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;

/**
 * The parent a row of a self-tree is linked to by its parent field alone.
 * Undefined for a row with a stored path of any kind, the empty root path
 * included: such a row is placed by its path only.
 */
function linkedHtreeParentId(relation: DatafnRelationSchema, row: Row): string | undefined {
  const [from, ...otherFrom] = endpointList(relation.from);
  const [to, ...otherTo] = endpointList(relation.to);
  if (from !== to || otherFrom.length > 0 || otherTo.length > 0) return undefined;
  if (row[relation.pathField || "parentPath"] != null) return undefined;
  const parentId = row[relationFkFieldForHtree(relation)];
  return typeof parentId === "string" && parentId && parentId !== row.id ? parentId : undefined;
}

/**
 * Rows linked directly to `parentId`, for writes that pass state down the tree.
 * A link that closes a cycle is left out, or its rows would keep each other inactive.
 */
export function linkedHtreeChildren(
  relation: DatafnRelationSchema,
  rows: readonly Row[],
  parentId: string,
): Row[] {
  const children = rows.filter((row) => linkedHtreeParentId(relation, row) === parentId);
  if (children.length === 0) return children;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const above = new Set<unknown>();
  for (let id: unknown = parentId; id && !above.has(id); id = byId.get(id)?.[relationFkFieldForHtree(relation)]) {
    above.add(id);
  }
  return children.filter((child) => !above.has(child.id));
}

/**
 * Rows to select below `anchor` in addition to `placed`, the rows its stored
 * path selects. `rows` holds only what the reader may see, so a link to any
 * other row stays unresolved. Each row comes with the path of its place, for sorting.
 */
export function selectLinkedHtreeRows(options: {
  schema: DatafnSchema;
  relation: DatafnRelationSchema;
  anchor: Row;
  rows: readonly Row[];
  placed: readonly Row[];
  pathOf: (row: Row) => string;
  deep: boolean;
  metadata?: { includeArchived?: boolean; includeTrashed?: boolean };
}): Map<Row, string> {
  const { schema, relation, anchor, rows, placed, pathOf, deep, metadata } = options;
  const selected = new Map<Row, string>();
  const resource = schema.resources.find((entry) => entry.name === endpointList(relation.to)[0]);
  const treeFields = [relation.pathField || "parentPath", relationFkFieldForHtree(relation)];
  if (!resource || (resource.permissions &&
      !treeFields.every((field) => resource.permissions?.read?.fields?.includes(field)))) return selected;

  const byParent = new Map<string, Row[]>();
  for (const row of rows) {
    const parentId = linkedHtreeParentId(relation, row);
    if (parentId === undefined) continue;
    const siblings = byParent.get(parentId);
    if (siblings) siblings.push(row);
    else byParent.set(parentId, [row]);
  }

  const capabilities = resolveCapabilities(schema.capabilities, resource.capabilities);
  const hidesArchived = metadata?.includeArchived !== true && capabilities.includes("archivable");
  const hidesTrashed = metadata?.includeTrashed !== true && capabilities.includes("trash");
  const seen = new Set([anchor.id, ...placed.map((row) => row.id)]);
  const parents = (deep ? [anchor, ...placed] : [anchor]).map((row) => ({ id: String(row.id), path: pathOf(row) }));
  for (const parent of parents) {
    const path = parent.path ? `${parent.path}-${parent.id}` : parent.id;
    for (const child of byParent.get(parent.id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (deep) parents.push({ id: String(child.id), path });
      if ((hidesArchived && child.isArchived === true) || (hidesTrashed && child.trashedAt != null)) continue;
      selected.set(child, path);
    }
  }
  return selected;
}
