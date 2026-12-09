import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, sep } from "node:path";
import { globSync } from "tinyglobby";
import { parseJavaScript, scanIconSource, type SourceUse } from "./check-source.js";
import { componentName, iconReference, iconReferences, isIconStyleFamily, loadConfig, resolveOutputDirectory, type IconFnConfig } from "./config.js";
import { isGenerated } from "./generate/headers.js";
import { isWithinDirectory } from "./paths.js";
import { symbolName } from "./targets/sprite.js";

const defaultIncludes = ["src/**/*.{ts,tsx,js,jsx,svelte}"];
const supported = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".svelte"]);
const typescript = new Set([".ts", ".tsx", ".mts", ".cts"]);

const targetSupportExports = {
  react: ["IconName"],
  svelte: ["IconName"],
  svg: ["IconName"],
  sprite: ["IconName", "iconSizes", "spriteUrl"],
} satisfies Record<IconFnConfig["targets"][number]["framework"], string[]>;

interface TargetExports {
  components: boolean;
  support: Set<string>;
  typeSupport: Set<string>;
}

function configuredImports({ icons, targets }: IconFnConfig): Map<string, TargetExports> {
  const imports = new Map<string, TargetExports>();
  const hasFamilies = icons.some(isIconStyleFamily);
  for (const { framework, importPath } of targets) {
    if (importPath === undefined) continue;
    const exports = imports.get(importPath) ?? { components: false, support: new Set<string>(), typeSupport: new Set<string>() };
    exports.components ||= framework !== "sprite";
    for (const name of targetSupportExports[framework]) exports.support.add(name);
    if (framework === "sprite" && hasFamilies) {
      exports.support.add("resolveSymbol");
      exports.typeSupport.add("IconVariant");
    }
    imports.set(importPath, exports);
  }
  return imports;
}

function spriteImports(configDir: string, configPath: string, targets: IconFnConfig["targets"]) {
  return targets.flatMap(({ framework, outDir, importPath }, index) => {
    if (framework !== "sprite") return [];
    const directory = resolveOutputDirectory(configDir, outDir, `${configPath} $/targets/${index}/outDir`);
    if (importPath === undefined) return [{ directory, aliases: [] }];
    const alias = importPath.replace(/\/$/, "");
    if (alias === "." || alias === ".." || alias.startsWith("./") || alias.startsWith("../")) {
      return [{ directory, aliases: [] }];
    }
    const aliases = [alias.replace(/\/index\.[cm]?[jt]s$/, "")];
    if (alias.endsWith("/index")) aliases.push(alias.slice(0, -"/index".length));
    return [{ directory, aliases }];
  });
}

interface Location {
  file: string;
  line: number;
  kind: SourceUse["kind"];
}
export interface CheckResult {
  missing: Array<Location & { name: string }>;
  unused: string[];
  unknown: Location[];
}

function projectFiles(configDir: string, config: IconFnConfig, configPath: string): string[] {
  const include = config.check?.include ?? defaultIncludes;
  for (const entry of include) {
    const pattern = entry.replace(/^!/, "");
    if (!pattern || /^(?:[A-Za-z]:|\/)|[\\\u0000]|(?:^|[\/{,])\.\.(?:$|[\/,}])/.test(pattern)) {
      throw new Error(`${configPath} $/check/include: use project-relative globs with forward slashes.`);
    }
  }
  return globSync(include, {
    cwd: configDir, followSymbolicLinks: false, ignore: ["**/node_modules/**", "**/.git/**"],
  }).sort();
}

function lineNumbers(source: string): Uint32Array {
  const lines = new Uint32Array(source.length + 1);
  let line = 1;
  for (let index = 0; index < source.length; index++) {
    lines[index] = line;
    if (source[index] === "\n" || (source[index] === "\r" && source[index + 1] !== "\n") ||
      source[index] === "\u2028" || source[index] === "\u2029") line++;
  }
  lines[source.length] = line;
  return lines;
}

