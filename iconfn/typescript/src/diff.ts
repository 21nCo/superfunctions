import { basename } from "node:path";
import { iconBindings, iconReferences, readConfigSnapshot, type IconMappings } from "./config.js";
import { createProjectIconResolver, loadCustomSets } from "./custom.js";
import { lockName, readLock, snapshotIcon } from "./lock.js";

export async function diffIcons(configPath: string, report: (message: string) => void) {
  const { config, icons, configDir, file } = readConfigSnapshot(configPath);
  const configName = basename(file);
  const snapshot = readLock(configDir, configName);
  if (snapshot?.pending) {
    report(`IconFn has a pending output update for ${JSON.stringify(configName)}. Run iconfn generate to finish it. If the sets changed, inspect the diff before using --update-lock.`);
  }
  const lock = snapshot?.current;
  if (!lock) throw new Error(`Missing ${lockName} snapshot for ${configName}. Run iconfn generate to create it.`);
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report);
  const resolver = createProjectIconResolver(configDir, custom, (prefix) => lock.sets[prefix]?.package);
  const configured = new Set(icons.flatMap(({ entry }) => iconReferences(entry)));
  const remapped = new Set<string>();
  const prevBindings = lock.bindings ?? {};
  for (const [name, binding] of Object.entries(iconBindings(icons))) {
    if (!Object.hasOwn(prevBindings, name) || sameBinding(prevBindings[name], binding)) continue;
    for (const ref of typeof binding === "string" ? [binding] : Object.values(binding.variants)) remapped.add(ref);
  }
  const refs = new Set([...configured, ...Object.keys(lock.icons)]);
  const result = { added: [] as string[], removed: [] as string[], changed: [] as string[] };
  for (const ref of [...refs].sort()) {
    const before = lock.icons[ref];
    const icon = configured.has(ref) ? resolver.resolve(ref, before !== undefined) : undefined;
    if (!icon) {
      if (before) result.removed.push(ref);
    } else {
      const after = snapshotIcon(icon);
      if (!before) result.added.push(ref);
      else if (remapped.has(ref) || before.bodySha256 !== after.bodySha256 || before.width !== after.width || before.height !== after.height) {
        result.changed.push(ref);
      }
    }
  }
  return result;
}

function sameBinding(before: IconMappings[string], after: IconMappings[string]): boolean {
  if (typeof before === "string" || typeof after === "string") return before === after;
  const variants = Object.entries(after.variants);
  return before.default === after.default && Object.keys(before.variants).length === variants.length &&
    variants.every(([variant, ref]) => before.variants[variant] === ref);
}
