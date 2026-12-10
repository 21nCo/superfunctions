import type { IconFnConfig } from "./config.js";
import type { ResolvedIcon } from "./resolve.js";

export type LicenseClass = "permissive" | "attribution" | "restricted" | "refused";

export interface LicenseViolation {
  icon: string;
  set: string;
  spdx: string | null;
  message: string;
}

export interface LicenseManifestEntry {
  icon: string;
  set: string;
  package: string;
  version: string;
  spdx: string | null;
  licenseTitle: string | null;
  licenseUrl: string | null;
  author: string | null;
  authorUrl: string | null;
  attributionRequired: boolean;
}

const permissive = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "Unlicense"]);
const attribution = new Set(["CC-BY-3.0", "CC-BY-4.0", "OFL-1.1"]);
// Current and deprecated identifiers for the D8 restricted families.
// https://spdx.org/licenses/
const restricted = new Set([
  "CC-BY-SA-1.0", "CC-BY-SA-2.0", "CC-BY-SA-2.0-UK", "CC-BY-SA-2.1-JP", "CC-BY-SA-2.5",
  "CC-BY-SA-3.0", "CC-BY-SA-3.0-AT", "CC-BY-SA-3.0-DE", "CC-BY-SA-3.0-IGO", "CC-BY-SA-4.0",
  ...["GPL-1.0", "GPL-2.0", "GPL-3.0", "LGPL-2.0", "LGPL-2.1", "LGPL-3.0"].flatMap(
    (version) => [version, `${version}+`, `${version}-only`, `${version}-or-later`],
  ),
  "GPL-2.0-with-autoconf-exception", "GPL-2.0-with-bison-exception", "GPL-2.0-with-classpath-exception",
  "GPL-2.0-with-font-exception", "GPL-2.0-with-GCC-exception",
  "GPL-3.0-with-autoconf-exception", "GPL-3.0-with-GCC-exception", "MPL-2.0",
]);
const unavailable = new Set(["none", "noassertion", "unknown", "unlicensed"]);
const nonCommercial = /(?:^|-)(?:nc|non-?commercial)(?:-|$)/i;
const operators = new Set(["AND", "and", "OR", "or", "WITH", "with"]);
const publishedTitles = new Map([
  ["mit license", "MIT"],
  ["isc license", "ISC"],
  ["apache license, version 2.0", "Apache-2.0"],
  ["apache license 2.0", "Apache-2.0"],
  ["bsd 2-clause license", "BSD-2-Clause"],
  ["bsd 3-clause license", "BSD-3-Clause"],
  ["cc0 1.0 universal", "CC0-1.0"],
  ["the unlicense", "Unlicense"],
  ["creative commons attribution 3.0 unported", "CC-BY-3.0"],
  ["creative commons attribution 4.0 international", "CC-BY-4.0"],
  ["sil open font license 1.1", "OFL-1.1"],
]);
function mentionsNonCommercial(value: string): boolean {
  const words = value.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  return /(?:^| )(?:non ?commercial|not for commercial use)(?: |$)/i.test(words);
}

function licenseIdentifier(value?: string): string | null {
  return value?.trim() ? value : null;
}

function parseLicense(spdx: string | null): { terms: string[]; phraseText: string } {
  const tokens = spdx?.split(/[()\s]+/)
    .filter(Boolean)
    .map((term) => term.replace(/^DocumentRef-[A-Za-z0-9.-]+:(?=(?:License|Addition)Ref-)/, "")) ?? [];
  // Keep operators in the phrase scan so separate terms cannot form a phrase.
  return { terms: tokens.filter((term) => !operators.has(term)), phraseText: tokens.join(" ") };
}

function refusalReason(terms: readonly string[], phraseText: string): string | undefined {
  const identifiers = terms.map((term) => term.replace(/\+$/, "").toLowerCase());
  if (identifiers.length === 0 || identifiers.some((term) => unavailable.has(term))) {
    return "has no known SPDX license";
  }
  if (identifiers.some((term) => nonCommercial.test(term) || term === "ncgl-uk-2.0") ||
    mentionsNonCommercial(phraseText)) {
    return "uses a non-commercial license";
  }
  return undefined;
}

export function classifyLicense(spdx: string | undefined): LicenseClass {
  if (spdx === undefined) return "refused";
  if (permissive.has(spdx)) return "permissive";
  if (attribution.has(spdx)) return "attribution";
  if (restricted.has(spdx)) return "restricted";
  return "refused";
}

