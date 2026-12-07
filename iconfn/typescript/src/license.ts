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
const unavailable = new Set(["none", "noassertion", "unknown"]);
const nonCommercial = /(?:^|-)(?:nc|non-?commercial)(?:-|$)/i;

function refusalReason(spdx: string | null): string | undefined {
  const terms = spdx?.split(/[()\s+:]+/).filter(Boolean) ?? [];
  if (terms.length === 0 || terms.some((term) => unavailable.has(term.toLowerCase()))) {
    return "has no known SPDX license";
  }
  if (terms.some((term) => nonCommercial.test(term) || term.toLowerCase() === "ncgl-uk-2.0")) {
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
    const reason = refusalReason(spdx);
    let message: string;
    if (!spdx || reason) {
      message = `${subject} ${reason ?? "has no known SPDX license"}.`;
    } else {
      const category = classifyLicense(spdx);
      if (category === "permissive" || category === "attribution" || allowed.has(spdx)) continue;
      message = `${subject} is not allowed. Add ${JSON.stringify(spdx)} to allowLicenses to use it.`;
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
    const spdx = set.license?.spdx ?? null;
    const category = classifyLicense(set.license?.spdx);
    // Keep attribution for explicitly allowed licenses without inferring the
    // terms of a custom identifier or choosing a branch of an SPDX expression.
    const optedIn = spdx !== null && allowed.has(spdx) && !refusalReason(spdx);
    return {
      icon: `${prefix}:${name}`,
      set: set.name,
      package: set.package,
      version: set.version,
      spdx,
      licenseTitle: set.license?.title ?? null,
      licenseUrl: set.license?.url ?? null,
      author: set.author?.name ?? null,
      attributionRequired: category === "attribution" || (category !== "permissive" && optedIn),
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
    `License: ${entry.licenseTitle ?? entry.spdx}`,
    ...(entry.licenseUrl ? [`License URL: ${entry.licenseUrl}`] : []),
    `Icons: ${icons.join(", ")}`,
  ].join("\n"));
  return blocks.length ? `${blocks.join("\n\n")}\n` : "";
}
