import { getReadableRelationFields } from "./permissions.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import type { DatafnRelationSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;
type Child = { row: Row; id: string; depth: number; key: string };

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

/** A pathless anchor can have children stored under its full or relative path. */
function anchorPrefixes(
  anchor: Row,
  candidates: readonly Row[],
  id: string,
  pathField: string,
  fkField: string | undefined,
): string[] {
  const path = readHtreePath(anchor[pathField]);
  if (path) return [`${path}-${id}`];
  const prefixes = [id];
  if (anchor[pathField] != null || !fkField || typeof anchor[fkField] !== "string") return prefixes;

  const byId = new Map(candidates.map((row) => [row.id, row]));
  const seen = new Set([id]);
  let parentId: unknown = anchor[fkField];
  let prefix = id;
  while (typeof parentId === "string" && parentId) {
    if (seen.has(parentId)) return [id];
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    prefix = `${parentId}-${prefix}`;
    const parentPath = readHtreePath(parent[pathField]);
    if (parentPath) prefix = `${parentPath}-${prefix}`;
    prefixes.push(prefix);
    if (parent[pathField] != null) break;
    parentId = parent[fkField];
  }
  return prefixes;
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
  const anchorId = anchor.id;
  if (typeof anchorId !== "string" || !anchorId) return [];
  const pathField = relation.pathField || "parentPath";
  const fk = relationFkFieldForHtree(relation);
  const definition = schema.resources.find((entry) => entry.name === resource);
  const readable = definition && getReadableRelationFields(schema, definition);
  const fkField = isSelfHtree(relation, resource) &&
    (!readable || (readable.has(pathField) && readable.has(fk))) ? fk : undefined;
  const prefixes = anchorPrefixes(anchor, candidates, anchorId, pathField, fkField);
  const prefixDepths = prefixes.map(segmentCount);
  const depth = prefixDepths[prefixDepths.length - 1];
  const anchorKey = prefixes[prefixes.length - 1];
  const hasLegacyParent = fkField && anchor[pathField] == null && Boolean(anchor[fkField]);

  const result: Child[] = [];
  const seen = new Set([anchorId]);
  const add = (row: Row, childDepth: number, parentKey = readHtreePath(row[pathField])) => {
    if (typeof row.id !== "string" || seen.has(row.id)) return;
    seen.add(row.id);
    const key = parentKey ? `${parentKey}-${row.id}` : row.id;
    result.push({ row, id: row.id, depth: childDepth, key });
  };
  const byFk = new Map<string, Row[]>();
  const byPath = new Map<string, Row[]>();
  for (const row of candidates) {
    const stored = row[pathField];
    const path = readHtreePath(stored);
    if (path) {
      const index = prefixes.findIndex((prefix, i) =>
        path === prefix || (i === 0 && deep && !hasLegacyParent && path.startsWith(`${prefix}-`)),
      );
      if (index !== -1) {
        add(row, depth + segmentCount(path) - prefixDepths[index]);
      } else if (deep && fkField) {
        const children = byPath.get(path) ?? [];
        children.push(row);
        byPath.set(path, children);
      }
    } else if (stored == null && fkField) {
      const parent = row[fkField];
      if (typeof parent !== "string" || !parent || (!deep && parent !== anchorId)) continue;
      const children = byFk.get(parent) ?? [];
      children.push(row);
      byFk.set(parent, children);
    }
  }

  for (const child of byFk.get(anchorId) ?? []) add(child, depth, anchorKey);
  if (deep && fkField) {
    // Walk exact parent keys for the newly reachable subtrees. A prefix ending
    // within a hyphenated ID is insufficient evidence of a legacy edge.
    for (const child of result) {
      const childDepth = child.depth + segmentCount(child.id);
      for (const row of byPath.get(child.key) ?? []) add(row, childDepth);
      if (child.row[pathField] == null) {
        for (const row of byPath.get(child.id) ?? []) add(row, childDepth);
      }
      for (const row of byFk.get(child.id) ?? []) add(row, childDepth, child.key);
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