function missingMetadataHint(title?: string): string {
  if (!title) return "";
  const name = title.trim().replace(/\s+/g, " ").toLowerCase();
  if (mentionsNonCommercial(name)) return " The published title states a non-commercial restriction.";
  const suggested = publishedTitles.get(name);
  return suggested ? ` Ask the set maintainer to confirm and publish ${suggested} in license.spdx.` : "";
}

function compoundHint(terms: readonly string[]): string {
  if (terms.length < 2) return "";
  const recognized = [...new Set(terms)].filter((term) => classifyLicense(term) !== "refused");
  return recognized.length ? ` The published value includes recognized terms ${recognized.join(", ")}.` : "";
}

function isDeclaredLocalLicense(set: ResolvedIcon["set"], spdx: string): boolean {
  return set.source === "local" && /^LicenseRef-[A-Za-z0-9.-]+$/.test(spdx);
}

export function checkLicenses(
  icons: readonly ResolvedIcon[],
  config: Pick<IconFnConfig, "allowLicenses">,
): LicenseViolation[] {
  const allowed = new Set(config.allowLicenses ?? []);
  const violations: LicenseViolation[] = [];
  for (const { prefix, name, set } of icons) {
    const icon = `${prefix}:${name}`;
    const spdx = licenseIdentifier(set.license?.spdx);
    if (spdx && isDeclaredLocalLicense(set, spdx)) continue;
    const subject = `${icon} (set ${JSON.stringify(set.name)}, SPDX ${spdx ? JSON.stringify(spdx) : "missing"})`;
    const { terms, phraseText } = parseLicense(spdx);
    const reason = refusalReason(terms, phraseText);
    let message: string;
    if (!spdx || reason) {
      message = `${subject} ${reason ?? "has no known SPDX license"}.${spdx ? "" : missingMetadataHint(set.license?.title)}`;
    } else {
      const category = classifyLicense(spdx);
      if (category === "permissive" || category === "attribution" || allowed.has(spdx)) continue;
      message = `${subject} is not allowed. Add ${JSON.stringify(spdx)} to allowLicenses to use it.${compoundHint(terms)}`;
    }
    violations.push({ icon, set: set.name, spdx, message });
  }
  return violations;
}

/** Use the same license policy for the manifest and the generation check. */
export function buildManifest(
  icons: readonly ResolvedIcon[],
  config: Pick<IconFnConfig, "allowLicenses"> = {},
): LicenseManifestEntry[] {
  const allowed = new Set(config.allowLicenses ?? []);
  return icons.map(({ prefix, name, set }) => {
    const spdx = licenseIdentifier(set.license?.spdx);
    const category = classifyLicense(spdx ?? undefined);
    // Keep attribution for explicitly allowed licenses without inferring the
    // terms of a custom identifier or choosing a branch of an SPDX expression.
    const { terms, phraseText } = parseLicense(spdx);
    const needsNotice = spdx !== null && (isDeclaredLocalLicense(set, spdx) ||
      (allowed.has(spdx) && !refusalReason(terms, phraseText) && terms.some((term) => !permissive.has(term))));
    return {
      icon: `${prefix}:${name}`,
      set: set.name,
      package: set.package,
      version: set.version,
      spdx,
      licenseTitle: set.license?.title ?? null,
      licenseUrl: set.license?.url ?? null,
      author: set.author?.name ?? null,
      authorUrl: set.author?.url ?? null,
      attributionRequired: category === "attribution" || needsNotice,
    };
  }).sort((left, right) => left.icon < right.icon ? -1 : Number(left.icon > right.icon));
}

export function renderNotices(manifest: readonly LicenseManifestEntry[]): string {
  const sets = new Map<string, { entry: LicenseManifestEntry; icons: string[] }>();
  for (const entry of manifest) {
    if (!entry.attributionRequired) continue;
    const key = JSON.stringify([entry.package, entry.version, entry.icon.split(":")[0]]);
    const existing = sets.get(key);
    if (existing) {
      existing.icons.push(entry.icon);
    } else {
      sets.set(key, { entry, icons: [entry.icon] });
    }
  }
  const blocks = Array.from(sets.values(), ({ entry, icons }) => [
    entry.set,
    `Author: ${entry.author ?? "Unspecified"}`,
    ...(entry.authorUrl ? [`Author URL: ${entry.authorUrl}`] : []),
    `License: ${entry.licenseTitle ?? entry.spdx}`,
    ...(entry.licenseUrl ? [`License URL: ${entry.licenseUrl}`] : []),
    `Icons: ${icons.join(", ")}`,
  ].join("\n"));
  return blocks.length ? `${blocks.join("\n\n")}\n` : "";
}
