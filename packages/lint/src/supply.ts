import { realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { classifySpec, findNodeModulesPaths, inferAdoption, readWorkspaces, type LintSeverity, type ProjectDependency } from '@superfunctions/project';
import { createFileMatcher, readProjectSourceFile } from '@superfunctions/project/files';
import { versionCore, type VersionLagCandidate } from './lag.js';
import { satisfies, type LintProject } from './pack.js';
import { contains, type createPolicy } from './severity.js';

const PACKAGE = /^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/;
const VERSION = /^v?(\d+\.\d+\.\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/;

export interface SupplyFinding {
  rule: string;
  file: string;
  match: string;
  message: string;
  severity: LintSeverity;
  fn?: string;
  severityResolved?: boolean;
}

type VersionFiles = Map<string, Set<string>>;
const SEVERITY_ORDER: LintSeverity[] = ['off', 'info', 'warn', 'error'];

function order(left: LintSeverity, right: LintSeverity) {
  return SEVERITY_ORDER.indexOf(left) - SEVERITY_ORDER.indexOf(right);
}

async function strongestMismatch(versions: VersionFiles, severityAt: (file: string) => Promise<LintSeverity>) {
  if (versions.size < 2) return undefined;
  const representatives = [];
  for (const files of versions.values()) {
    const candidates = await Promise.all([...files].map(async file => ({ file, severity: await severityAt(file) })));
    representatives.push(candidates.sort((a, b) => order(b.severity, a.severity))[0]);
  }
  // A mismatch is only as severe as the weaker of the two participating versions.
  return representatives.sort((a, b) => order(b.severity, a.severity))[1];
}

interface Installed {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optionalDependencies?: Record<string, string>;
}

async function installedManifest(name: string, directories: string[]) {
  if (!PACKAGE.test(name)) return undefined;
  for (const directory of directories) {
    const root = await realpath(join(directory, name)).catch(() => undefined);
    if (!root) continue;
    const text = await readProjectSourceFile(join(root, 'package.json'), root);
    if (text === undefined) continue;
    try {
      const manifest = JSON.parse(text.replace(/^\uFEFF/, '')) as Installed | null;
      return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? { root, manifest } : undefined;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    }
  }
  return undefined;
}

function resolvedSource({ source }: ProjectDependency) {
  return source.kind === 'catalog' && source.resolvedSpec ? classifySpec(source.resolvedSpec) : source;
}

async function regularProjectFile(file: string, root: string): Promise<boolean> {
  const path = await realpath(file).catch(() => undefined);
  return path !== undefined && contains(root, path) && (await stat(path).catch(() => undefined))?.isFile() === true;
}

async function hasPnpLoader(cwd: string): Promise<boolean> {
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (await regularProjectFile(join(directory, '.pnp.cjs'), directory) ||
        await regularProjectFile(join(directory, '.pnp.js'), directory)) {
      if (directory === cwd) return true;
      const workspaces = await readWorkspaces(directory).catch(() => undefined);
      const members = await Promise.all((workspaces?.directories ?? []).map(member => realpath(member).catch(() => undefined)));
      return members.includes(cwd);
    }
    if (dirname(directory) === directory) return false;
  }
}

function exactVersion(value: unknown): string | undefined {
  return typeof value === 'string' && VERSION.test(value) ? value.replace(/^v/, '').split('+', 1)[0] : undefined;
}

/** Use resolved versions from workspaces that did not declare an exact pin. */
function pinsWithResolutions(declared: VersionFiles, installed: VersionFiles): VersionFiles {
  const pinnedFiles = new Set([...declared.values()].flatMap(files => [...files]));
  const result = new Map(declared);
  for (const [version, files] of installed) {
    const unpinned = [...files].filter(file => !pinnedFiles.has(file));
    if (unpinned.length) result.set(version, new Set([...(result.get(version) ?? []), ...unpinned]));
  }
  return result;
}

function npmComparator(comparator: string): string {
  const [, operator, spec] = /^(\^|~|[<>]=?|=)?(.*)$/.exec(comparator)!;
  if (VERSION.test(spec) && versionCore(spec)) return (operator ?? '') + spec;
  if ((spec === '' && !operator) || /^[x*]$/i.test(spec)) return comparator;
  const partial = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*|[xX*]))?(?:\.[xX*])?$/.exec(spec);
  if (!partial) throw new Error('Unsupported npm comparator');

  // Expand partial lower bounds before comparing a prerelease to the stable boundary.
  if (operator !== '>' && operator !== '>=') return comparator;
  const major = Number(partial[1]);
  const hasMinor = /^\d+$/.test(partial[2] ?? '');
  const minor = hasMinor ? Number(partial[2]) : 0;
  const lower = operator === '>=' ? [major, minor, 0] : hasMinor ? [major, minor + 1, 0] : [major + 1, 0, 0];
  if (!lower.every(Number.isSafeInteger)) throw new Error('Unsupported npm comparator');
  return '>=' + lower.join('.');
}

