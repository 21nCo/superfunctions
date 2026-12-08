import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { buildRegistry, type BuiltRegistry } from './build-registry';
import { findNpmWorkspaceManifest } from './npm-workspaces';
import {
  checksumContent,
  checksumFile,
  readLockSnapshot,
  selectedFromLock,
  serializeLockFile,
  serializeSelectedComponents,
  type UifnLockFile,
  type UifnLockFileEntry,
} from './lockfile';
import { REQUIRED_FRAMEWORKS, type RegistryDependency, type RegistryFramework, type RegistryManifest } from './schema';
import { assertContainedPath, type TransactionChange } from './transaction';

export interface RegistryPlanFile {
  path: string;
  operation: 'create' | 'update' | 'unchanged';
  previousSha256?: string;
  nextSha256: string;
  sourceSha256?: string;
}

export interface RegistryPlanDependency extends RegistryDependency {
  operation: 'add' | 'present' | 'update';
  resolvedVersion: string;
}

export interface RegistryInstallPlan<Framework = RegistryFramework> {
  schemaVersion: 1;
  rootDir: string;
  framework: Framework;
  requested: string[];
  resolved: string[];
  lockKeys: string[];
  files: RegistryPlanFile[];
  dependencies: RegistryPlanDependency[];
  changes: TransactionChange[];
  catalogSha256: string;
  signatureKeyId: string;
  provenance: Array<{
    lockKey: string;
    definitionSha256: string;
    generatorSha256: string;
    templateSha256: string;
  }>;
}

type RegistryPlanFailure = { ok: false; error: { code: string; message: string; path?: string; conflicts?: unknown[] } };

export type RegistryPlanResult<Framework = RegistryFramework> =
  | { ok: true; plan: RegistryInstallPlan<Framework> }
  | RegistryPlanFailure;

export interface PlanInstallOptions {
  rootDir: string;
  artifacts: string[];
  framework: string;
  registry?: BuiltRegistry;
  /** Read-only planning for a new scaffold; does not create its root. */
  allowMissingRoot?: boolean;
}

function failure(code: string, message: string, extras: Record<string, unknown> = {}): RegistryPlanFailure {
  return { ok: false, error: { code, message, ...extras } };
}

