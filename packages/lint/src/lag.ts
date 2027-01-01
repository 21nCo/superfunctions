import { createRegistryClient, type RegistryOptions } from '@superfunctions/project';
import type { createPolicy } from './severity.js';
import type { SupplyFinding } from './supply.js';

export interface VersionLagCandidate {
  name: string;
  fn: string;
  file: string;
  version?: string;
}

export const VERSION_LAG_RULE = 'superfunctions/version-lag';
export const UNKNOWN_VERSION_LAG_RULE = 'superfunctions/version-lag-unknown';

export interface LagEvidence {
  dependency: string;
  registryUnavailable?: boolean;
}

type VersionLagFinding = SupplyFinding & LagEvidence;

const DEFAULT_MAX_MINORS_BEHIND = 2;
const MAX_CONCURRENT_LOOKUPS = 8;
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

export function versionCore(version: unknown) {
  const match = typeof version === 'string' && SEMVER.exec(version);
  if (!match || match[4]?.split('.').some(identifier => /^0\d+$/.test(identifier))) return;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if ([major, minor, patch].every(Number.isSafeInteger)) return { major, minor };
  return undefined;
}

export async function checkVersionLag(candidates: VersionLagCandidate[],
  policy: Pick<ReturnType<typeof createPolicy>, 'versionLagForFile' | 'forFile'>,
  registryOptions?: RegistryOptions) {
  const targets = new Map<string, (VersionLagCandidate & { maxMinorsBehind: number })[]>();
  for (const candidate of candidates) {
    const { name, file } = candidate;
    const settings = policy.versionLagForFile(file, name);
    if ((!settings.configured && !registryOptions) || settings.ignored) continue;
    const target = { ...candidate, maxMinorsBehind: settings.maxMinorsBehind ?? DEFAULT_MAX_MINORS_BEHIND };
    const group = targets.get(name);
    if (group) group.push(target);
    else targets.set(name, [target]);
  }

  const findings: VersionLagFinding[] = [];
  if (targets.size === 0) return { findings, checked: false };
  const registry = createRegistryClient(registryOptions);
  const groups = [...targets];
  for (let index = 0; index < groups.length; index += MAX_CONCURRENT_LOOKUPS) {
    const batch = groups.slice(index, index + MAX_CONCURRENT_LOOKUPS);
    const results = await Promise.all(batch.map(async ([name, group]) => {
      const canCompare = group.some(({ version }) => versionCore(version));
      const response = !registryOptions?.offline && canCompare
        ? await registry.getDistTags(name).catch(() => undefined) : undefined;
      const latest = response?.ok ? response.data.latest : undefined;
      const released = versionCore(latest);
      return group.flatMap(({ fn, file, version, maxMinorsBehind }): VersionLagFinding[] => {
        const current = versionCore(version);
        const match = version === undefined ? name : `${name}@${version}`;
        if (!current || !released) {
          const reason = registryOptions?.offline ? 'offline mode' : !current ? 'no resolved npm version or exact pin'
            : response?.ok ? 'npm latest is missing or invalid' : response?.error.message ?? 'npm lookup failed';
          return [{ rule: UNKNOWN_VERSION_LAG_RULE, file, fn, match, dependency: name, severity: 'warn',
            message: `Could not check version lag for ${match} (${reason}).`,
            registryUnavailable: current !== undefined }];
        }
        const behind = current.major < released.major ||
          (current.major === released.major && released.minor - current.minor > maxMinorsBehind);
        return behind ? [{ rule: VERSION_LAG_RULE, file, fn, match, dependency: name, severity: 'warn',
          message: `${match} is behind npm latest (${latest}).` }] : [];
      });
    }));
    for (const result of results) findings.push(...result);
  }
  for (const finding of findings) {
    const severityFor = policy.forFile(finding.file, { ignoreAdoptionPaths: true });
    finding.severity = severityFor(finding.rule, finding.fn, 'warn') ?? 'warn';
    finding.severityResolved = true;
  }
  return { findings, checked: true };
}
