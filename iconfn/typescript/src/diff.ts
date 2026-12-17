import { basename } from "node:path";
import { componentName, iconReference, iconReferences, isIconStyleFamily, readConfigSnapshot, type IconEntry, type IconMappings } from "./config.js";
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
  for (const { entry } of icons) {
    const name = componentName(entry);
    if (!Object.hasOwn(prevBindings, name)) continue;
    for (const ref of changedBindings(prevBindings[name], entry)) remapped.add(ref);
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

function changedBindings(before: IconMappings[string], entry: IconEntry): string[] {
  const oldVariants: Readonly<Record<string, string>> = typeof before === "string" ? {} : before.variants;
  const newVariants: Readonly<Record<string, string>> = isIconStyleFamily(entry) ? entry.variants : {};
  const oldDefault = typeof before === "string" ? before : before.variants[before.default];
  const newDefault = iconReference(entry);
  const changed = Object.entries(newVariants).filter(([variant, ref]) => oldVariants[variant] !== ref).map(([, ref]) => ref);
  for (const [variant, ref] of Object.entries(oldVariants)) {
    if (!Object.hasOwn(newVariants, variant)) changed.push(ref);
  }
  if (oldDefault !== newDefault || (typeof before !== "string" && isIconStyleFamily(entry) && before.default !== entry.default)) {
    changed.push(newDefault);
  }
  if (oldDefault === newDefault && (typeof before === "string") === isIconStyleFamily(entry)) {
    return changed.filter((ref) => ref !== newDefault);
  }
  return changed;
}
