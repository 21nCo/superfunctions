import { iconReference, loadConfig } from "./config.js";
import { createProjectIconResolver, loadCustomSets } from "./custom.js";
import { hashIcon, lockName, readLock } from "./lock.js";

export async function diffIcons(configPath: string, report: (message: string) => void) {
  const { config, configDir } = loadConfig(configPath);
  const previous = readLock(configDir);
  if (!previous) throw new Error(`Missing ${lockName}. Run iconfn generate to create it.`);
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report);
  const resolver = createProjectIconResolver(configDir, custom);
  const configured = new Set(config.icons.map(iconReference));
  const refs = new Set([...configured, ...Object.keys(previous.lock.icons)]);
  const result = { added: [] as string[], removed: [] as string[], changed: [] as string[] };
  for (const ref of [...refs].sort()) {
    const hadIcon = Object.hasOwn(previous.lock.icons, ref);
    const icon = configured.has(ref) ? resolver.resolve(ref, hadIcon) : undefined;
    if (!icon) {
      if (hadIcon) result.removed.push(ref);
    } else {
      const hash = hashIcon(icon);
      if (!hadIcon) result.added.push(ref);
      else if (hash !== previous.lock.icons[ref]) result.changed.push(ref);
    }
  }
  return result;
}
