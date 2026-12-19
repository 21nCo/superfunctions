import { getReadableRelationFields } from "./permissions.js";
import { endpointList } from "./relation-endpoints.js";
import { relationFkFieldForHtree } from "./relation-fks.js";
import { ANCESTOR_INACTIVE_FIELD } from "./system-fields.js";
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

function* pathsAt(paths: readonly string[], key: string, deep: boolean): Iterable<string> {
  yield key;
  if (!deep) return;
  const prefix = `${key}-`;
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (paths[mid] < prefix) low = mid + 1;
    else high = mid;
  }
  for (let index = low; paths[index]?.startsWith(prefix); index += 1) yield paths[index];
}

/** A pathless anchor can have children stored under its full or relative path. */
function anchorPrefixes(
  anchor: Row,
  lookupRows: () => ReadonlyMap<unknown, Row>,
  id: string,
  pathField: string,
  fkField: string | undefined,
): string[] {
  const path = readHtreePath(anchor[pathField]);
  if (path) return [`${path}-${id}`];
  const prefixes = [id];
  if (anchor[pathField] != null || !fkField || typeof anchor[fkField] !== "string") return prefixes;

  const byId = lookupRows();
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
  // Keep existing direct lookups with a stored anchor. Recursive and
  // missing-anchor lookups need path and inactivity evidence the client has.
  if (selfTree && (hidesInactive || (readable && !readable.has(pathField))) &&
    (deep || anchor[pathField] == null)) return [];
  const fkField = selfTree && !hidesInactive &&
    (!readable || (readable.has(pathField) && readable.has(fk))) ? fk : undefined;
  let rowsById: Map<unknown, Row> | undefined;
  const lookupRows = () => rowsById ??= new Map(candidates.map((row) => [row.id, row]));
  const prefixes = anchorPrefixes(anchor, lookupRows, anchorId, pathField, fkField);
  const prefixDepths = prefixes.map(segmentCount);
  const depth = prefixDepths[prefixDepths.length - 1];
  const rootKeys = new Set<string>();
  let maxPathLength = 0;
  if (fkField) {
    for (const row of candidates) {
      const path = readHtreePath(row[pathField]);
      maxPathLength = Math.max(maxPathLength, path.length);
      // A different root (including a pathless row's relative coordinate)
      // can start with the same text when IDs contain hyphens.
      if (!path && typeof row.id === "string") rootKeys.add(row.id);
    }
  }
  const hasCompetingRoot = (path: string, prefixLength: number) => {
    if (rootKeys.size === 0) return false;
    for (let end = path.length; end > prefixLength; end = path.lastIndexOf("-", end - 1)) {
      if (rootKeys.has(path.slice(0, end))) return true;
    }
    return false;
  };
  const inferredById = new Map<string, string[]>();
  const matchesPath = (row: Row, path: string, key: string, parentId: string) => {
    if (rootKeys.has(key) && fkField) {
      // The inferred parent coordinate is also an independent row's key.
      // An exact child must name its real parent to settle that ambiguity.
      const fkParent = row[fkField];
      if (key !== parentId) return path === key && fkParent === parentId;
      if (path === key && typeof fkParent === "string" && fkParent !== parentId) {
        const other = lookupRows().get(fkParent);
        if (other?.[pathField] == null && other) {
          const inferred = inferredById.get(fkParent) ??
            anchorPrefixes(other, lookupRows, fkParent, pathField, fkField);
          inferredById.set(fkParent, inferred);
          if (inferred.includes(key)) return false;
        }
      }
    }
    return path === key || (deep && path.startsWith(`${key}-`) && !hasCompetingRoot(path, key.length));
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
      const index = prefixes.findIndex((prefix) => matchesPath(row, path, prefix, anchorId));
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
    const paths = [...byPath.keys()].sort();
    for (const child of result) {
      const childDepth = child.depth + segmentCount(child.id);
      const relativeTree = child.row[pathField] == null;
      // Stored paths can retain descendants behind invisible intermediates.
      // Apply the same ambiguity check to newly reached legacy coordinates.
      for (const key of child.keys) {
        for (const path of pathsAt(paths, key, relativeTree)) {
          for (const row of byPath.get(path) ?? []) {
            if (!matchesPath(row, path, key, child.id)) continue;
            const suffix = path.slice(key.length);
            add(row, childDepth + segmentCount(path) - segmentCount(key), child.keys.map((alias) => alias + suffix));
          }
        }
      }
      for (const row of byFk.get(child.id) ?? []) add(row, childDepth, child.keys);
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
