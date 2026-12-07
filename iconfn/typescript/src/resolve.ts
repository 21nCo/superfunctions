import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { IconifyJSON } from "@iconify/types";
import { getIconData } from "@iconify/utils/lib/icon-set/get-icon";
import { getIconsTree } from "@iconify/utils/lib/icon-set/tree";
import { quicklyValidateIconSet } from "@iconify/utils/lib/icon-set/validate-basic";
import { iconToSVG } from "@iconify/utils/lib/svg/build";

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
    version: string;
    license: { title: string; spdx?: string; url?: string } | undefined;
    author: { name: string; url?: string } | undefined;
  };
}

interface PackageFiles {
  manifest: string;
  icons: string;
  info: string;
  aggregate: boolean;
}

interface CachedSet {
  data: IconifyJSON;
  metadata: ResolvedIcon["set"];
  names: string[];
}

const referencePattern = /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const sets = new Map<string, CachedSet>();

function resolveOptional(require: NodeRequire, specifier: string): string | undefined {
  try {
    return require.resolve(specifier);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
      (code === "MODULE_NOT_FOUND" && message.startsWith(`Cannot find module '${specifier}'`))) return undefined;
    throw error;
  }
}

function locatePackage(require: NodeRequire, prefix: string): PackageFiles {
  const name = `@iconify-json/${prefix}`;
  const manifest = resolveOptional(require, `${name}/package.json`);
  if (manifest) {
    const icons = resolveOptional(require, `${name}/icons.json`);
    const info = resolveOptional(require, `${name}/info.json`);
    if (icons && info) return { manifest, icons, info, aggregate: false };
  }

  const aggregate = resolveOptional(require, "@iconify/json/package.json");
  const icons = aggregate && resolveOptional(require, `@iconify/json/json/${prefix}.json`);
  const info = icons && resolveOptional(require, "@iconify/json/collections.json");
  if (!aggregate || !icons || !info) {
    throw new Error(`Icon set "${prefix}" was not found. Install ${name} or @iconify/json and check that it exposes its JSON data.`);
  }
  return { manifest: aggregate, icons, info, aggregate: true };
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

function readInfo(files: PackageFiles, prefix: string): Omit<ResolvedIcon["set"], "version"> {
  const value = readJson<unknown>(files.info);
  const invalid = () => new Error(`Invalid Iconify set metadata for "${prefix}" at ${files.info}`);
  if (!isRecord(value)) throw invalid();
  const info = files.aggregate ? (Object.hasOwn(value, prefix) ? value[prefix] : {}) : value;
  if (!isRecord(info)) throw invalid();

  const { name = prefix, author, license } = info;
  if (typeof name !== "string") throw invalid();
  const result: Omit<ResolvedIcon["set"], "version"> = { name, author: undefined, license: undefined };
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
  return result;
}

function loadSet(files: PackageFiles, prefix: string): CachedSet {
  const cacheKey = JSON.stringify([files.manifest, files.icons, prefix]);
  const cached = sets.get(cacheKey);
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
  if (!data || [...Object.values(data.icons), ...Object.values(data.aliases ?? {})]
    .some(({ rotate }) => rotate !== undefined && !Number.isSafeInteger(rotate))) {
    throw new Error(`Invalid Iconify data for "${prefix}" at ${files.icons}`);
  }

  const info = readInfo(files, prefix);
  const version = readJson<{ version?: string }>(files.manifest)?.version;
  if (typeof version !== "string" || !version) {
    throw new Error(`Missing Iconify package version at ${files.manifest}`);
  }

  const tree = getIconsTree(data);
  const result = {
    data,
    metadata: { ...info, version },
    names: Object.keys(tree).filter((name) => tree[name] !== null),
  };
  sets.set(cacheKey, result);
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

function unknownIcon(ref: string, name: string, names: string[]): Error {
  const suggestions = names
    .map((candidate) => ({ candidate, distance: distance(name, candidate) }))
    .sort((left, right) => left.distance - right.distance || (left.candidate < right.candidate ? -1 : 1))
    .slice(0, 5)
    .map(({ candidate }) => candidate);
  const hint = suggestions.length ? ` Closest names: ${suggestions.join(", ")}.` : "";
  return new Error(`Unknown icon "${ref}".${hint}`);
}

/** Resolve one icon from local npm packages, including aliases and transforms. */
export function resolveIcon(ref: string, { cwd }: ResolveIconOptions): ResolvedIcon {
  const match = referencePattern.exec(ref);
  if (!match) throw new Error(`Invalid icon reference "${ref}". Use lower-case prefix:name.`);
  const [, prefix, name] = match;
  const require = createRequire(resolve(realpathSync.native(cwd), "iconfn.config.json"));
  const files = locatePackage(require, prefix);
  const set = loadSet(files, prefix);
  const icon = getIconData(set.data, name);
  if (!icon) {
    if (set.data.aliases?.[name]) throw new Error(`Invalid alias "${ref}" at ${files.icons}: no base icon`);
    throw unknownIcon(ref, name, set.names);
  }
  // Let Iconify compute the transform and viewBox without rewriting the SVG
  // fragment. Its defs helper can drop content between separate defs blocks.
  const marker = "iconfn-body";
  const svg = iconToSVG({ ...icon, body: marker });
  const [left, top, width, height] = svg.viewBox;
  if (!svg.viewBox.every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error(`Invalid SVG dimensions for icon "${ref}"`);
  }
  const content = svg.body.replace(marker, () => icon.body);
  const body = left || top ? `<g transform="translate(${-left} ${-top})">${content}</g>` : content;
  const { license, author, ...metadata } = set.metadata;
  return {
    prefix, name, body, width, height,
    set: { ...metadata, license: license && { ...license }, author: author && { ...author } },
  };
}