function normalizeArtifact(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function dependencyVersion(dependency: RegistryDependency): string {
  if (dependency.name === 'react' || dependency.name === 'react-dom') return '18.3.1';
  if (dependency.name === 'svelte') return '5.46.4';
  if (dependency.name === 'solid-js') return '1.9.13';
  return dependency.version;
}

function dependencyCompatible(actual: string, required: string): boolean {
  if (actual.startsWith('file:') || actual.startsWith('workspace:')) return true;
  if (actual === required || actual === `^${required}` || actual === `~${required}`) return true;
  const major = Number(actual.replace(/^[^0-9]*/, '').split('.')[0]);
  if (required === '>=18.2.0 <20') return major === 18 || major === 19;
  if (required === '>=5.0.0 <6') return major === 5;
  if (required === '>=1.8.0 <2') return major === 1;
  return false;
}

const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function advancesExactVersion(current: string, next: string): boolean {
  if (!EXACT_VERSION.test(current) || !EXACT_VERSION.test(next)) return false;
  const installed = current.split('.').map(Number);
  const required = next.split('.').map(Number);
  if (!installed.every(Number.isSafeInteger) || !required.every(Number.isSafeInteger)) return false;
  const change = required.findIndex((part, index) => part !== installed[index]);
  return installed[0] === required[0] && change !== -1 && required[change] > installed[change];
}

function canAdvanceLockedDependency(
  current: string,
  required: RegistryDependency,
  lockfile: UifnLockFile,
  updatedKeys: ReadonlySet<string>,
): boolean {
  if (required.relationship !== 'runtime' || !required.name.startsWith('@uifn/') ||
    !advancesExactVersion(current, required.version)) return false;
  const entries = Object.entries(lockfile.items);
  if (entries.some(([, entry]) => !Array.isArray(entry?.dependencies) || entry.dependencies.some(dependency => !dependency))) return false;
  const users = entries.flatMap(([key, entry]) =>
    entry.dependencies
      .filter((dependency) => dependency.name === required.name)
      .map((dependency) => ({ key, dependency })),
  );
  return users.length > 0 && users.every(({ key, dependency }) =>
    updatedKeys.has(key) && dependency.relationship === 'runtime' && dependency.version === current,
  );
}

function npmDirectDependencies(packageJson: Record<string, unknown>): Record<string, unknown> {
  const sections = ['peerDependencies', 'dependencies', 'optionalDependencies', 'devDependencies'];
  return Object.assign(Object.create(null), ...sections.map(section => packageJson[section]));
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
  return typeof direct === 'string' && direct.startsWith('$') ? rootPins[direct.slice(1)] ?? null : direct;
}

function conflictsWithNpmOverride(overrides: object, pins: Record<string, unknown>, name: string): boolean {
  const spec = pins[name];
  if (typeof spec !== 'string') return false;
  const override = npmOverrideSpec(npmOverrideRule(overrides, name, spec), pins, name);
  return override !== undefined && override !== '*' && override !== spec;
}

function newNpmOverrideConflict(overrides: unknown, before: Record<string, unknown>, after: Record<string, unknown>): string | undefined {
  if (!overrides || typeof overrides !== 'object') return undefined;
  return Object.keys(after).find(name => conflictsWithNpmOverride(overrides, after, name) && !conflictsWithNpmOverride(overrides, before, name));
}

function workspaceOverrideConflict(
  workspaceRoot: Record<string, unknown>,
  member: Record<string, unknown>,
  pins: Record<string, unknown>,
  advanced: RegistryPlanDependency[],
): RegistryPlanDependency | undefined {
  const { overrides } = workspaceRoot;
  if (!overrides || typeof overrides !== 'object') return undefined;
  const rootPins = npmDirectDependencies(workspaceRoot);
  const scoped = typeof member.name === 'string'
    ? npmOverrideRule(overrides, member.name, typeof member.version === 'string' ? member.version : '0.0.0')?.[1]
    : undefined;
  return advanced.find(({ name, resolvedVersion }) => {
    const spec = String(pins[name]);
    const rule = (scoped && typeof scoped === 'object' ? npmOverrideRule(scoped, name, spec) : undefined) ?? npmOverrideRule(overrides, name, spec);
    const override = npmOverrideSpec(rule, rootPins, name);
    return override !== undefined && override !== '*' && !effectiveRangeRequiresVersion(override, resolvedVersion);
  });
}

interface RequestedArtifact {
  artifact: string;
  framework: RegistryFramework;
}

function resolveArtifacts(registry: BuiltRegistry, requested: RequestedArtifact[]): Array<{ manifest: RegistryManifest; framework: RegistryFramework }> | undefined {
  const resolved: Array<{ manifest: RegistryManifest; framework: RegistryFramework }> = [];
  const visited = new Set<string>();
  const visit = (manifest: RegistryManifest, framework: RegistryFramework) => {
    const id = `${manifest.lockKey}:${framework}`;
    if (visited.has(id)) return;
    visited.add(id);
    manifest.artifactDependencies.forEach((slug) => {
      const dependency = registry.bySlug[slug];
      if (dependency) visit(dependency, framework);
    });
    resolved.push({ manifest, framework });
  };
  for (const { artifact, framework } of requested) {
    const normalized = normalizeArtifact(artifact);
    const manifest = registry.bySlug[normalized] ?? registry.artifacts.find((candidate) => normalizeArtifact(candidate.name) === normalized);
    if (!manifest) return undefined;
    visit(manifest, framework);
  }
  return resolved;
}

function readPackageJson(rootDir: string): { pathname: string; source: string | undefined; value: Record<string, unknown> } | RegistryPlanFailure {
  const pathname = path.join(rootDir, 'package.json');
  if (!existsSync(pathname)) return { pathname, source: undefined, value: { name: 'uifn-source-consumer', private: true, version: '0.0.0' } };
  try {
    const source = readFileSync(pathname, 'utf8');
    const value = JSON.parse(source) as Record<string, unknown>;
    return { pathname, source, value };
  } catch {
    return failure('UIFN_REGISTRY_PACKAGE_JSON_INVALID', 'Consumer package.json is not valid JSON.');
  }
}

export function inferFrameworkDependencies(manifest: RegistryManifest, framework: RegistryFramework): RegistryDependency[] {
  const target = manifest.frameworks[framework];
  const dependencies = structuredClone(target.dependencies);
  const importsRecipes = target.files.some((file) => /(?:from\s+|import\s*)['"]@uifn\/recipes(?:\/[^'"]*)?['"]/.test(file.contents));
  if (importsRecipes && !dependencies.some((dependency) => dependency.name === '@uifn/recipes')) {
    dependencies.push({ name: '@uifn/recipes', version: '0.0.8', relationship: 'runtime' });
  }
  return dependencies;
}

function lockEntry(manifest: RegistryManifest, framework: RegistryFramework): UifnLockFileEntry {
  const target = manifest.frameworks[framework];
  return {
    name: manifest.name,
    slug: manifest.slug,
    kind: manifest.kind,
    version: manifest.version,
    canonicalVersion: manifest.canonicalVersion,
    generatorVersion: manifest.generatorVersion,
    framework,
    mode: 'source',
    license: manifest.license,
    dependencies: inferFrameworkDependencies(manifest, framework),
    files: target.files.map((file) => ({ path: file.destination, sourceSha256: file.sourceSha256, outputSha256: file.outputSha256, installedSha256: file.outputSha256 })),
    provenance: {
      source: manifest.provenance.source,
      sourcePolicy: manifest.provenance.sourcePolicy,
      definitionSha256: manifest.definitionSha256,
      generatorSha256: manifest.generatorSha256,
      templateSha256: target.templateSha256,
    },
  };
}

function compareFile(rootDir: string, relativePath: string, contents: string, previous?: UifnLockFileEntry, requireTracked = false): RegistryPlanFile | RegistryPlanFailure {
  try { assertContainedPath(rootDir, relativePath); } catch (cause) {
    return failure(typeof cause === 'object' && cause && 'code' in cause ? String(cause.code) : 'UIFN_REGISTRY_PATH_ESCAPE', cause instanceof Error ? cause.message : String(cause), { path: relativePath });
  }
  const nextSha256 = checksumContent(contents);
  const absolute = path.join(rootDir, relativePath);
  const tracked = previous?.files.find((file) => file.path === relativePath);
  if (!existsSync(absolute)) {
    if (requireTracked && tracked) return failure('UIFN_REGISTRY_DIRTY_CONFLICT', `Refusing to recreate a missing tracked file: ${relativePath}`, { path: relativePath });
    return { path: relativePath, operation: 'create', nextSha256 };
  }
  const previousSha256 = checksumFile(rootDir, relativePath);
  if (previousSha256 === nextSha256) return { path: relativePath, operation: 'unchanged', previousSha256, nextSha256 };
  if (!tracked || tracked.installedSha256 !== previousSha256) {
    return failure('UIFN_REGISTRY_DIRTY_CONFLICT', `Refusing to overwrite a locally modified file: ${relativePath}`, { path: relativePath, conflicts: [{ path: relativePath, baseSha256: tracked?.installedSha256, localSha256: previousSha256, incomingSha256: nextSha256 }] });
  }
  return { path: relativePath, operation: 'update', previousSha256, nextSha256 };
}

export function planInstall(options: PlanInstallOptions): RegistryPlanResult {
  if (!REQUIRED_FRAMEWORKS.includes(options.framework as RegistryFramework)) return failure('UIFN_REGISTRY_UNSUPPORTED_FRAMEWORK', `Unsupported framework: ${options.framework}`);
  const framework = options.framework as RegistryFramework;
  return planArtifacts(options, options.artifacts.map(artifact => ({ artifact, framework })), framework);
}

export function planUpdate(rootDir: string, entries: UifnLockFileEntry[], registry: BuiltRegistry, snapshot: ReturnType<typeof readLockSnapshot>): RegistryPlanResult<RegistryFramework | 'mixed'> {
  const frameworks = [...new Set(entries.map(entry => entry.framework))];
  if (frameworks.some(framework => !REQUIRED_FRAMEWORKS.includes(framework))) {
    return failure('UIFN_REGISTRY_UNSUPPORTED_FRAMEWORK', 'Installed sources record an unsupported framework.');
  }
  return planArtifacts(
    { rootDir, registry },
    entries.map(({ slug: artifact, framework }) => ({ artifact, framework })),
    frameworks.length === 1 ? frameworks[0] : 'mixed',
    snapshot,
  );
}

function planArtifacts<Framework extends RegistryFramework | 'mixed'>(
  options: Pick<PlanInstallOptions, 'rootDir' | 'registry' | 'allowMissingRoot'>,
  requested: RequestedArtifact[],
  planFramework: Framework,
  updateSnapshot?: ReturnType<typeof readLockSnapshot>,
): RegistryPlanResult<Framework> {
  if (!requested.length) return failure('UIFN_REGISTRY_USAGE', 'At least one artifact is required.');
  const registry = options.registry ?? buildRegistry();
  if (!registry.ok) return failure(registry.errors[0]?.code ?? 'UIFN_REGISTRY_CATALOG_INVALID', registry.errors[0]?.message ?? 'Registry catalog validation failed.');
  const artifacts = resolveArtifacts(registry, requested);
  if (!artifacts) return failure('UIFN_REGISTRY_ARTIFACT_NOT_FOUND', `Unknown registry artifact in: ${requested.map(({ artifact }) => artifact).join(', ')}`);

  const rootDir = path.resolve(options.rootDir);
  if (!existsSync(rootDir) && !options.allowMissingRoot) return failure('UIFN_REGISTRY_PROJECT_ROOT_MISSING', 'Consumer project root does not exist.');
  try { assertContainedPath(rootDir, 'package.json'); } catch (cause) {
    return failure(typeof cause === 'object' && cause && 'code' in cause ? String(cause.code) : 'UIFN_REGISTRY_PATH_ESCAPE', cause instanceof Error ? cause.message : String(cause));
  }
  let snapshot: ReturnType<typeof readLockSnapshot>;
  try {
    assertContainedPath(rootDir, '.uifn/registry.lock');
    snapshot = updateSnapshot ?? readLockSnapshot(rootDir, { catalogSha256: registry.trust.catalogSha256, signatureKeyId: registry.trust.keyId });
  }
  catch (cause) { return failure('UIFN_REGISTRY_LOCK_INVALID', cause instanceof Error ? cause.message : String(cause)); }
  const { lockfile } = snapshot;

  const files: RegistryPlanFile[] = [];
  const sourceChanges: TransactionChange[] = [];
  const updatedKeys = new Set<string>();
  for (const { manifest, framework } of artifacts) {
    const previous = lockfile.items[manifest.lockKey];
    if (previous && previous.framework !== framework) return failure('UIFN_REGISTRY_FRAMEWORK_CONFLICT', `${manifest.slug} is already installed for ${previous.framework}.`);
    if (updatedKeys.has(manifest.lockKey)) return failure('UIFN_REGISTRY_FRAMEWORK_CONFLICT', `${manifest.slug} is required by multiple frameworks.`);
    updatedKeys.add(manifest.lockKey);
    for (const template of manifest.frameworks[framework].files) {
      const comparison = compareFile(rootDir, template.destination, template.contents, previous, Boolean(updateSnapshot));
      if ('ok' in comparison) return comparison;
      comparison.sourceSha256 = template.sourceSha256;
      files.push(comparison);
      if (comparison.operation !== 'unchanged') sourceChanges.push({ path: template.destination, operation: comparison.operation, contents: template.contents, expectedSha256: comparison.previousSha256 });
    }
  }

  const packageResult = readPackageJson(rootDir);
  if ('ok' in packageResult) return packageResult;
  const packageJson = structuredClone(packageResult.value);
  const packageDependencies = { ...((packageJson.dependencies && typeof packageJson.dependencies === 'object' && !Array.isArray(packageJson.dependencies)) ? packageJson.dependencies as Record<string, string> : {}) };
  const dependencyMap = new Map<string, RegistryDependency>();
  artifacts.forEach(({ manifest, framework }) => inferFrameworkDependencies(manifest, framework).forEach((dependency) => dependencyMap.set(dependency.name, dependency)));
  const dependencies: RegistryPlanDependency[] = [];
  for (const dependency of [...dependencyMap.values()].sort((left, right) => left.name.localeCompare(right.name))) {
    const current = packageDependencies[dependency.name];
    let operation: RegistryPlanDependency['operation'] = current ? 'present' : 'add';
    if (current && !dependencyCompatible(current, dependency.version)) {
      if (!updateSnapshot || !canAdvanceLockedDependency(current, dependency, lockfile, updatedKeys)) {
        return failure('UIFN_REGISTRY_DEPENDENCY_CONFLICT', `Dependency ${dependency.name}@${current} does not satisfy ${dependency.version}.`);
      }
      operation = 'update';
    }
    const resolvedVersion = operation === 'present' ? current : dependencyVersion(dependency);
    dependencies.push({ ...dependency, operation, resolvedVersion });
    if (operation !== 'present') packageDependencies[dependency.name] = resolvedVersion;
  }
  packageJson.dependencies = Object.fromEntries(Object.entries(packageDependencies).sort(([left], [right]) => left.localeCompare(right)));
  const advanced = dependencies.filter(dependency => dependency.operation === 'update');
  if (advanced.length) {
    const effective = npmDirectDependencies(packageJson);
    const shadowed = advanced.find(({ name, resolvedVersion }) => !effectiveRangeRequiresVersion(effective[name], resolvedVersion));
    if (shadowed) return failure('UIFN_REGISTRY_DEPENDENCY_CONFLICT', `Another dependency section pins ${shadowed.name} to ${String(effective[shadowed.name])}.`);
    const workspaceRoot = findNpmWorkspaceManifest(rootDir);
    if (workspaceRoot) {
      const overridden = workspaceOverrideConflict(workspaceRoot, packageJson, effective, advanced);
      if (overridden) return failure('UIFN_REGISTRY_DEPENDENCY_CONFLICT', `An npm workspace root override for ${overridden.name} conflicts with ${overridden.resolvedVersion}.`);
    } else {
      const overridden = newNpmOverrideConflict(packageJson.overrides, npmDirectDependencies(packageResult.value), effective);
      if (overridden) return failure('UIFN_REGISTRY_DEPENDENCY_CONFLICT', `An npm override for ${overridden} conflicts with the updated dependencies.`);
    }
  }
  const packageContents = `${JSON.stringify(packageJson, null, 2)}\n`;
  const packageNextSha256 = checksumContent(packageContents);
  const packagePreviousSha256 = packageResult.source === undefined ? undefined : checksumContent(packageResult.source);
  const packageComparison: RegistryPlanFile = packagePreviousSha256 === packageNextSha256
    ? { path: 'package.json', operation: 'unchanged', previousSha256: packagePreviousSha256, nextSha256: packageNextSha256 }
    : { path: 'package.json', operation: packagePreviousSha256 ? 'update' : 'create', previousSha256: packagePreviousSha256, nextSha256: packageNextSha256 };
  files.push(packageComparison);
  if (packageComparison.operation !== 'unchanged') sourceChanges.push({ path: 'package.json', operation: packageComparison.operation, contents: packageContents, expectedSha256: packagePreviousSha256 });

  const nextLock: UifnLockFile = {
    schemaVersion: 2,
    registry: 'https://uifn.dev/registry',
    catalogSha256: registry.trust.catalogSha256,
    signatureKeyId: registry.trust.keyId,
    items: { ...lockfile.items },
  };
  artifacts.forEach(({ manifest, framework }) => { nextLock.items[manifest.lockKey] = lockEntry(manifest, framework); });
  const metadata = [
    { path: '.uifn/registry.lock', contents: serializeLockFile(nextLock) },
    { path: '.uifn/selected-components.json', contents: serializeSelectedComponents(selectedFromLock(nextLock)) },
  ];
  for (const entry of metadata) {
    try { assertContainedPath(rootDir, entry.path); } catch (cause) { return failure(typeof cause === 'object' && cause && 'code' in cause ? String(cause.code) : 'UIFN_REGISTRY_PATH_ESCAPE', cause instanceof Error ? cause.message : String(cause)); }
    const absolute = path.join(rootDir, entry.path);
    const previousSha256 = entry.path === '.uifn/registry.lock' ? snapshot.sha256 : existsSync(absolute) ? checksumFile(rootDir, entry.path) : undefined;
    const nextSha256 = checksumContent(entry.contents);
    const comparison: RegistryPlanFile = previousSha256 === nextSha256
      ? { path: entry.path, operation: 'unchanged', previousSha256, nextSha256 }
      : { path: entry.path, operation: previousSha256 ? 'update' : 'create', previousSha256, nextSha256 };
    files.push(comparison);
    if (comparison.operation !== 'unchanged') sourceChanges.push({ path: entry.path, operation: comparison.operation, contents: entry.contents, expectedSha256: previousSha256 });
  }

  return { ok: true, plan: {
    schemaVersion: 1,
    rootDir,
    framework: planFramework,
    requested: requested.map(({ artifact }) => normalizeArtifact(artifact)),
    resolved: artifacts.map(({ manifest }) => manifest.slug),
    lockKeys: [...updatedKeys],
    files,
    dependencies,
    changes: sourceChanges,
    catalogSha256: registry.trust.catalogSha256,
    signatureKeyId: registry.trust.keyId,
    provenance: artifacts.map(({ manifest, framework }) => ({ lockKey: manifest.lockKey, definitionSha256: manifest.definitionSha256, generatorSha256: manifest.generatorSha256, templateSha256: manifest.frameworks[framework].templateSha256 })),
  } };
}
