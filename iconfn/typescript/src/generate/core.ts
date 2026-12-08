import { basename } from "node:path";
import { componentName, iconReference, readConfigSnapshot, resolveOutputDirectory } from "../config.js";
import { createProjectIconResolver, loadCustomSets } from "../custom.js";
import { buildManifest, checkLicenses, renderNotices } from "../license.js";
import { checkSetPins, lockName, readLock, renderLock } from "../lock.js";
import { emitters, type PreparedIcon } from "../targets/index.js";
import { prepareIconBody } from "./body.js";
import { generatedBy } from "./headers.js";
import { applyOutputs } from "./output.js";
import { pendingUpdate } from "./pending-update.js";

interface GenerateOptions {
  check?: boolean;
  updateLock?: boolean;
  report?: (message: string) => void;
}

export async function generate(
  configPath: string, { check = false, updateLock = false, report = () => {} }: GenerateOptions = {},
): Promise<string[]> {
  if (check && updateLock) throw new Error("--check and --update-lock cannot be used together.");
  const { config, configDir, file } = readConfigSnapshot(configPath);
  const configName = basename(file);
  const previous = readLock(configDir, configName);
  const targets = config.targets.map(({ framework, outDir }, index) => {
    const emit = emitters[framework];
    if (!emit) throw new Error(`Unsupported framework "${framework}"`);
    return { framework, emit, directory: resolveOutputDirectory(configDir, outDir, `${configPath} $/targets/${index}/outDir`) };
  });
  const outputDirectories = new Set(targets.map(({ directory }) => directory));
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report, outputDirectories);
  const resolver = createProjectIconResolver(configDir, custom, (prefix) => previous?.current?.sets[prefix]?.package);
  if (previous?.current && !updateLock) checkSetPins(previous.current, config.icons.map(iconReference), resolver.pin);
  const resolved = config.icons.map((item) => ({
    name: componentName(item),
    icon: resolver.resolve(iconReference(item))!,
  }));
  const icons = resolved.map(({ icon }) => icon);
  const violations = checkLicenses(icons, config);
  if (violations.length) throw new Error(violations.map(({ message }) => message).join("\n"));

  const manifest = buildManifest(icons, config);
  const byRef = new Map(manifest.map((entry) => [entry.icon, entry]));
  const notices = [
    { path: "iconfn-licenses.json", contents: `${JSON.stringify({ generatedBy, icons: manifest }, null, 2)}\n` },
    { path: "ICON-NOTICES.txt", contents: `# ${generatedBy}\n${renderNotices(manifest)}` },
  ];
  const prepared = new Map<"sprite" | "svg" | "component", PreparedIcon[]>();
  const outputs = targets.map(({ framework, emit, directory }) => {
    const mode = framework === "sprite" || framework === "svg" ? framework : "component";
    let preparedIcons = prepared.get(mode);
    if (!preparedIcons) {
      preparedIcons = resolved.map(({ name, icon }) => {
        const ref = `${icon.prefix}:${icon.name}`;
        const { body, instanceParts, tokenStroke, rootStroke } = prepareIconBody(icon.body, ref, name, {
          namespaceMissingReferences: mode === "sprite",
          strokeTokens: mode !== "svg",
        });
        return { name, icon: { ...icon, body }, instanceParts, tokenStroke, rootStroke, license: byRef.get(ref)! };
      }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
      prepared.set(mode, preparedIcons);
    }
    return { directory, icons: emit(preparedIcons, config), notices };
  });
  const contents = renderLock(icons, configName, previous?.lock);
  return applyOutputs(outputs, check, {
    directory: configDir,
    file: { path: lockName, contents },
    previous: previous?.contents,
    pending: pendingUpdate(configDir, configName),
  });
}
