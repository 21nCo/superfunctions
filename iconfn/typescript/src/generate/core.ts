import { basename } from "node:path";
import { componentName, iconBindings, iconReference, iconReferences, isIconStyleFamily, readConfigSnapshot, resolveOutputDirectory } from "../config.js";
import { createProjectIconResolver, loadCustomSets } from "../custom.js";
import { buildManifest, checkLicenses, renderNotices } from "../license.js";
import { checkSetPins, lockName, readLock, renderLock } from "../lock.js";
import { emitters, type PreparedArtwork, type PreparedIcon } from "../targets/index.js";
import type { ResolvedIcon } from "../resolve.js";
import { prepareIconBody } from "./body.js";
import { generatedBy } from "./headers.js";
import { applyOutputs } from "./output.js";

interface GenerateOptions {
  check?: boolean;
  updateLock?: boolean;
  report?: (message: string) => void;
}

export async function generate(
  configPath: string, { check = false, updateLock = false, report = () => {} }: GenerateOptions = {},
): Promise<string[]> {
  if (check && updateLock) throw new Error("--check and --update-lock cannot be used together.");
  const { config, icons: configured, configDir, file } = readConfigSnapshot(configPath);
  const configName = basename(file);
  const previous = readLock(configDir, configName);
  const targets = config.targets.map(({ framework, outDir, extensionlessImports }, index) => {
    const emit = emitters[framework];
    if (!emit) throw new Error(`Unsupported framework "${framework}"`);
    return { framework, emit, extensionlessImports, directory: resolveOutputDirectory(configDir, outDir, `${configPath} $/targets/${index}/outDir`) };
  });
  const outputDirectories = new Set(targets.map(({ directory }) => directory));
  const custom = config.custom && await loadCustomSets(configDir, config.custom, report, outputDirectories);
  const resolver = createProjectIconResolver(configDir, custom, (prefix) => previous?.current?.sets[prefix]?.package);
  if (previous?.current && !updateLock) checkSetPins(previous.current, configured.flatMap(({ entry }) => iconReferences(entry)), resolver.pin);
  const resolved = configured.map(({ entry: item, location, logical }) => {
    const name = componentName(item);
    const resolve = (ref: string, field: string) => {
      try {
        return resolver.resolve(ref)!;
      } catch (error) {
        if (!field && !logical) throw error;
        throw new Error(`${location}${field}: ${(error as Error).message}`, { cause: error });
      }
    };
    if (!isIconStyleFamily(item)) {
      return { name, icon: resolve(iconReference(item), "") };
    }
    const variants = Object.fromEntries(Object.keys(item.variants).sort().map((variant) =>
      [variant, resolve(item.variants[variant], `/variants/${variant}`)] as const));
    return { name, icon: variants[item.default], family: { default: item.default, variants } };
  });
  const icons = resolved.flatMap(({ icon, family }) => family ? Object.values(family.variants) : [icon]);
  const violations = checkLicenses(icons, config);
  if (violations.length) throw new Error(violations.map(({ message }) => message).join("\n"));

  const manifest = buildManifest(icons, config);
  const byRef = new Map(manifest.map((entry) => [entry.icon, entry]));
  const notices = [
    { path: "iconfn-licenses.json", contents: `${JSON.stringify({ generatedBy, icons: manifest }, null, 2)}\n` },
    { path: "ICON-NOTICES.txt", contents: `# ${generatedBy}\n${renderNotices(manifest)}` },
  ];
  const prepared = new Map<"sprite" | "svg" | "component", PreparedIcon[]>();
  const outputs = targets.map(({ framework, emit, directory, extensionlessImports }) => {
    const mode = framework === "sprite" || framework === "svg" ? framework : "component";
    let preparedIcons = prepared.get(mode);
    if (!preparedIcons) {
      function prepare(icon: ResolvedIcon, namespace: string, standalone = false): PreparedArtwork {
        const ref = `${icon.prefix}:${icon.name}`;
        const options = {
          namespaceMissingReferences: mode === "sprite",
          strokeTokens: mode !== "svg",
          secondaryColor: icon.set.source !== "local",
        };
        const stableComponentStrokes = standalone && mode === "component";
        const { body, instanceParts, tokenStroke, scopedStroke, visibleScopedStroke, rootWidth, timedIds } = prepareIconBody(icon.body, ref, namespace, {
          ...options, scopeRevealedStrokes: false, stableComponentStrokes,
        });
        const legacyRevealed = stableComponentStrokes && !tokenStroke
          ? prepareIconBody(icon.body, ref, namespace, { ...options, revealDefinitionWidths: true }) : undefined;
        return {
          icon: { ...icon, body }, instanceParts, tokenStroke, license: byRef.get(ref)!,
          ...(legacyRevealed?.scopedStroke ? { revealedParts: legacyRevealed.instanceParts } : {}),
          ...(scopedStroke ? { scopedStroke } : {}),
          ...(visibleScopedStroke ? { visibleScopedStroke } : {}),
          ...(rootWidth ? { rootWidth } : {}),
          ...(timedIds ? { timedIds } : {}),
        };
      }
      preparedIcons = resolved.map(({ name, icon, family }) => {
        if (!family || mode === "svg") return { name, ...prepare(icon, name, true) };
        const variants = Object.fromEntries(Object.entries(family.variants).map(([variant, artwork]) => [
          variant, prepare(artwork, variant === family.default ? name : `${name}--${variant}-`),
        ] as const));
        return { name, ...variants[family.default], family: { default: family.default, variants } };
      }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
      prepared.set(mode, preparedIcons);
    }
    return { directory, icons: emit(preparedIcons, { spriteUrl: config.spriteUrl, extensionlessImports }), notices };
  });
  const update = renderLock(icons, configName, previous?.lock, iconBindings(configured));
  return applyOutputs(outputs, check, {
    directory: configDir,
    path: lockName,
    previous: previous?.contents,
    ...update,
  });
}
