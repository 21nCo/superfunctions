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
  attributionRequired: boolean;
}

const permissive = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "Unlicense"]);
const attribution = new Set(["CC-BY-3.0", "CC-BY-4.0", "OFL-1.1"]);
const restricted = /^(?:CC-BY-SA-[0-9]+\.[0-9]+|(?:L?GPL)-[0-9]+\.[0-9]+(?:-only|-or-later)?|MPL-2\.0)$/;
const nonCommercial = /-NC(?=-|[\s)]|$)/i;
const unknown = /^(?:none|noassertion|unknown)$/i;

export function classifyLicense(spdx: string | undefined): LicenseClass {
  if (spdx === undefined) return "refused";
  if (permissive.has(spdx)) return "permissive";
  if (attribution.has(spdx)) return "attribution";
  if (restricted.test(spdx)) return "restricted";
  return "refused";
}

export function checkLicenses(
  icons: readonly ResolvedIcon[],
  config: Pick<IconFnConfig, "allowLicenses">,
): LicenseViolation[] {
  const allowed = new Set(config.allowLicenses ?? []);
  const violations: LicenseViolation[] = [];
  for (const { prefix, name, set } of icons) {
    const icon = `${prefix}:${name}`;
    const spdx = set.license?.spdx || null;
    const subject = `${icon} (set ${JSON.stringify(set.name)}, SPDX ${spdx ? JSON.stringify(spdx) : "missing"})`;
    let message: string;
    if (!spdx?.trim() || unknown.test(spdx.trim())) {
      message = `${subject} has no known SPDX license.`;
    } else if (nonCommercial.test(spdx)) {
      message = `${subject} uses a non-commercial license.`;
    } else {
      const category = classifyLicense(spdx);
      if (category === "permissive" || category === "attribution" || allowed.has(spdx)) continue;
      message = `${subject} is not allowed. Add ${JSON.stringify(spdx)} to allowLicenses to use it.`;
    }
    violations.push({ icon, set: set.name, spdx, message });
  }
  return violations;
}

export function buildManifest(icons: readonly ResolvedIcon[]): LicenseManifestEntry[] {
  return icons.map(({ prefix, name, set }) => ({
    icon: `${prefix}:${name}`,
    set: set.name,
    package: set.package,
    version: set.version,
    spdx: set.license?.spdx ?? null,
    licenseTitle: set.license?.title ?? null,
    licenseUrl: set.license?.url ?? null,
    author: set.author?.name ?? null,
    attributionRequired: classifyLicense(set.license?.spdx) === "attribution",
  })).sort((left, right) => left.icon < right.icon ? -1 : Number(left.icon > right.icon));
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
    `License: ${entry.licenseTitle ?? entry.spdx}`,
    ...(entry.licenseUrl ? [`License URL: ${entry.licenseUrl}`] : []),
    `Icons: ${icons.join(", ")}`,
  ].join("\n"));
  return blocks.length ? `${blocks.join("\n\n")}\n` : "";
}
