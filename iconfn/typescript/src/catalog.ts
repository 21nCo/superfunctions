import { lstatSync } from "node:fs";
import type { IconifyIcon } from "@iconify/types";
import { internalGetIconData } from "@iconify/utils/lib/icon-set/get-icon";
import { componentName, iconReferences, readConfigSnapshot } from "./config.js";
import { prepareIconBody } from "./generate/body.js";
import { classifyLicense, type LicenseClass } from "./license.js";
import { aliasParents, iconNamePattern, installedIconSets, toResolvedIcon, type ResolvedIcon } from "./resolve.js";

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
  return readConfigSnapshot(path ?? defaultConfig);
}

interface SearchResult {
  icon: string;
  set: string;
  licenseCategory: LicenseClass;
}

interface SearchRank {
  rank: number;
  name: string;
  prefix: string;
}

type SearchCandidate = SearchRank & { raw: IconifyIcon; metadata: ResolvedIcon["set"] };

function compareRank(left: SearchRank, right: SearchRank): number {
  if (left.rank !== right.rank) return left.rank - right.rank;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  const leftSet = `${left.prefix}:`;
  const rightSet = `${right.prefix}:`;
  return leftSet < rightSet ? -1 : Number(leftSet > rightSet);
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

function rankedCandidates(
  cwd: string, normalized: string, selectedPrefix: string | undefined, limit: number, after: SearchRank | undefined,
  report: SearchOptions["report"], accept = (_candidate: SearchCandidate) => true,
): SearchCandidate[] {
  let matches: SearchCandidate[] = [];
  for (const { prefix, data, metadata, searchLabels, keywords } of installedIconSets(cwd, { prefix: selectedPrefix, keywords: true, report })) {
    const categoryMatches = new Set<string>();
    matchKeywords(data.categories, normalized, categoryMatches);
    matchKeywords(keywords?.categories, normalized, categoryMatches);
    matchKeywords(keywords?.tags, normalized, categoryMatches);
    const matchesSetLabel = searchLabels.some((label) => label.toLowerCase().includes(normalized));
    const iconNames = new Set([...Object.keys(data.icons), ...Object.keys(data.aliases ?? {})]);
    const candidates: SearchRank[] = [];
    for (const name of iconNames) {
      if (!iconNamePattern.test(name)) continue;
      let rank: number;
      if (name === normalized) rank = 0;
      else if (name.startsWith(normalized)) rank = 1;
      else if (name.includes(normalized)) rank = 2;
      else if (matchesSetLabel || categoryMatches.has(name) ||
        (categoryMatches.size && aliasParents(data, name)?.some((parent) => categoryMatches.has(parent)))) rank = 3;
      else continue;
      const candidate = { rank, name, prefix };
      if (!after || compareRank(candidate, after) > 0) candidates.push(candidate);
    }
    if (!candidates.length) continue;
    candidates.sort(compareRank);
    const next: SearchCandidate[] = [];
    let kept = 0;
    for (const candidate of candidates) {
      while (kept < matches.length && next.length < limit && compareRank(matches[kept], candidate) < 0) {
        next.push(matches[kept++]);
      }
      if (next.length === limit) break;
      const { rank, name } = candidate;
      const parents = aliasParents(data, name);
      if (!parents) continue;
      try {
        const entry = { rank, name, prefix, raw: internalGetIconData(data, name, parents), metadata };
        if (accept(entry)) next.push(entry);
      } catch {
        // Invalid alias data cannot produce a candidate.
        continue;
      }
    }
    while (kept < matches.length && next.length < limit) next.push(matches[kept++]);
    matches = next;
  }
  return matches;
}

function usable({ prefix, name, raw, metadata }: SearchCandidate): boolean {
  try {
    const icon = toResolvedIcon(prefix, name, raw, metadata);
    prepareIconBody(icon.body, `${prefix}:${name}`, "Icon");
    return true;
  } catch {
    return false;
  }
}

function searchResult({ prefix, name, metadata }: SearchCandidate): SearchResult {
  return { icon: `${prefix}:${name}`, set: metadata.name, licenseCategory: classifyLicense(metadata.license?.spdx) };
}

export function searchIcons(query: string, { prefix, limit, config, report }: SearchOptions): SearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) throw new Error("Provide one search query.");
  const cwd = optionalConfig(config)?.configDir ?? process.cwd();
  const warnings = new Set<string>();
  const reportOnce = (message: string) => {
    if (warnings.has(message)) return;
    warnings.add(message);
    report(message);
  };
  const results: SearchResult[] = [];
  // Look at globally ranked candidates first. Extra slots cover invalid
  // icons without retaining all the parsed sets in the aggregate package.
  const batchSize = Math.max(32, limit);
  const batch = rankedCandidates(cwd, normalized, prefix, batchSize, undefined, reportOnce);
  for (const entry of batch) {
    if (usable(entry)) results.push(searchResult(entry));
    if (results.length === limit) return results;
  }
  if (batch.length === batchSize) {
    // On catalogs with many unsupported bodies, make one more pass, keeping
    // only the highest-ranked valid results behind the initial batch.
    const rest = rankedCandidates(cwd, normalized, prefix, limit - results.length, batch[batch.length - 1], reportOnce, usable);
    for (const entry of rest) results.push(searchResult(entry));
  }
  return results;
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
  const configuredIcons = loaded?.icons.flatMap(({ entry: item }) =>
    [...new Set(iconReferences(item))].map((icon) => ({ icon, componentName: componentName(item) }))) ?? [];
  return { sets, configuredIcons };
}
