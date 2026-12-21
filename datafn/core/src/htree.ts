import { getReadableRelationFields } from "./permissions.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import { ANCESTOR_INACTIVE_FIELD } from "./system-fields.js";
import type { DatafnRelationSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;
type Child = { id: string; row: Row; depth: number };

export function readHtreePath(value: unknown): string {
  if (Array.isArray(value)) return value.filter(Boolean).join("-");
  return typeof value === "string" ? value : "";
}

export function isSelfHtree(relation: DatafnRelationSchema, resource: string): boolean {
  const from = endpointList(relation.from);
  const to = endpointList(relation.to);
  return relation.type === "htree" && from.length === 1 && from[0] === resource &&
    to.length === 1 && to[0] === resource;
}

function segmentCount(path: string): number {
  return path.split("-").length;
}

/**
 * Expand an htree over the rows the caller can read. A stored path wins over
 * the FK, including the empty string that explicitly marks a root. A
 * pathless non-root can only expand links that name the parent explicitly.
 */
export function selectHtreeChildren(
  anchor: Row,
  candidates: readonly Row[],
  relation: DatafnRelationSchema,
  schema: DatafnSchema,
  resource: string,
  deep: boolean,
  includeAncestorInactive = false,
): Row[] {
  const anchorId = anchor.id;
  if (typeof anchorId !== "string" || !anchorId) return [];
  const pathField = relation.pathField || "parentPath";
  const fk = relationFkFieldForHtree(relation);
  const definition = schema.resources.find((entry) => entry.name === resource);
  const readable = definition && getReadableRelationFields(schema, definition);
  const selfTree = isSelfHtree(relation, resource);
  const hidesInactive = relation.inheritsInactive === true && !includeAncestorInactive &&
    readable && !readable.has(ANCESTOR_INACTIVE_FIELD);
  if (selfTree && (hidesInactive || (readable && !readable.has(pathField)))) return [];
  const fkField = selfTree && !hidesInactive &&
    (!readable || (readable.has(pathField) && readable.has(fk))) ? fk : undefined;
  const anchorPath = readHtreePath(anchor[pathField]);
  const hasExplicitParent = anchor[pathField] == null && fkField &&
    typeof anchor[fkField] === "string" && anchor[fkField] !== "";
  const prefix = anchorPath ? `${anchorPath}-${anchorId}` : anchorId;
  const depth = segmentCount(prefix);
  const rootKeys = new Set<string>();
  const rowsById = new Map<string, Row>();
  if (selfTree) {
    for (const row of candidates) {
      if (typeof row.id !== "string") continue;
      if (!readHtreePath(row[pathField])) rootKeys.add(row.id);
      if (fkField) rowsById.set(row.id, row);
    }
  }
  const hasCompetingRoot = (path: string, prefixLength: number) => {
    for (let end = path.length; end > prefixLength; end = path.lastIndexOf("-", end - 1)) {
      if (rootKeys.has(path.slice(0, end))) return true;
    }
    return false;
  };

  const result: Child[] = [];
  const seen = new Set(selfTree ? [anchorId] : []);
  const add = (row: Row, childDepth: number) => {
    if (typeof row.id !== "string" || seen.has(row.id)) return;
    seen.add(row.id);
    result.push({ row, id: row.id, depth: childDepth });
  };

  const byFk = new Map<string, Row[]>();
  const prefixIsCompetingRoot = prefix !== anchorId && rootKeys.has(prefix);
  for (const row of candidates) {
    const stored = row[pathField];
    const path = readHtreePath(stored);
    if (path) {
      if (hasExplicitParent) continue;
      const parent = fkField ? row[fkField] : undefined;
      const parentRow = typeof parent === "string" ? rowsById.get(parent) : undefined;
      const parentPath = parentRow ? readHtreePath(parentRow[pathField]) : "";
      const parentMatchesPath = parentPath !== "" && path === `${parentPath}-${parent}`;
      if (path === prefix) {
        if (parentMatchesPath && parent !== anchorId) continue;
        if (prefixIsCompetingRoot && parent !== anchorId) continue;
        // A path ending at a pathless non-root needs a verified coordinate.
        const grandparent = parentRow && fkField ? parentRow[fkField] : undefined;
        if (parentRow && parentRow[pathField] == null && parent !== anchorId &&
          typeof grandparent === "string" && grandparent && path.endsWith(`-${parent}`)) continue;
        add(row, depth);
      } else if (deep && !prefixIsCompetingRoot && path.startsWith(`${prefix}-`)) {
        // If the stored path also names a root, its declared parent must
        // corroborate the path from this anchor to the parent.
        const parentUnderAnchor = parentMatchesPath && (parentPath === prefix ||
          (parentPath.startsWith(`${prefix}-`) && !hasCompetingRoot(parentPath, prefix.length)));
        if (parentUnderAnchor || !hasCompetingRoot(path, prefix.length)) add(row, segmentCount(path));
      }
    } else if (stored == null && fkField) {
      const parent = row[fkField];
      if (typeof parent !== "string" || !parent || (!deep && parent !== anchorId)) continue;
      const children = byFk.get(parent) ?? [];
      children.push(row);
      byFk.set(parent, children);
    }
  }

  for (const child of byFk.get(anchorId) ?? []) add(child, depth);
  if (deep) {
    for (const { id, depth: parentDepth } of result) {
      for (const row of byFk.get(id) ?? []) add(row, parentDepth + segmentCount(id));
    }
  }

  const readsOrder = !selfTree || !readable || readable.has("sortOrder");
  return result.sort((a, b) => {
    const aOrder = readsOrder && typeof a.row.sortOrder === "number" ? a.row.sortOrder : undefined;
    const bOrder = readsOrder && typeof b.row.sortOrder === "number" ? b.row.sortOrder : undefined;
    if (aOrder !== undefined || bOrder !== undefined) {
      if (aOrder === undefined) return 1;
      if (bOrder === undefined) return -1;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    return (deep ? a.depth - b.depth : 0) || a.id.localeCompare(b.id);
  }).map(({ row }) => row);
}
