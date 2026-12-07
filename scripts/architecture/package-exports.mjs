export function exportEntries(exports) {
  if (exports && typeof exports === "object" && !Array.isArray(exports) &&
      Object.keys(exports).some(key => key.startsWith("."))) return exports;
  return { ".": exports };
}

export function matchExport(entries, subpath) {
  if (Object.hasOwn(entries, subpath)) return { target: entries[subpath] };

  const patterns = Object.keys(entries).filter(key => key.includes("*"))
    .sort((left, right) => right.indexOf("*") - left.indexOf("*") || right.length - left.length);
  for (const pattern of patterns) {
    const star = pattern.indexOf("*");
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length > prefix.length + suffix.length) {
      return { target: entries[pattern], capture: subpath.slice(prefix.length, subpath.length - suffix.length) };
    }
  }
}

// Inspect literal paths in the manifest without selecting runtime conditions.
export function literalTargets(value) {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(literalTargets);
}
