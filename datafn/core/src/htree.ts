import { getReadableRelationFields } from "./permissions.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import type { DatafnRelationSchema, DatafnSchema } from "./types.js";

type Row = Record<string, unknown>;
type Child = { id: string; row: Row; depth: number; keys: string[] };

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
  const selfTree = isSelfHtree(relation, resource);
  // Keep existing direct lookups with a stored anchor. Recursive and
  // missing-anchor lookups need path evidence the client can also read.
  if (selfTree && readable && !readable.has(pathField) && (deep || anchor[pathField] == null)) return [];
  const fkField = selfTree &&
    (!readable || (readable.has(pathField) && readable.has(fk))) ? fk : undefined;
  const prefixes = anchorPrefixes(anchor, candidates, anchorId, pathField, fkField);
  const prefixDepths = prefixes.map(segmentCount);
  const depth = prefixDepths[prefixDepths.length - 1];
  const competingRoots = new Set<string>();
  let maxPathLength = 0;
  if (deep && fkField) {
    for (const row of candidates) {
      const path = readHtreePath(row[pathField]);
      maxPathLength = Math.max(maxPathLength, path.length);
      // A different root (including a pathless row's relative coordinate)
      // can start with the same text when IDs contain hyphens.
      const id = row.id;
      if (!path && typeof id === "string" && prefixes.some((prefix) => id.startsWith(`${prefix}-`))) {
        competingRoots.add(id);
      }
    }
  }
  const hasCompetingRoot = (path: string, prefixLength: number) => {
    if (competingRoots.size === 0) return false;
    for (let end = path.length; end > prefixLength; end = path.lastIndexOf("-", end - 1)) {
      if (competingRoots.has(path.slice(0, end))) return true;
    }
    return false;
  };

  const result: Child[] = [];
  const seen = new Set([anchorId]);
  const add = (row: Row, childDepth: number, parentKeys: readonly string[]) => {
    if (typeof row.id !== "string" || seen.has(row.id)) return;
    seen.add(row.id);
    const id = row.id;
    const keys = parentKeys.flatMap((key) =>
      key.length + id.length < maxPathLength ? [`${key}-${id}`] : [],
    );
    if (row[pathField] == null && id.length <= maxPathLength) keys.push(id);
    result.push({ row, id, depth: childDepth, keys });
  };
  const byFk = new Map<string, Row[]>();
  const byPath = new Map<string, Row[]>();
  for (const row of candidates) {
    const stored = row[pathField];
    const path = readHtreePath(stored);
    if (path) {
      const index = prefixes.findIndex((prefix) =>
        path === prefix || (deep && path.startsWith(`${prefix}-`) && !hasCompetingRoot(path, prefix.length)),
      );
      if (index !== -1) {
        const suffix = path.slice(prefixes[index].length);
        add(row, depth + segmentCount(path) - prefixDepths[index], prefixes.map((prefix) => prefix + suffix));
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

  for (const child of byFk.get(anchorId) ?? []) add(child, depth, prefixes);
  if (deep && fkField) {
    // Walk exact parent keys for the newly reachable subtrees. A prefix ending
    // within a hyphenated ID is insufficient evidence of a legacy edge.
    for (const child of result) {
      const childDepth = child.depth + segmentCount(child.id);
      for (const key of child.keys) {
        for (const row of byPath.get(key) ?? []) add(row, childDepth, child.keys);
      }
      for (const row of byFk.get(child.id) ?? []) add(row, childDepth, child.keys);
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