export function checkIcons(configPath: string): CheckResult {
  const { config, configDir } = loadConfig(configPath);
  const components = new Map<string, string>();
  const iconsByRef = new Map<string, Set<string>>();
  for (const icon of config.icons) {
    const name = componentName(icon);
    const usage = isIconStyleFamily(icon) ? name : iconReference(icon);
    components.set(name, usage);
    for (const ref of iconReferences(icon)) {
      const candidates = iconsByRef.get(ref) ?? new Set<string>();
      candidates.add(usage);
      iconsByRef.set(ref, candidates);
    }
  }
  const symbols = new Map([...components].map(([name, usage]) => [symbolName(name), usage]));
  const imports = configuredImports(config);
  const sprites = spriteImports(configDir, configPath, config.targets);
  const settings = { imports: new Set(imports.keys()), sprite: sprites.length > 0,
    stringProps: new Set(config.check?.stringProps) };
  const result: CheckResult = { missing: [], unused: [], unknown: [] };
  const used = new Set<string>();
  const require = createRequire(join(configDir, "iconfn.config.json"));
  let svelte: typeof import("svelte/compiler") | undefined;
  for (const file of projectFiles(configDir, config, configPath)) {
    const extension = extname(file).toLowerCase();
    if (!supported.has(extension)) continue;
    const path = realpathSync.native(join(configDir, file));
    if (!isWithinDirectory(configDir, path)) throw new Error(`Source file "${file}" must stay inside the config directory.`);
    const source = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    if (isGenerated(source)) continue;
    let tree: unknown;
    let typeImport = (_offset: number) => typescript.has(extension);
    try {
      if (extension === ".svelte") {
        svelte ??= require("svelte/compiler") as typeof import("svelte/compiler");
        const root = svelte.parse(source, { modern: true });
        const scripts = [root.instance, root.module].filter((script) => script?.attributes.some(
          (attr) => attr.name === "lang" && Array.isArray(attr.value) && attr.value.length === 1 &&
            attr.value[0].type === "Text" && attr.value[0].data === "ts",
        ));
        typeImport = (offset) => scripts.some((script) => script && offset >= script.start && offset < script.end);
        tree = root;
      } else {
        tree = parseJavaScript(source, file);
      }
    } catch (error) {
      throw new Error(`Cannot scan "${file}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const lines = lineNumbers(source);
    const uses: Array<SourceUse[] | undefined> = [];
    const spritePaths = new Set<string>();
    for (const { directory, aliases } of sprites) {
      const target = relative(dirname(path), directory).split(sep).join("/");
      spritePaths.add(target ? (target.startsWith("../") || target === ".." ? target : `./${target}`) : ".");
      for (const alias of aliases) spritePaths.add(alias);
    }
    scanIconSource(tree, { ...settings, spritePaths }, (use) => (uses[use.offset] ??= []).push(use));
    // Svelte stores markup and script syntax separately. Emit diagnostics in
    // source order without sorting all the usages.
    for (const atOffset of uses) {
      if (!atOffset) continue;
      for (const { kind, offset, name, module, canImportType } of atOffset) {
        const location = { file, line: lines[offset] ?? 1, kind };
        if (name === undefined) {
          result.unknown.push(location);
          continue;
        }
        const exports = module === undefined ? undefined : imports.get(module);
        const refs = kind === "import" ? (exports?.components ? components.get(name) : undefined)
          : kind === "sprite" ? symbols.get(name) : iconsByRef.get(name);
        if (typeof refs === "string") used.add(refs);
        else if (refs) for (const ref of refs) used.add(ref);
        else if (!exports?.support.has(name) && !(canImportType && exports?.typeSupport.has(name) && typeImport(offset))) {
          result.missing.push({ ...location, name });
        }
      }
    }
  }
  // A dynamic name might reference any configured icon, so avoid reporting
  // an unused icon when a supported usage could not be resolved statically.
  if (!result.unknown.length) result.unused = [...new Set(components.values())].filter((icon) => !used.has(icon)).sort();
  return result;
}
