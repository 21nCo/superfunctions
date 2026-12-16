import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { componentName, iconReference, iconReferences, readConfigSnapshot, resolveOutputDirectory, validateConfig } from "./config.js";
import { createProjectIconResolver, loadCustomSets } from "./custom.js";
import { prepareIconBody } from "./generate/body.js";
import { checkLicenses } from "./license.js";
import { componentFile } from "./targets/component-file.js";

interface AddOptions {
  name?: string;
  report: (message: string) => void;
}

function hash(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

export async function addIcons(path: string, refs: string[], { name, report }: AddOptions): Promise<string[]> {
  const { config, icons, configDir, file, contents } = readConfigSnapshot(path);
  const seen = new Set(icons.flatMap(({ entry, logical }) => logical ? [] : iconReferences(entry)));
  const added: string[] = [];
  const items = config.icons.map((item, index) => {
    const { entry, logical } = icons[index];
    return { item, ref: logical ? componentName(entry) : iconReference(entry) };
  });
  for (const ref of refs) {
    if (seen.has(ref)) {
      report(`Already configured: ${ref}`);
      continue;
    }
    seen.add(ref);
    added.push(ref);
    items.push({ item: name === undefined ? ref : { icon: ref, name }, ref });
  }
  if (!added.length) return added;
  items.sort((left, right) => left.ref < right.ref ? -1 : Number(left.ref > right.ref));
  const next = { ...config, icons: items.map(({ item }) => item) };
  const validated = validateConfig(next, path, configDir);
  for (const { framework } of config.targets) {
    if (framework === "sprite") continue;
    for (const { entry } of validated.icons) componentFile(framework, componentName(entry));
  }

  const requestedPrefixes = new Set(added.map((ref) => ref.split(":")[0]));
  const definitions = Object.entries(config.custom ?? {}).filter(([prefix]) => requestedPrefixes.has(prefix));
  const outputDirs = new Set(config.targets.map(({ outDir }, index) =>
    resolveOutputDirectory(configDir, outDir, `${path} $/targets/${index}/outDir`)));
  const custom = await loadCustomSets(configDir, Object.fromEntries(definitions), report, outputDirs);
  const resolver = createProjectIconResolver(configDir, custom);
  const resolved = added.map((ref) => resolver.resolve(ref)!);
  const violations = checkLicenses(resolved, config);
  if (violations.length) throw new Error(violations.map(({ message }) => message).join("\n"));
  for (const icon of resolved) {
    const ref = `${icon.prefix}:${icon.name}`;
    prepareIconBody(icon.body, ref, componentName(name === undefined ? ref : { icon: ref, name }));
  }

  const tempDir = mkdtempSync(join(configDir, ".iconfn-"));
  try {
    const pending = join(tempDir, "config.json");
    writeFileSync(pending, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    chmodSync(pending, statSync(file).mode & 0o777);
    try {
      if (realpathSync.native(path) !== file || hash(readFileSync(file)) !== hash(contents)) {
        throw new Error("Configuration changed");
      }
    } catch (error) {
      throw new Error(`IconFn config "${path}" changed on disk. Retry the add command.`, { cause: error });
    }
    renameSync(pending, file);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  return added;
}
