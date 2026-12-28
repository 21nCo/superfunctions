import semver from 'semver';
import { findNpmWorkspace, type NpmWorkspace } from './npm-workspaces';

interface DependencyAdvance {
  name: string;
  resolvedVersion: string;
}

function npmDirectDependencies(packageJson: Record<string, unknown>): Record<string, unknown> {
  const sections = ['peerDependencies', 'dependencies', 'optionalDependencies', 'devDependencies'];
  return Object.assign(Object.create(null), ...sections.map(section => packageJson[section]));
}

/** The spec npm installs for a direct dependency when several sections declare it; peerDependencies alone do not count. */
export function npmInstalledSpec(packageJson: Record<string, unknown>, name: string): string | undefined {
  const spec = npmDirectDependencies({ ...packageJson, peerDependencies: undefined })[name];
  return typeof spec === 'string' ? spec : undefined;
}

function effectiveRangeRequiresVersion(spec: unknown, version: string): boolean {
  const range = typeof spec === 'string' ? semver.validRange(spec) : null;
  if (!range || !semver.satisfies(version, range)) return false;
  return range.split('||').every(alternative => {
    const minimum = semver.minVersion(alternative);
    if (minimum && semver.lt(minimum, version)) return false;

    // minVersion can skip versions in a prerelease-only interval. npm permits
    // those only on a version tuple named by a prerelease comparator.
    const clause = new semver.Range(alternative);
    return clause.set[0].every(({ semver: boundary, operator }) => {
      if (!boundary.prerelease?.length) return true;
      const firstPrerelease = `${boundary.major}.${boundary.minor}.${boundary.patch}-0`;
      const atBoundary = operator === '>' ? `${boundary.version}.0` : boundary.version;
      return [firstPrerelease, atBoundary].every(candidate => !clause.test(candidate) || !semver.lt(candidate, version));
    });
  });
}

function npmOverrideRule(overrides: object, name: string, spec: string): [string, unknown] | undefined {
  return Object.entries(overrides).find(([selector]) => {
    if (selector === name) return true;
    if (!selector.startsWith(`${name}@`)) return false;
    const range = semver.validRange(selector.slice(name.length + 1));
    return Boolean(range && (!semver.validRange(spec) || semver.intersects(spec, range)));
  });
}

function npmOverrideSpec(rule: [string, unknown] | undefined, rootPins: Record<string, unknown>, name: string): unknown {
  if (!rule) return undefined;
  const [selector, value] = rule;
  const range = selector.slice(name.length + 1) || '*';
  const definition = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const direct = (definition ? definition['.'] ?? range : value) || '*';
  // A literal wildcard leaves the original npm edge alone. A reference can still replace it with a wildcard range.
  if (direct === '*') return undefined;
  return typeof direct === 'string' && direct.startsWith('$') ? rootPins[direct.slice(1)] ?? null : direct;
}

function conflictsWithNpmOverride(overrides: object, pins: Record<string, unknown>, name: string): boolean {
  const spec = pins[name];
  if (typeof spec !== 'string') return false;
  const override = npmOverrideSpec(npmOverrideRule(overrides, name, spec), pins, name);
  return override !== undefined && override !== spec;
}

function newNpmOverrideConflict(overrides: unknown, before: Record<string, unknown>, after: Record<string, unknown>): string | undefined {
  if (!overrides || typeof overrides !== 'object') return undefined;
  return Object.keys(after).find(name => conflictsWithNpmOverride(overrides, after, name) && !conflictsWithNpmOverride(overrides, before, name));
}

function workspaceOverrideConflict(
  workspace: NpmWorkspace,
  memberVersion: unknown,
  pins: Record<string, unknown>,
  advanced: DependencyAdvance[],
): DependencyAdvance | undefined {
  const { overrides } = workspace.manifest;
  if (!overrides || typeof overrides !== 'object') return undefined;
  const rootPins = npmDirectDependencies(workspace.manifest);
  const scoped = npmOverrideRule(overrides, workspace.memberName, typeof memberVersion === 'string' ? memberVersion : '0.0.0')?.[1];
  return advanced.find(({ name, resolvedVersion }) => {
    const spec = String(pins[name]);
    const rule = (scoped && typeof scoped === 'object' ? npmOverrideRule(scoped, name, spec) : undefined) ?? npmOverrideRule(overrides, name, spec);
    const override = npmOverrideSpec(rule, rootPins, name);
    return override !== undefined && !effectiveRangeRequiresVersion(override, resolvedVersion);
  });
}

// Check the pins we advance without running npm installation or resolving the full dependency tree.
export function npmDependencyAdvanceConflict(
  rootDir: string,
  previous: Record<string, unknown>,
  manifest: Record<string, unknown>,
  advanced: DependencyAdvance[],
): string | undefined {
  const effective = npmDirectDependencies(manifest);
  const shadowed = advanced.find(({ name, resolvedVersion }) => !effectiveRangeRequiresVersion(effective[name], resolvedVersion));
  if (shadowed) return `Another dependency section pins ${shadowed.name} to ${String(effective[shadowed.name])}.`;

  const workspace = findNpmWorkspace(rootDir);
  if (workspace) {
    const overridden = workspaceOverrideConflict(workspace, manifest.version, effective, advanced);
    return overridden ? `An npm workspace root override for ${overridden.name} conflicts with ${overridden.resolvedVersion}.` : undefined;
  }
  const overridden = newNpmOverrideConflict(manifest.overrides, npmDirectDependencies(previous), effective);
  return overridden ? `An npm override for ${overridden} conflicts with the updated dependencies.` : undefined;
}
