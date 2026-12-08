import { basename } from "node:path";
import { iconReference, readConfigSnapshot } from "./config.js";
import { createProjectIconResolver, loadCustomSets } from "./custom.js";
import { pendingUpdate } from "./generate/pending-update.js";
import { lockName, readLock, snapshotIcon } from "./lock.js";

export async function diffIcons(configPath: string, report: (message: string) => void) {
  const { config, configDir, file } = readConfigSnapshot(configPath);
  const configName = basename(file);
  if (pendingUpdate(configDir, configName).records.length) {
    report(`IconFn has a pending output update for ${JSON.stringify(configName)}. Run iconfn generate to finish it. If the sets changed, inspect the diff before using --update-lock.`);
  }
  const lock = readLock(configDir, configName)?.current;
  if (!lock) throw new Error(`Missing ${lockName} snapshot for ${configName}. Run iconfn generate to create it.`);
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report);
  const resolver = createProjectIconResolver(configDir, custom, (prefix) => lock.sets[prefix]?.package);
  const configured = new Set(config.icons.map(iconReference));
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
      else if (before.bodySha256 !== after.bodySha256 || before.width !== after.width || before.height !== after.height) {
        result.changed.push(ref);
      }
    }
  }
  return result;
}
