import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import type { IconifyIcon, IconifyJSON } from "@iconify/types";
import { internalGetIconData } from "@iconify/utils/lib/icon-set/get-icon";
import { quicklyValidateIconSet } from "@iconify/utils/lib/icon-set/validate-basic";
import { iconToSVG } from "@iconify/utils/lib/svg/build";
import { isWithinDirectory } from "./paths.js";

export interface ResolveIconOptions {
  /** Directory containing the project's IconFn configuration (use configDir from loadConfig). */
  cwd: string;
}

export interface ResolvedIcon {
  prefix: string;
  name: string;
  body: string;
  width: number;
  height: number;
  set: {
    name: string;
    package: string;
    version: string;
    source?: "local";
    license: { title: string; spdx?: string; url?: string } | undefined;
    author: { name: string; url?: string } | undefined;
  };
}

interface PackageFiles {
  package: string;
  manifest: string;
  icons: string;
  info: string;
}

interface CachedSet {
  data: IconifyJSON;
  metadata: ResolvedIcon["set"];
  searchLabels: string[];
}

export const iconNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const referencePattern = /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const sets = new Map<string, CachedSet>();

function resolveOptional(require: NodeRequire, specifier: string, subpath?: string): string | undefined {
  try {
    return require.resolve(specifier);
  } catch (error) {
    const { code, message, path } = error as NodeJS.ErrnoException;
    if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return undefined;
    if (code === "MODULE_NOT_FOUND") {
      if (message.startsWith(`Cannot find module '${specifier}'`)) return undefined;
      // Wildcard exports report the expanded filesystem path when the
      // requested file is absent. A redirect to another missing file is broken.
      // Node versions report either the package root or its package.json.
      if (path && subpath) {
        const packageRoot = basename(path) === "package.json" ? dirname(path) : path;
        if (message.startsWith(`Cannot find module '${join(packageRoot, subpath)}'`)) return undefined;
      }
    }
    throw error;
  }
}

function locateData(
  require: NodeRequire, name: string, iconsPath: string, infoPath: string, {
    reportIncomplete, discover, pinnedPackage,
  }: {
    reportIncomplete?: (path: string, cause?: unknown) => void;
    discover: boolean;
    pinnedPackage?: string;
  },
): PackageFiles | undefined {
  const manifest = resolveOptional(require, `${name}/package.json`, "package.json");
  // require.resolve can remember a path across commands in the same process.
  if (!manifest || !existsSync(manifest)) {
    if (reportIncomplete && !discover) {
      // An aggregate index alone is not evidence that this set is installed.
      const aggregate = name === "@iconify/json";
      const candidates = aggregate ? [iconsPath] : [iconsPath, infoPath];
      for (const path of candidates) {
        try {
          const present = resolveOptional(require, `${name}/${path}`, path);
          if (!present || !existsSync(present)) continue;
          const root = aggregate ? dirname(dirname(present)) : dirname(present);
          reportIncomplete(join(root, "package.json"));
          break;
        } catch (error) {
          // This probe supplies diagnostics only after ordinary fallback fails.
          reportIncomplete((error as NodeJS.ErrnoException).path ?? `${name}/${path}`, error);
        }
      }
    }
    return undefined;
  }

  // A package without exports can fall through to an ancestor installation
  // for a missing subpath. All three files must come from the selected copy.
  const root = dirname(manifest);
  const reportMissingData = (path: string) => {
    if (!reportIncomplete) return;
    if (discover && name !== "@iconify/json") {
      const metadata = readJson<{ name?: unknown; version?: unknown } | null>(manifest);
      if (metadata?.name !== name || typeof metadata.version !== "string" || !metadata.version) return;
    }
    reportIncomplete(join(root, path));
  };
  const icons = resolveOptional(require, `${name}/${iconsPath}`, iconsPath);
  if (!icons || !isWithinDirectory(root, icons) || !existsSync(icons)) {
    if (!reportIncomplete) return undefined;
    if (name === "@iconify/json") {
      // An aggregate installation can legitimately omit an entire set.
      const index = resolveOptional(require, `${name}/${infoPath}`, infoPath);
      if (!index || !isWithinDirectory(root, index) || !existsSync(index)) {
        if (pinnedPackage === name) {
          reportIncomplete(join(root, infoPath));
          reportIncomplete(join(root, iconsPath));
        }
        return undefined;
      }
      const entries = readJson<unknown>(index);
      if (!isRecord(entries)) throw new Error(`Invalid Iconify collections at ${index}`);
      if (!Object.hasOwn(entries, basename(iconsPath, ".json"))) return undefined;
    }
    reportMissingData(iconsPath);
    return undefined;
  }
  const info = resolveOptional(require, `${name}/${infoPath}`, infoPath);
  if (!info || !isWithinDirectory(root, info) || !existsSync(info)) {
    reportMissingData(infoPath);
    return undefined;
  }
  return { package: name, manifest, icons, info };
}

