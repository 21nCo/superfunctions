import { componentName, loadConfig, resolveOutputDirectory } from "../config.js";
import { loadCustomSets } from "../custom.js";
import { buildManifest, checkLicenses, renderNotices } from "../license.js";
import { resolveIcon } from "../resolve.js";
import { emitters } from "../targets/index.js";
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
  const svgOutputs = new Set(targets.filter(({ framework }) => framework === "svg").map(({ directory }) => directory));
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report, svgOutputs);
  const resolved = config.icons.map((item) => {
    const ref = typeof item === "string" ? item : item.icon;
    const [prefix, name] = ref.split(":");
    const set = custom?.get(prefix);
    const icon = set ? set.get(name) : resolveIcon(ref, { cwd: configDir });
    if (!icon) throw new Error(`Unknown icon "${ref}" in custom set "${prefix}".`);
    return { name: componentName(item), icon };
  });
  const icons = resolved.map(({ icon }) => icon);
  const violations = checkLicenses(icons, config);
  if (violations.length) throw new Error(violations.map(({ message }) => message).join("\n"));

  const manifest = buildManifest(icons, config);
  const byRef = new Map(manifest.map((entry) => [entry.icon, entry]));
  const prepared = resolved.map(({ name, icon }) => {
    const ref = `${icon.prefix}:${icon.name}`;
    const { body, instanceParts } = prepareIconBody(icon.body, ref, name);
    return { name, icon: { ...icon, body }, instanceParts, license: byRef.get(ref)! };
  }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  const notices = [
    { path: "iconfn-licenses.json", contents: `${JSON.stringify({ generatedBy, icons: manifest }, null, 2)}\n` },
    { path: "ICON-NOTICES.txt", contents: `# ${generatedBy}\n${renderNotices(manifest)}` },
  ];
  return applyOutputs(targets.map(({ emit, directory }) => ({ directory, icons: emit(prepared), notices })), check);
}
