import { componentName, iconReference, loadConfig, resolveOutputDirectory } from "../config.js";
import { loadCustomSets, resolveProjectIcon } from "../custom.js";
import { buildManifest, checkLicenses, renderNotices } from "../license.js";
import { emitters, type PreparedIcon } from "../targets/index.js";
import { prepareIconBody } from "./body.js";
import { generatedBy } from "./headers.js";
import { applyOutputs } from "./output.js";

interface GenerateOptions {
  check?: boolean;
  report?: (message: string) => void;
}

export async function generate(configPath: string, { check = false, report = () => {} }: GenerateOptions = {}): Promise<string[]> {
  const { config, configDir } = loadConfig(configPath);
  const targets = config.targets.map(({ framework, outDir }, index) => {
    const emit = emitters[framework];
    if (!emit) throw new Error(`Unsupported framework "${framework}"`);
    return { framework, emit, directory: resolveOutputDirectory(configDir, outDir, `${configPath} $/targets/${index}/outDir`) };
  });
  const outputDirectories = new Set(targets.map(({ directory }) => directory));
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report, outputDirectories);
  const resolved = config.icons.map((item) => ({
    name: componentName(item),
    icon: resolveProjectIcon(iconReference(item), configDir, custom),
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
  const prepared = new Map<boolean, PreparedIcon[]>();
  const outputs = targets.map(({ framework, emit, directory }) => {
    const namespaceMissingReferences = framework === "sprite";
    let preparedIcons = prepared.get(namespaceMissingReferences);
    if (!preparedIcons) {
      preparedIcons = resolved.map(({ name, icon }) => {
        const ref = `${icon.prefix}:${icon.name}`;
        const { body, instanceParts } = prepareIconBody(icon.body, ref, name, { namespaceMissingReferences });
        return { name, icon: { ...icon, body }, instanceParts, license: byRef.get(ref)! };
      }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
      prepared.set(namespaceMissingReferences, preparedIcons);
    }
    return { directory, icons: emit(preparedIcons, config), notices };
  });
  return applyOutputs(outputs, check);
}
