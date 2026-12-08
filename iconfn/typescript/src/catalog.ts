import { lstatSync } from "node:fs";
import type { IconifyIcon } from "@iconify/types";
import { internalGetIconData } from "@iconify/utils/lib/icon-set/get-icon";
import { componentName, iconReference, loadConfig } from "./config.js";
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
  return loadConfig(path ?? defaultConfig);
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
  report: SearchOptions["report"],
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
        next.push({ rank, name, prefix, raw: internalGetIconData(data, name, parents), metadata });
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
  let after: SearchRank | undefined;
  while (results.length < limit) {
    // Keep only a batch of globally ranked candidates and one parsed set in
    // memory. The spare slots usually cover invalid icons in a single pass.
    const batchSize = Math.max(32, limit - results.length);
    const batch = rankedCandidates(cwd, normalized, prefix, batchSize, after, reportOnce);
    for (const { prefix: candidateSet, name, raw, metadata } of batch) {
      const ref = `${candidateSet}:${name}`;
      try {
        const icon = toResolvedIcon(candidateSet, name, raw, metadata);
        prepareIconBody(icon.body, ref, "Icon");
      } catch {
        continue;
      }
      results.push({ icon: ref, set: metadata.name, licenseCategory: classifyLicense(metadata.license?.spdx) });
      if (results.length === limit) return results;
    }
    if (batch.length < batchSize) break;
    after = batch[batch.length - 1];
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
  const configuredIcons = loaded?.config.icons.map((item) => ({
    icon: iconReference(item), componentName: componentName(item),
  })) ?? [];
  return { sets, configuredIcons };
}
