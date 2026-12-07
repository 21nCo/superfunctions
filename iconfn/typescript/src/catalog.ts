import { lstatSync } from "node:fs";
import { internalGetIconData } from "@iconify/utils/lib/icon-set/get-icon";
import { componentName, iconReference, loadConfig } from "./config.js";
import { prepareIconBody } from "./generate/body.js";
import { classifyLicense, type LicenseClass } from "./license.js";
import { aliasParents, iconNamePattern, installedIconSets, toResolvedIcon } from "./resolve.js";

const defaultConfig = "iconfn.config.json";

function optionalConfig(path: string | undefined) {
  if (path === undefined) {
    try {
      lstatSync(defaultConfig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  return loadConfig(path ?? defaultConfig);
}

interface SearchResult {
  icon: string;
  set: string;
  licenseCategory: LicenseClass;
}

function matchKeywords(metadata: unknown, query: string, names: Set<string>): void {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return;
  for (const [label, icons] of Object.entries(metadata)) {
    if (!label.toLowerCase().includes(query) || !Array.isArray(icons)) continue;
    for (const icon of icons) if (typeof icon === "string") names.add(icon);
  }
}

interface SearchOptions {
  prefix?: string;
  limit: number;
  config?: string;
  report: (message: string) => void;
}

export function searchIcons(query: string, { prefix: selectedPrefix, limit, config, report }: SearchOptions): SearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) throw new Error("Provide one search query.");
  const cwd = optionalConfig(config)?.configDir ?? process.cwd();
  const matches: Array<{ rank: number; result: SearchResult }> = [];
  for (const { prefix, data, metadata, searchLabels, keywords } of installedIconSets(cwd, { prefix: selectedPrefix, keywords: true, report })) {
    const categoryMatches = new Set<string>();
    matchKeywords(data.categories, normalized, categoryMatches);
    matchKeywords(keywords?.categories, normalized, categoryMatches);
    matchKeywords(keywords?.tags, normalized, categoryMatches);
    const matchesSetLabel = searchLabels.some((label) => label.toLowerCase().includes(normalized));
    const iconNames = new Set([...Object.keys(data.icons), ...Object.keys(data.aliases ?? {})]);
    const licenseCategory = classifyLicense(metadata.license?.spdx);
    for (const name of iconNames) {
      if (!iconNamePattern.test(name)) continue;
      const path = aliasParents(data, name);
      if (!path) continue;
      let rank: number;
      if (name === normalized) rank = 0;
      else if (name.startsWith(normalized)) rank = 1;
      else if (name.includes(normalized)) rank = 2;
      else if (matchesSetLabel || categoryMatches.has(name) || path.some((parent) => categoryMatches.has(parent))) rank = 3;
      else continue;
      try {
        const icon = toResolvedIcon(prefix, name, internalGetIconData(data, name, path), metadata);
        prepareIconBody(icon.body, `${prefix}:${name}`, "Icon");
      } catch {
        // A matching icon may have invalid dimensions or an unsupported body.
        continue;
      }
      matches.push({ rank, result: { icon: `${prefix}:${name}`, set: metadata.name, licenseCategory } });
    }
  }
  return matches.sort((left, right) => {
    const rank = left.rank - right.rank;
    if (rank) return rank;
    const leftName = iconName(left.result.icon);
    const rightName = iconName(right.result.icon);
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    return left.result.icon < right.result.icon ? -1 : Number(left.result.icon > right.result.icon);
  }).slice(0, limit).map(({ result }) => result);
}

function iconName(ref: string): string {
  return ref.slice(ref.indexOf(":") + 1);
}

export function listIcons(path: string | undefined, report: (message: string) => void) {
  const loaded = optionalConfig(path);
  const sets = Array.from(installedIconSets(loaded?.configDir ?? process.cwd(), { report }), ({ prefix, data, metadata }) => ({
    prefix,
    name: metadata.name,
    package: metadata.package,
    version: metadata.version,
    iconCount: Object.keys(data.icons).length,
    license: metadata.license ? {
      title: metadata.license.title,
      spdx: metadata.license.spdx ?? null,
      url: metadata.license.url ?? null,
    } : null,
  }));
  const configuredIcons = loaded?.config.icons.map((item) => ({
    icon: iconReference(item), componentName: componentName(item),
  })) ?? [];
  return { sets, configuredIcons };
}
