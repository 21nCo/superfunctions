/**
 * Resolves a dependency from an explicit pnpm graph or an npm node_modules tree.
 */
export function resolveLockEntry(packages, from, packageName) {
  if (packages[from]?.targets) {
    const target = packages[from].targets[packageName];
    return target && Object.hasOwn(packages, target) ? target : undefined;
  }
  let base = from;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${packageName}` : `node_modules/${packageName}`;
    if (Object.hasOwn(packages, candidate)) {
      const entry = packages[candidate];
      if (entry?.link && typeof entry.resolved === "string" && Object.hasOwn(packages, entry.resolved)) {
        return entry.resolved;
      }
      return candidate;
    }
    if (!base) return undefined;
    const nested = base.lastIndexOf("/node_modules/");
    if (nested >= 0) base = base.slice(0, nested);
    else if (base.startsWith("node_modules/")) base = "";
    else base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
  }
}
