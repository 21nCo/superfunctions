import { resolveCapabilities } from "./capabilities.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import { resourceRequiresAncestorInactive } from "./system-fields.js";
import type { DatafnRelationSchema, DatafnResourceSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;

function selfHtreeParentId(relation: DatafnRelationSchema, row: Row): string | undefined {
  const [from, ...otherFrom] = endpointList(relation.from);
  const [to, ...otherTo] = endpointList(relation.to);
  if (from !== to || otherFrom.length > 0 || otherTo.length > 0) return undefined;
  const parentId = row[relationFkFieldForHtree(relation)];
  return typeof parentId === "string" && parentId ? parentId : undefined;
}

/** A stored path, including the empty root path, takes precedence over a link. */
function linkedHtreeParentId(relation: DatafnRelationSchema, row: Row): string | undefined {
  return row[relation.pathField || "parentPath"] == null ? selfHtreeParentId(relation, row) : undefined;
}

/** Rows linked directly to `parentId`, for writes that pass state down the tree. */
export function linkedHtreeChildren(
  relation: DatafnRelationSchema,
  rows: readonly Row[],
  parentId: string,
): Row[] {
  return rows.filter((row) => row.id !== parentId && linkedHtreeParentId(relation, row) === parentId);
}

/**
 * Whether the row names itself as parent or the linked parent chain leads
 * back to it. A stored path ends the walk and can place the parent below the row.
 */
export async function htreeLinkClosesCycle(
  relation: DatafnRelationSchema,
  row: Row,
  load: (id: string) => Promise<Row | null | undefined>,
): Promise<boolean> {
  const parentId = selfHtreeParentId(relation, row);
  if (parentId !== undefined && parentId === row.id) return true;
  const pathField = relation.pathField || "parentPath";
  const seen = new Set<string>();
  let id = row[pathField] == null ? parentId : undefined;
  while (id !== undefined && !seen.has(id)) {
    if (id === row.id) return true;
    seen.add(id);
    const parent = await load(id);
    const parentPath = parent?.[pathField];
    if (typeof parentPath === "string" && typeof row.id === "string") {
      return parentPath === row.id || parentPath.startsWith(`${row.id}-`);
    }
    id = parent ? linkedHtreeParentId(relation, parent) : undefined;
  }
  return false;
}

/** Whether the resource's read policy lets a caller read every one of `names`. */
function canReadFields(schema: DatafnSchema, resource: DatafnResourceSchema, names: string[]): boolean {
  let readable = resource.permissions && (resource.permissions.read?.fields ?? []);
  if (!readable && resource.defaultPermissions !== false) {
    const defaults = schema.defaultPermissions;
    const { read, write } = typeof defaults === "string" ? { read: defaults, write: defaults } : defaults ?? {};
    if (read === "allResourceFields") readable = resource.fields.map((field) => field.name);
    else if (write === "allResourceFields") readable = [];
  }
  return !readable || names.every((name) => readable.includes(name));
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
  metadata?: { includeArchived?: boolean; includeTrashed?: boolean; includeAncestorInactive?: boolean | null };
}): Map<Row, string> {
  const { schema, relation, anchor, rows, placed, pathOf, deep, metadata } = options;
  const selected = new Map<Row, string>();
  const resource = schema.resources.find((entry) => entry.name === endpointList(relation.to)[0]);
  const treeFields = [relation.pathField || "parentPath", relationFkFieldForHtree(relation)];
  if (!resource || !canReadFields(schema, resource, treeFields)) return selected;

  const byParent = new Map<string, Row[]>();
  for (const row of rows) {
    const parentId = linkedHtreeParentId(relation, row);
    if (parentId === undefined || parentId === row.id) continue;
    const siblings = byParent.get(parentId);
    if (siblings) siblings.push(row);
    else byParent.set(parentId, [row]);
  }

  const capabilities = resolveCapabilities(schema.capabilities, resource.capabilities);
  const hidesArchived = metadata?.includeArchived !== true && capabilities.includes("archivable");
  const hidesTrashed = metadata?.includeTrashed !== true && capabilities.includes("trash");
  const hidesInherited = metadata?.includeAncestorInactive !== true &&
    resourceRequiresAncestorInactive(schema.relations, resource.name);
  // Older writes left the flag of linked rows unset, so the parent's own state counts too.
  const closed = (row: Row) => hidesInherited && relation.inheritsInactive === true &&
    (row.isArchived === true || row.trashedAt != null || row.isAncestorInactive === true);
  const seen = new Set([anchor.id, ...placed.map((row) => row.id)]);
  const parents = (deep ? [anchor, ...placed] : [anchor]).filter((row) => !closed(row)).map((row) => ({ id: String(row.id), path: pathOf(row) }));
  for (const parent of parents) {
    const path = parent.path ? `${parent.path}-${parent.id}` : parent.id;
    for (const child of byParent.get(parent.id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (deep && !closed(child)) parents.push({ id: String(child.id), path });
      if ((hidesArchived && child.isArchived === true) || (hidesTrashed && child.trashedAt != null) ||
          (hidesInherited && child.isAncestorInactive === true)) continue;
      selected.set(child, path);
    }
  }
  return selected;
}
