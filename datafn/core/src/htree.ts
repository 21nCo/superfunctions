import { firstEndpoint, resolveEndpointResource } from "./relation-endpoints.js";
import { getRelationFkFieldsForResource } from "./relation-fks.js";
import type { DatafnRelationSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;
type ChildRow = { row: Row; id: string };
type Child = ChildRow & { depth: number };

export function readHtreePath(value: unknown): string {
  if (Array.isArray(value)) return value.filter(Boolean).join("-");
  return typeof value === "string" ? value : "";
}

/**
 * Expand an htree over the rows the caller can read. A stored path wins over
 * the FK, including the empty string that explicitly marks a root.
 */
export function selectHtreeChildren(
  anchor: Row,
  candidates: readonly Row[],
  relation: DatafnRelationSchema,
  schema: DatafnSchema,
  resource: string,
  deep: boolean,
): Row[] {
  if (typeof anchor.id !== "string") return [];
  const pathField = relation.pathField || "parentPath";
  const anchorPath = readHtreePath(anchor[pathField]);
  const prefix = anchorPath ? `${anchorPath}-${anchor.id}` : anchor.id;
  const firstDepth = prefix.split("-").length;
  const fk = getRelationFkFieldsForResource(
    { resources: [], relations: [relation] },
    firstEndpoint(relation.to),
  )[0];

  const result: Child[] = [];
  const seen = new Set([anchor.id]);
  const add = (child: Child) => {
    if (seen.has(child.id)) return;
    seen.add(child.id);
    result.push(child);
  };
  const byParent = new Map<string, ChildRow[]>();
  const legacyIds = new Set<string>();
  for (const row of candidates) {
    if (typeof row.id !== "string") continue;
    const stored = row[pathField];
    const path = readHtreePath(stored);
    if (path === prefix || (deep && path.startsWith(`${prefix}-`))) {
      add({ row, id: row.id, depth: deep ? path.split("-").length : firstDepth });
    } else if (stored == null && fk) {
      const parent = row[fk.field];
      if (typeof parent !== "string" || !parent || (!deep && parent !== anchor.id)) continue;
      if (fk.resourceField) {
        const parentResource = row[fk.resourceField] ??
          resolveEndpointResource(relation.from, parent, schema);
        if (parentResource !== resource) continue;
      }
      const children = byParent.get(parent) ?? [];
      children.push({ row, id: row.id });
      byParent.set(parent, children);
      legacyIds.add(row.id);
    }
  }

  for (const child of byParent.get(anchor.id) ?? []) add({ ...child, depth: firstDepth });
  if (deep && result.some(({ id }) => legacyIds.has(id) || byParent.has(id))) {
    // A populated subtree can start at a legacy row's ID because that row
    // had no path when its descendants were written. Index those prefixes
    // once so traversal visits only the matching rows at each step.
    const byLegacyPrefix = new Map<string, Child[]>();
    for (const row of candidates) {
      const id = row.id;
      if (typeof id !== "string" || seen.has(id)) continue;
      const path = readHtreePath(row[pathField]);
      let depth = 1;
      for (let end = path.length; end > 0; end = path.lastIndexOf("-", end - 1)) {
        const parent = path.slice(0, end);
        if (legacyIds.has(parent)) {
          const children = byLegacyPrefix.get(parent) ?? [];
          children.push({ row, id, depth });
          byLegacyPrefix.set(parent, children);
        }
        depth += 1;
      }
    }
    // Appending only unseen IDs bounds the walk even if legacy FKs cycle.
    for (const { id, depth } of result) {
      for (const child of byParent.get(id) ?? []) add({ ...child, depth: depth + 1 });
      for (const child of byLegacyPrefix.get(id) ?? []) add({ ...child, depth: depth + child.depth });
    }
  }

  return result.sort((a, b) => {
    const aOrder = typeof a.row.sortOrder === "number" ? a.row.sortOrder : undefined;
    const bOrder = typeof b.row.sortOrder === "number" ? b.row.sortOrder : undefined;
    if (aOrder !== undefined || bOrder !== undefined) {
      if (aOrder === undefined) return 1;
      if (bOrder === undefined) return -1;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    return (deep ? a.depth - b.depth : 0) || a.id.localeCompare(b.id);
  }).map(({ row }) => row);
}