export function findInstalledSet(
  require: NodeRequire, prefix: string, {
    includeAggregate = true, mode = "optional", pinnedPackage,
  }: {
    includeAggregate?: boolean;
    mode?: "optional" | "strict" | "discover";
    pinnedPackage?: string;
  } = {},
): PackageFiles | undefined {
  const missing: Array<{ path: string; cause?: unknown }> = [];
  const options = {
    reportIncomplete: mode === "optional" ? undefined : (path: string, cause?: unknown) => { missing.push({ path, cause }); },
    discover: mode === "discover",
    pinnedPackage,
  };
  const files = locateData(require, `@iconify-json/${prefix}`, "icons.json", "info.json", options)
    ?? (includeAggregate ? locateData(require, "@iconify/json", `json/${prefix}.json`, "collections.json", options) : undefined);
  if (!files && missing.length) {
    const paths = missing.map(({ path, cause }) =>
      cause instanceof Error ? `${path} (${cause.message})` : path).join(", ");
    throw new Error(`Incomplete Iconify installation for "${prefix}". Missing or unexported JSON: ${paths}.`, {
      cause: missing.find(({ cause }) => cause !== undefined)?.cause,
    });
  }
  return files;
}

function directoryEntries(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

function discoverSets(require: NodeRequire, report: (message: string) => void) {
  const prefixes = new Set<string>();
  let skipAggregate = false;
  for (const directory of require.resolve.paths("@iconify-json") ?? []) {
    const scope = join(directory, "@iconify-json");
    try {
      for (const name of directoryEntries(scope)) if (iconNamePattern.test(name)) prefixes.add(name);
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      report(`Skipping Iconify directory ${JSON.stringify(scope)}: ${message}.`);
    }
  }
  try {
    const aggregate = resolveOptional(require, "@iconify/json/package.json");
    if (aggregate) {
      const root = dirname(aggregate);
      const collections = resolveOptional(require, "@iconify/json/collections.json", "collections.json");
      if (collections && isWithinDirectory(root, collections)) {
        const data = readJson<unknown>(collections);
        if (!isRecord(data)) throw new Error(`Invalid Iconify collections at ${collections}`);
        for (const prefix of Object.keys(data)) if (iconNamePattern.test(prefix)) prefixes.add(prefix);
      }
      for (const filename of directoryEntries(join(root, "json"))) {
        if (!filename.endsWith(".json")) continue;
        const prefix = filename.slice(0, -5);
        if (iconNamePattern.test(prefix)) prefixes.add(prefix);
      }
    }
  } catch (error) {
    skipAggregate = true;
    report(`Skipping @iconify/json: ${error instanceof Error ? error.message : String(error)}.`);
  }
  return { prefixes: [...prefixes].sort(), skipAggregate };
}

interface CatalogOptions {
  prefix?: string;
  keywords?: boolean;
  report: (message: string) => void;
}

export function* installedIconSets(cwd: string, { prefix, keywords = false, report }: CatalogOptions) {
  const require = createRequire(join(realpathSync.native(cwd), "iconfn.config.json"));
  if (prefix !== undefined && !iconNamePattern.test(prefix)) throw new Error(`Invalid icon set "${prefix}".`);
  const { prefixes, skipAggregate } = prefix === undefined
    ? discoverSets(require, report) : { prefixes: [prefix], skipAggregate: false };
  for (const name of prefixes) {
    try {
      const files = findInstalledSet(require, name, {
        includeAggregate: !skipAggregate, mode: prefix === undefined ? "discover" : "optional",
      });
      if (!files) {
        if (prefix !== undefined) throw new Error(`Icon set "${prefix}" was not found among the installed sets.`);
        continue;
      }
      const set = loadSet(files, name);
      const root = dirname(files.manifest);
      const metadataPath = keywords && files.package !== "@iconify/json"
        ? resolveOptional(require, `${files.package}/metadata.json`, "metadata.json") : undefined;
      const metadata = metadataPath && isWithinDirectory(root, metadataPath) ? readJson<unknown>(metadataPath) : undefined;
      yield { prefix: name, ...set, keywords: isRecord(metadata) ? metadata : undefined };
    } catch (error) {
      if (prefix !== undefined) throw error;
      report(`Skipping Iconify set "${name}": ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
}

function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(`Cannot read Iconify JSON at ${path}`, { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readInfo(files: PackageFiles, prefix: string) {
  const value = readJson<unknown>(files.info);
  const invalid = () => new Error(`Invalid Iconify set metadata for "${prefix}" at ${files.info}`);
  if (!isRecord(value)) throw invalid();
  const info = files.package === "@iconify/json"
    ? (Object.hasOwn(value, prefix) ? value[prefix] : {})
    : value;
  if (!isRecord(info)) throw invalid();

  const { name = prefix, author, license, category, tags } = info;
  if (typeof name !== "string") throw invalid();
  const result: Omit<ResolvedIcon["set"], "version" | "package"> = { name, author: undefined, license: undefined };
  if (author !== undefined) {
    if (!isRecord(author) || typeof author.name !== "string" || (author.url !== undefined && typeof author.url !== "string")) throw invalid();
    result.author = { name: author.name, url: author.url };
  }
  if (license !== undefined) {
    if (!isRecord(license) || typeof license.title !== "string" ||
      (license.spdx !== undefined && typeof license.spdx !== "string") ||
      (license.url !== undefined && typeof license.url !== "string")) throw invalid();
    result.license = { title: license.title, spdx: license.spdx, url: license.url };
  }
  const searchLabels = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [];
  if (typeof category === "string") searchLabels.push(category);
  return { info: result, searchLabels };
}

function loadSet(files: PackageFiles, prefix: string, cache?: Map<string, CachedSet>): CachedSet {
  const cacheKey = JSON.stringify([files.manifest, files.icons, prefix]);
  const cached = cache?.get(cacheKey);
  if (cached) return cached;

  const raw = readJson<unknown>(files.icons);
  if (!isRecord(raw) || raw.prefix !== prefix || !isRecord(raw.icons) ||
    (raw.aliases !== undefined && !isRecord(raw.aliases))) {
    throw new Error(`Invalid Iconify data for "${prefix}" at ${files.icons}`);
  }
  // The Iconify lookup indexes the maps directly. Keep lookups limited to
  // keys that were actually present in the source JSON.
  const normalized = {
    ...raw,
    icons: Object.assign(Object.create(null), raw.icons),
    aliases: Object.assign(Object.create(null), raw.aliases),
  };
  let data: IconifyJSON | null = null;
  try {
    data = quicklyValidateIconSet(normalized);
  } catch {
    // Iconify's basic validator can throw for invalid nested icon data.
  }
  const invalid = () => new Error(`Invalid Iconify data for "${prefix}" at ${files.icons}`);
  if (!data) throw invalid();
  for (const entry of [data as IconifyJSON & { rotate?: unknown }, ...Object.values(data.icons), ...Object.values(data.aliases ?? {})]) {
    const { rotate } = entry;
    if (rotate === undefined) continue;
    if (typeof rotate !== "number" || !Number.isSafeInteger(rotate)) throw invalid();
    // Reduce before Iconify adds rotations so the sum stays exact.
    entry.rotate = rotate % 4;
  }

  const { info, searchLabels } = readInfo(files, prefix);
  const manifest = readJson<{ name?: unknown; version?: unknown } | null>(files.manifest);
  const version = manifest?.version;
  if (typeof version !== "string" || !version) {
    throw new Error(`Missing Iconify package version at ${files.manifest}`);
  }

  const packageName = typeof manifest?.name === "string" && manifest.name ? manifest.name : files.package;
  const result = { data, metadata: { ...info, package: packageName, version }, searchLabels };
  cache?.set(cacheKey, result);
  return result;
}

function distance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 0; row < left.length; row++) {
    const current = [row + 1];
    for (let column = 0; column < right.length; column++) {
      current.push(Math.min(
        previous[column + 1] + 1,
        current[column] + 1,
        previous[column] + Number(left[row] !== right[column]),
      ));
    }
    previous = current;
  }
  return previous[right.length];
}

export function aliasParents(data: IconifyJSON, name: string): string[] | undefined {
  const parents: string[] = [];
  const visited = new Set<string>();
  let current = name;
  while (!data.icons[current]) {
    const parent = data.aliases?.[current]?.parent;
    if (!parent || visited.has(current)) return undefined;
    visited.add(current);
    parents.push(parent);
    current = parent;
  }
  return parents;
}

export function closestIconNames(name: string, names: Iterable<string>, usable = (_name: string) => true): string[] {
  const ranked = Array.from(names, (candidate) => ({ candidate, distance: distance(name, candidate) }))
    .sort((left, right) => left.distance - right.distance || (left.candidate < right.candidate ? -1 : 1));
  const closest: string[] = [];
  for (const { candidate } of ranked) {
    if (usable(candidate)) closest.push(candidate);
    if (closest.length === 5) break;
  }
  return closest;
}

function readInstalledSet(require: NodeRequire, prefix: string, cache?: Map<string, CachedSet>, pinnedPackage?: string) {
  const files = findInstalledSet(require, prefix, { mode: cache === undefined ? "strict" : "optional", pinnedPackage });
  return files && { files, set: loadSet(files, prefix, cache) };
}

function resolveFrom(
  ref: string, readSet: (prefix: string) => ReturnType<typeof readInstalledSet>, allowMissing: boolean,
): ResolvedIcon | undefined {
  const match = referencePattern.exec(ref);
  if (!match) throw new Error(`Invalid icon reference "${ref}". Use lower-case prefix:name.`);
  const [, prefix, name] = match;
  const installed = readSet(prefix);
  if (!installed) {
    if (allowMissing) return;
    throw new Error(`Icon set "${prefix}" was not found. Install @iconify-json/${prefix} or @iconify/json and check that it exposes its JSON data.`);
  }
  const { files, set } = installed;
  const parents = aliasParents(set.data, name);
  if (!parents) {
    if (set.data.aliases?.[name]) throw new Error(`Invalid alias "${ref}" at ${files.icons}: no base icon`);
    if (allowMissing) return;
    const names = new Set([...Object.keys(set.data.icons), ...Object.keys(set.data.aliases ?? {})]);
    const suggestions = closestIconNames(name, names, (candidate) => aliasParents(set.data, candidate) !== undefined);
    const hint = suggestions.length ? ` Closest names: ${suggestions.join(", ")}.` : "";
    throw new Error(`Unknown icon "${ref}".${hint}`);
  }
  // Iconify merges the icon with its chain. Supplying the resolved parents
  // avoids the recursive traversal in getIconData for long alias chains.
  return toResolvedIcon(prefix, name, internalGetIconData(set.data, name, parents), set.metadata);
}

export function createIconResolver(cwd: string, pinnedPackage?: (prefix: string) => string | undefined) {
  const require = createRequire(resolve(realpathSync.native(cwd), "iconfn.config.json"));
  const byPrefix = new Map<string, ReturnType<typeof readInstalledSet>>();
  const readSet = (prefix: string) => {
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, readInstalledSet(require, prefix, undefined, pinnedPackage?.(prefix)));
    return byPrefix.get(prefix);
  };
  return {
    metadata: (prefix: string) => readSet(prefix)?.set.metadata,
    resolve: (ref: string, allowMissing = false) => resolveFrom(ref, readSet, allowMissing),
  };
}

/** Resolve one icon from local npm packages, including aliases and transforms. */
export function resolveIcon(ref: string, { cwd }: ResolveIconOptions): ResolvedIcon {
  return resolveFrom(ref, (prefix) => {
    const require = createRequire(resolve(realpathSync.native(cwd), "iconfn.config.json"));
    return readInstalledSet(require, prefix, sets);
  }, false)!;
}

export function toResolvedIcon(prefix: string, name: string, icon: IconifyIcon, set: ResolvedIcon["set"]): ResolvedIcon {
  // Let Iconify compute the transform and viewBox without rewriting the SVG
  // fragment. Its defs helper can drop content between separate defs blocks.
  const marker = "iconfn-body";
  const svg = iconToSVG({ ...icon, body: marker });
  const [left, top, width, height] = svg.viewBox;
  if (!svg.viewBox.every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error(`Invalid SVG dimensions for icon "${prefix}:${name}"`);
  }
  const content = svg.body.replace(marker, () => icon.body);
  const body = left || top ? `<g transform="translate(${-left} ${-top})">${content}</g>` : content;
  const { license, author, ...metadata } = set;
  return {
    prefix, name, body, width, height,
    set: { ...metadata, license: license && { ...license }, author: author && { ...author } },
  };
}