/** An unsupported range provides no evidence about the installed version. */
function matchesRange(version: string, range: string, verifyNpm = false): boolean | undefined {
  const pin = range.replace(/^=\s*/, '');
  const exact = !verifyNpm || versionCore(pin) ? exactVersion(pin) : undefined;
  if (exact) return version === exact;
  const [, release, prerelease] = VERSION.exec(version)!;
  try {
    const branches = range.split('||').map(branch => {
      // Start hyphen ranges at a token boundary so a failed match cannot rescan a token's suffixes.
      const comparators = branch.trim().replace(/(^|\s)(\S+)\s+-\s+(\S+)/g, '$1>=$2 <=$3')
        .replace(/([<>=~^])\s+/g, '$1').split(/\s+/);
      return verifyNpm ? comparators.map(npmComparator) : comparators;
    });
    return branches.some(comparators => {
      let allowsPrerelease = !prerelease;
      const matches = comparators.map(comparator => {
        const [, operator, spec] = /^([<>=~^]*)(.*)$/.exec(comparator)!;
        const [, target, suffix] = VERSION.exec(spec) ?? [];
        if (target !== release || (!prerelease && !suffix)) return satisfies(release.split('.').map(Number), comparator);
        allowsPrerelease ||= suffix !== undefined;
        const order = comparePrerelease(prerelease, suffix);
        if (operator === '<') return order < 0;
        if (operator === '<=') return order <= 0;
        if (operator === '>') return order > 0;
        if (operator === '>=' || operator === '^' || operator === '~') return order >= 0;
        return order === 0;
      });
      return allowsPrerelease && matches.every(Boolean);
    });
  } catch {
    return undefined;
  }
}

function comparePrerelease(left?: string, right?: string): number {
  if (left === right) return 0;
  if (!left || !right) return left ? -1 : 1;
  const parts = right.split('.');
  const firstDifference = left.split('.').map((part, index) => {
    const other = parts[index];
    if (other === undefined) return 1;
    if (part === other) return 0;
    const numeric = /^\d+$/;
    const leftNumber = numeric.test(part);
    const rightNumber = numeric.test(other);
    if (leftNumber && rightNumber) return part.length - other.length || (part < other ? -1 : 1);
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1;
    return part < other ? -1 : 1;
  }).find(Boolean);
  return firstDifference ?? left.split('.').length - parts.length;
}

export const SUPPLY_RULES = {
  localSource: 'superfunctions/no-local-source',
  mixedVersions: 'superfunctions/mixed-versions',
  dependencyAdoption: 'superfunctions/adopted-by-dependency-only',
  declaredNotInstalled: 'superfunctions/declared-not-installed',
} as const;

