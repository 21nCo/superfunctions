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
  { includeAncestorInactive = false, storedPathsOnly = false } = {},
): Row[] {
  const anchorId = anchor.id;
  if (typeof anchorId !== "string" || !anchorId) return [];
  const pathField = relation.pathField || "parentPath";
  const fk = relationFkFieldForHtree(relation);
  const definition = schema.resources.find((entry) => entry.name === resource);
  const readable = definition && getReadableRelationFields(schema, definition);
  const selfTree = !storedPathsOnly && isSelfHtree(relation, resource);
  const hidesInactive = relation.inheritsInactive === true && !includeAncestorInactive &&
    readable && !readable.has(ANCESTOR_INACTIVE_FIELD);
  // Preserve stored-path direct lookups. The new recursive and missing-path
  // cases require the same readable evidence on the server and client.
  if (selfTree && (deep || anchor[pathField] == null) &&
    (hidesInactive || (readable && !readable.has(pathField)))) return [];
  const fkField = selfTree && !hidesInactive &&
    (!readable || (readable.has(pathField) && readable.has(fk))) ? fk : undefined;
  if (selfTree && anchor[pathField] == null && !fkField) return [];
  const anchorPath = readHtreePath(anchor[pathField]);
  const hasExplicitParent = anchor[pathField] == null && fkField &&
    typeof anchor[fkField] === "string" && anchor[fkField] !== "";
  const prefix = anchorPath ? `${anchorPath}-${anchorId}` : anchorId;
  const depth = segmentCount(prefix);
  const rootKeys = new Set<string>();
  const storedParentsByCoordinate = new Map<string, Set<string>>();
  const rowsById = new Map<string, Row>();
  if (selfTree) {
    for (const row of candidates) {
      if (typeof row.id !== "string") continue;
      if (fkField) rowsById.set(row.id, row);
      const parent = fkField ? row[fkField] : undefined;
      const storedParent = readHtreePath(row[pathField]);
      if (storedParent) {
        const coordinate = `${storedParent}-${row.id}`;
        const parents = storedParentsByCoordinate.get(coordinate) ?? new Set<string>();
        parents.add(storedParent);
        storedParentsByCoordinate.set(coordinate, parents);
      } else if (row[pathField] != null || typeof parent !== "string" || !parent) {
        rootKeys.add(row.id);
      }
    }
  }
  const hasOverlappingRoots = (path: string) => {
    if (rootKeys.size < 2) return false;
    let roots = 0;
    for (let end = path.length; end > 0; end = path.lastIndexOf("-", end - 1)) {
      if (rootKeys.has(path.slice(0, end)) && ++roots === 2) return true;
    }
    return false;
  };
  const prefixHasAnotherOwner = (prefix !== anchorId && rootKeys.has(prefix)) ||
    [...(storedParentsByCoordinate.get(prefix) ?? [])].some((parent) => parent !== anchorPath);
  const crossesAnotherBranch = (path: string) => {
    // A sibling ID can extend the anchor's ID with hyphens. A coordinate
    // with a stored parent outside this branch needs explicit corroboration.
    for (let end = path.length; end > prefix.length; end = path.lastIndexOf("-", end - 1)) {
      const parents = storedParentsByCoordinate.get(path.slice(0, end));
      if (parents && [...parents].some((parent) => parent !== prefix && !parent.startsWith(`${prefix}-`))) return true;
    }
    return false;
  };
  const corroboratesMembership = (row: Row) => {
    if (!fkField) return false;
    let cursor = row;
    let path = readHtreePath(cursor[pathField]);
    while (path) {
      const parentId = cursor[fkField];
      if (typeof parentId !== "string") return false;
      const parent = parentId === anchorId ? anchor : rowsById.get(parentId);
      if (!parent) return false;
      const parentPath = readHtreePath(parent[pathField]);
      if (path !== (parentPath ? `${parentPath}-${parentId}` : parentId)) return false;
      if (parentId === anchorId) return true;
      if (!deep) return false;
      if (parentPath === prefix && !prefixHasAnotherOwner && !hasOverlappingRoots(prefix)) return true;
      // Each corroborated parent has a shorter stored path. A pathless
      // intermediate ends the proof without inferring another coordinate.
      cursor = parent;
      path = parentPath;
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
  for (const row of candidates) {
    const stored = row[pathField];
    const path = readHtreePath(stored);
    if (path) {
      if (hasExplicitParent) continue;
      const matchesPrefix = path === prefix || (deep && path.startsWith(`${prefix}-`));
      if (!matchesPrefix) continue;
      const parent = fkField ? row[fkField] : undefined;
      const parentRow = typeof parent === "string" ? rowsById.get(parent) : undefined;
      const grandparent = parentRow && fkField ? parentRow[fkField] : undefined;
      if (parentRow && parentRow[pathField] == null && parent !== anchorId &&
        typeof grandparent === "string" && grandparent && path.endsWith(`-${parent}`)) continue;
      if ((prefixHasAnotherOwner || hasOverlappingRoots(path) || crossesAnotherBranch(path)) &&
        !corroboratesMembership(row)) continue;
      add(row, path === prefix ? depth : segmentCount(path));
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
