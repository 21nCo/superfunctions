import { componentName, loadConfig, resolveOutputDirectory } from "../config.js";
import { buildManifest, checkLicenses, renderNotices } from "../license.js";
import { resolveIcon } from "../resolve.js";
import { emitters } from "../targets/index.js";
import { prepareIconBody } from "./body.js";
import { generatedBy } from "./headers.js";
import { applyOutputs } from "./output.js";

export function generate(configPath: string, { check = false } = {}): string[] {
  const { config, configDir } = loadConfig(configPath);
  const targets = config.targets.map(({ framework, outDir }, index) => {
    const emit = emitters[framework];
    if (!emit) throw new Error(`Unsupported framework "${framework}"`);
    return { emit, directory: resolveOutputDirectory(configDir, outDir, `${configPath} $/targets/${index}/outDir`) };
  });
  const resolved = config.icons.map((item) => ({
    name: componentName(item),
    icon: resolveIcon(typeof item === "string" ? item : item.icon, { cwd: configDir }),
  }));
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