export async function checkSupply(project: LintProject, includeAdoptionNotes: boolean,
  policy: Pick<ReturnType<typeof createPolicy>, 'hasAdoptionDecision' | 'forFile'>, physicalRoot: string,
  sourcePaths: () => Promise<string[]>) {
  const findings: SupplyFinding[] = [];
  const versionCandidates: VersionLagCandidate[] = [];
  const missingPackages = new Set<string>();
  const versions = new Map<string, {
    fn: string; declared: VersionFiles; installed: VersionFiles;
  }>();
  if (project.localWorktreeLock) {
    findings.push({ rule: SUPPLY_RULES.localSource, file: join(project.cwd, 'superfunctions.lock.json'),
      match: 'local-worktree', message: 'Replace the local-worktree lock with npm releases.', severity: 'error' });
  }
  const installedByScope = new Map<string, Set<string>>();
  const packagesByFunction = new Map<string, Set<ProjectDependency>>();
  const lookups = new Map<string, ReturnType<typeof installedManifest>>();
  const searchPaths = new Map<string, string[]>();
  const transitiveIdentities = new Map<string, Promise<string | undefined>>();
  function lookup(cwd: string, name: string) {
    const key = JSON.stringify([cwd, name]);
    let result = lookups.get(key);
    if (!result) {
      const directories = searchPaths.get(cwd) ?? findNodeModulesPaths(cwd);
      searchPaths.set(cwd, directories);
      result = installedManifest(name, directories);
      lookups.set(key, result);
    }
    return result;
  }

  async function resolveDependency(cwd: string, name: string, source: ProjectDependency['source'],
    required: boolean, checkRange: boolean) {
    const installed = await lookup(cwd, name);
    if (!required) return installed;
    const rawVersion = installed?.manifest.version;
    const version = versionCore(rawVersion) && exactVersion(rawVersion);
    const match = checkRange && 'range' in source ? matchesRange(version || '0.0.0', source.range, true) : undefined;
    if (!installed || (match !== undefined && (!version || !match))) missingPackages.add(name);
    return installed;
  }

  function recordVersion(name: string, fn: string, file: string, kind: 'declared' | 'installed', version?: string) {
    if (!version) return;
    let record = versions.get(name);
    if (!record) {
      record = { fn, declared: new Map(), installed: new Map() };
      versions.set(name, record);
    }
    const files = record[kind].get(version) ?? new Set<string>();
    files.add(file);
    record[kind].set(version, files);
  }

  const visited = new Map<string, Set<string>>();
  const pending: { root: string; manifest: Installed; name: string; cwd: string }[] = [];
  function visit(installed: NonNullable<Awaited<ReturnType<typeof lookup>>>, name: string, cwd: string) {
    const scopes = visited.get(installed.root) ?? new Set<string>();
    if (scopes.has(cwd)) return;
    scopes.add(cwd);
    visited.set(installed.root, scopes);
    const installedName = installed.manifest.name;
    pending.push({ ...installed, name: typeof installedName === 'string' ? installedName : name, cwd });
  }
  const mixedRule = SUPPLY_RULES.mixedVersions;
  const scopes = [...project.scopes].sort((a, b) => b.cwd.length - a.cwd.length);
  // Like loadProject, only pnpm workspace members use alternate manifests.
  const pnpmMembers = project.workspaces?.directories.length &&
    await regularProjectFile(join(project.cwd, 'pnpm-workspace.yaml'), physicalRoot)
    ? new Set(project.workspaces.directories) : new Set<string>();
  const manifestFiles = new Map<string, string>();
  for (const { cwd } of scopes) {
    const names = pnpmMembers.has(cwd) ? ['package.json', 'package.json5', 'package.yaml'] : ['package.json'];
    for (const name of names) {
      const file = join(cwd, name);
      if (await regularProjectFile(file, physicalRoot)) {
        manifestFiles.set(cwd, file);
        break;
      }
    }
  }
  const manifestAt = (cwd: string) => manifestFiles.get(cwd) ?? join(cwd, 'package.json');
  const workspaceDirectories = new Set(project.workspaces?.directories);
  const packageScopes = scopes.filter(({ cwd, dependencies }) =>
    manifestFiles.has(cwd) || workspaceDirectories.has(cwd) || dependencies.length > 0);
  for (const scope of project.scopes) {
    const { cwd, dependencies } = scope;
    const file = manifestAt(cwd);
    const functions = new Set<string>();
    installedByScope.set(cwd, functions);
    const optionalNames = new Set(dependencies.filter(({ section }) => section === 'optionalDependencies').map(({ name }) => name));

    for (const dependency of dependencies) {
      // Resolve identity one declaration at a time, using the project package's
      // metadata and fallback mapping even when the lint policy declines a fn.
      const source = resolvedSource(dependency);
      const { name, section, optionalPeer } = dependency;
      const optional = Boolean(optionalPeer) || (section !== 'devDependencies' && section !== 'peerDependencies' && optionalNames.has(name));
      const installed = await resolveDependency(cwd, name, source, !optional, section !== 'peerDependencies');
      const target = source.kind === 'alias' ? source.packageName : name;
      if (installed) visit(installed, target, cwd);
      const { adoption: identities } = await inferAdoption({ cwd, dependencies: [{ ...dependency, source }] });
      const fn = Object.keys(identities)[0];
      if (!fn) continue;
      const declarations = packagesByFunction.get(fn) ?? new Set<ProjectDependency>();
      declarations.add(dependency);
      packagesByFunction.set(fn, declarations);
      if (installed) functions.add(fn);
      if (source.kind === 'local' || source.kind === 'git') {
        const spec = dependency.source.spec === source.spec ? source.spec : `${dependency.source.spec} → ${source.spec}`;
        findings.push({ rule: SUPPLY_RULES.localSource, file, severity: 'error', fn,
          match: `${section}: ${name}@${spec}`, message: `Use an npm release for ${name} instead of ${spec}.` });
      }

      const declaredVersion = 'range' in source ? exactVersion(source.range.replace(/^=\s*/, '')) : undefined;
      const installedVersion = exactVersion(installed?.manifest.version);
      recordVersion(target, fn, file, 'declared', declaredVersion);
      recordVersion(target, fn, file, 'installed', installedVersion);
      if (source.kind === 'npm' || source.kind === 'alias') {
        const pin = source.range.replace(/^=\s*/, '');
        const version = versionCore(pin) ? declaredVersion
          : installedVersion && versionCore(installed?.manifest.version) && installed?.manifest.name === target &&
            matchesRange(installedVersion, source.range, true) === true ? installedVersion : undefined;
        versionCandidates.push({ name: target, fn, file, version });
      } else if (source.kind === 'catalog') {
        versionCandidates.push({ name: target, fn, file });
      }
    }
  }

  for (let index = 0; index < pending.length; index++) {
    const { root, manifest, name: packageName, cwd } = pending[index];
    const file = manifestAt(cwd);
    const range = manifest.peerDependencies?.authfn ?? manifest.dependencies?.authfn;
    if (packageName.startsWith('@authfn/') && typeof range === 'string') {
      const declaredCore = scopes.filter(parent => contains(parent.cwd, cwd))
        .flatMap(parent => parent.dependencies).find(dependency => dependency.name === 'authfn');
      const coreSource = declaredCore && resolvedSource(declaredCore);
      const core = exactVersion((await lookup(root, 'authfn'))?.manifest.version)
        ?? (coreSource && 'range' in coreSource ? exactVersion(coreSource.range) : undefined);
      if (core && matchesRange(core, range) === false) {
        findings.push({ rule: mixedRule, file, fn: 'authfn', severity: 'error', match: `${packageName}@${range} vs authfn@${core}`,
          message: `${packageName} requires authfn ${range}, but this scope resolves authfn ${core}.` });
      }
    }
    const edges = { ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const [name, spec] of Object.entries(edges)) {
      if (typeof spec !== 'string') continue;
      const source = classifySpec(spec);
      const optionalDependency = Object.hasOwn(manifest.optionalDependencies ?? {}, name);
      const requiredPeer = Object.hasOwn(manifest.peerDependencies ?? {}, name) &&
        manifest.peerDependenciesMeta?.[name]?.optional !== true;
      const checkRange = !optionalDependency && Object.hasOwn(manifest.dependencies ?? {}, name);
      const installed = await resolveDependency(root, name, source, checkRange || requiredPeer, checkRange);
      if (!installed) continue;
      const target = source.kind === 'alias' ? source.packageName : name;
      visit(installed, target, cwd);
      const version = exactVersion(installed.manifest.version);
      const key = JSON.stringify([root, name]);
      let identity = transitiveIdentities.get(key);
      if (!identity) {
        identity = inferAdoption({ cwd: root, dependencies: [{ name, section: 'dependencies', source }] })
          .then(({ adoption }) => Object.keys(adoption)[0]);
        transitiveIdentities.set(key, identity);
      }
      const fn = await identity;
      const installedName = installed.manifest.name;
      if (fn) recordVersion(typeof installedName === 'string' ? installedName : target, fn, file, 'installed', version);
    }
  }

  const libraryScopes = project.scopes.filter(({ adoption }) =>
    Object.values(adoption).some(({ sources }) => sources.includes('libraries')));
  const missingLibraries = new Map<string, Set<string>>();
  if (libraryScopes.length) {
    const directories = await Promise.all(scopes.map(async ({ cwd, dependencies }) => {
      const directory = await realpath(cwd).catch(() => undefined);
      if (!directory || !contains(physicalRoot, directory)) return undefined;
      if (!manifestFiles.has(cwd) && !pnpmMembers.has(cwd) && dependencies.length === 0) return undefined;
      return { directory, dependencies };
    }));
    const owners = directories.filter(owner => owner !== undefined)
      .sort((a, b) => b.directory.length - a.directory.length);
    const dependenciesAt = (directory: string) =>
      owners.find(owner => contains(owner.directory, directory))?.dependencies;
    for (const { cwd, config, dependencies } of libraryScopes) {
      const initializers: { fn: string; packageName: string; directory: string }[] = [];
      await inferAdoption({ cwd, config, dependencies, physicalRoot, dependenciesAt,
        onLibraryInitializer: initializer => initializers.push(initializer),
      });
      const unresolved = await Promise.all(initializers.map(async ({ fn, packageName, directory }) =>
        await lookup(directory, packageName) ? [] : [fn]));
      missingLibraries.set(cwd, new Set(unresolved.flat()));
    }
  }

  async function missingExplicitInstall(cwd: string, fn: string, paths?: string[], scopePaths?: string[]) {
    if (!paths && !scopePaths) {
      return ![...installedByScope].some(([directory, functions]) =>
        functions.has(fn) && (contains(directory, cwd) || contains(cwd, directory)));
    }

    const matchers = [paths, scopePaths].filter(patterns => patterns !== undefined)
      .map(patterns => createFileMatcher(cwd, patterns));
    const directories = new Set<string>();
    // The deepest possible workspace owns a path unless an actual matched file belongs to its parent.
    for (const { cwd: directory } of packageScopes) {
      if (matchers.every(matches => matches(directory, { directory: true })) &&
          ![...directories].some(child => contains(directory, child))) directories.add(directory);
    }
    for (const file of await sourcePaths()) {
      if (matchers.every(matches => matches(file))) {
        directories.add(packageScopes.find(scope => contains(scope.cwd, file))?.cwd ?? cwd);
      }
    }
    if (directories.size === 0) directories.add(cwd);
    const packages = packagesByFunction.get(fn) ?? [];
    for (const directory of directories) {
      if (installedByScope.get(directory)?.has(fn)) continue;
      let available = false;
      for (const dependency of packages) {
        if (!await lookup(directory, dependency.name)) continue;
        const { adoption } = await inferAdoption({ cwd: directory, dependencies: [dependency] });
        if (Object.hasOwn(adoption, fn)) {
          available = true;
          break;
        }
      }
      if (!available) return true;
    }
    return false;
  }

  // A Plug'n'Play installation can resolve packages without node_modules.
  const pnp = await hasPnpLoader(physicalRoot);
  for (const { cwd, configPath, adoption } of project.scopes) {
    const file = manifestAt(cwd);
    for (const [fn, { sources, paths, scopePaths }] of Object.entries(adoption)) {
      if (includeAdoptionNotes && sources.length === 1 && sources[0] === 'dependency' && !policy.hasAdoptionDecision(cwd, fn)) {
        findings.push({ rule: SUPPLY_RULES.dependencyAdoption, file, match: fn, fn, severity: 'info',
          message: `Confirm ${fn} in lint.adopt or lint.decline. Adoption currently comes only from a dependency field or package name.` });
      }
      const explicit = sources.includes('lint.adopt');
      const missingExplicit = explicit && await missingExplicitInstall(cwd, fn, paths, scopePaths);
      if (missingExplicit || missingLibraries.get(cwd)?.has(fn)) {
        findings.push({ rule: SUPPLY_RULES.declaredNotInstalled, file: configPath ?? file, match: fn, fn,
          severity: pnp ? 'info' : 'error',
          message: pnp ? `Verify that Yarn Plug'n'Play can resolve a dependency for ${fn}.`
            : `Install a dependency for ${fn} or remove its adoption declaration.` });
      }
    }
  }

  for (const [name, { fn, declared, installed }] of versions) {
    // A stale installation of a single declared version is a different
    // problem from a repository using two versions of the same package.
    const severityAt = async (file: string) => policy.forFile(file)(mixedRule, fn, 'error') ?? 'error';
    const observations = [declared, installed, pinsWithResolutions(declared, installed)].filter(evidence => evidence.size > 1);
    const contributors = await Promise.all(observations.map(evidence => strongestMismatch(evidence, severityAt)));
    const match = contributors.filter(candidate => candidate !== undefined).sort((a, b) => order(b.severity, a.severity))[0];
    if (!match) continue;
    const mixed = new Set(observations.flatMap(evidence => [...evidence.keys()]));
    const list = [...mixed].sort().join(', ');
    findings.push({ rule: mixedRule, ...match, fn, severityResolved: true, match: `${name}: ${list}`,
      message: `Align ${name} versions across the project (${list}).` });
  }
  return { findings, versionCandidates, missingPackages };
}
