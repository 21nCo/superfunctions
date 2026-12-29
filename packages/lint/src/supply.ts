import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { classifySpec, findNodeModulesPaths, inferAdoption, type LintSeverity, type ProjectDependency } from '@superfunctions/project';
import { readProjectSourceFile } from '@superfunctions/project/files';
import { satisfies, type LintProject } from './pack.js';
import { contains } from './severity.js';

const PACKAGE = /^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/;
const VERSION = /^v?(\d+\.\d+\.\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/;

export interface SupplyFinding {
  rule: string;
  file: string;
  match: string;
  message: string;
  severity: LintSeverity;
  fn?: string;
}

interface Installed {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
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

function exactVersion(value: unknown): string | undefined {
  return typeof value === 'string' && VERSION.test(value) ? value.replace(/^v/, '').split('+', 1)[0] : undefined;
}

function incompatible(version: string, range: string): boolean {
  const exact = exactVersion(range.replace(/^=\s*/, ''));
  if (exact) return version !== exact;
  const [, release, prerelease] = VERSION.exec(version)!;
  try {
    return !range.split('||').some(branch => {
      const comparators = branch.trim().replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
        .replace(/([<>=~^]+)\s+/g, '$1').split(/\s+/);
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
    // An unsupported range cannot prove a mismatch.
    return false;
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

export async function checkSupply(project: LintProject, includeAdoptionNotes: boolean,
  hasAdoptionDecision: (cwd: string, fn: string) => boolean): Promise<SupplyFinding[]> {
  const findings: SupplyFinding[] = [];
  const versions = new Map<string, {
    fn: string; file: string; declared: Set<string>; installed: Set<string>;
  }>();
  if (project.localWorktreeLock) {
    findings.push({ rule: 'superfunctions/no-local-source', file: join(project.cwd, 'superfunctions.lock.json'),
      match: 'local-worktree', message: 'Replace the local-worktree lock with npm releases.', severity: 'error' });
  }
  const installedByScope = new Map<string, Set<string>>();
  const lookups = new Map<string, ReturnType<typeof installedManifest>>();
  const searchPaths = new Map<string, string[]>();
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

  function recordVersion(name: string, fn: string, file: string, declared?: string, installed?: string) {
    let record = versions.get(name);
    if (!record) {
      record = { fn, file, declared: new Set(), installed: new Set() };
      versions.set(name, record);
    }
    if (declared) record.declared.add(declared);
    if (installed) record.installed.add(installed);
  }

  const visited = new Set<string>();
  const pending: { root: string; manifest: Installed; file: string }[] = [];
  function visit(installed: NonNullable<Awaited<ReturnType<typeof lookup>>>, file: string) {
    if (visited.has(installed.root)) return;
    visited.add(installed.root);
    pending.push({ ...installed, file });
  }
  for (const scope of project.scopes) {
    const { cwd, dependencies } = scope;
    const file = join(cwd, 'package.json');
    const functions = new Set<string>();
    installedByScope.set(cwd, functions);

    for (const dependency of dependencies) {
      // Resolve identity one declaration at a time, using the project package's
      // metadata and fallback mapping even when the lint policy declines a fn.
      const source = resolvedSource(dependency);
      const { name, section } = dependency;
      const installed = await lookup(cwd, name);
      if (installed) visit(installed, file);
      const { adoption: identities } = await inferAdoption({ cwd, dependencies: [{ ...dependency, source }] });
      const fn = Object.keys(identities)[0];
      if (!fn) continue;
      if (installed) functions.add(fn);
      if (source.kind === 'local' || source.kind === 'git') {
        const spec = dependency.source.spec === source.spec ? source.spec : `${dependency.source.spec} → ${source.spec}`;
        findings.push({ rule: 'superfunctions/no-local-source', file, severity: 'error', fn,
          match: `${section}: ${name}@${spec}`, message: `Use an npm release for ${name} instead of ${spec}.` });
      }

      const target = source.kind === 'alias' ? source.packageName : name;
      const declaredVersion = 'range' in source ? exactVersion(source.range) : undefined;
      recordVersion(target, fn, file, declaredVersion, exactVersion(installed?.manifest.version));

      if (installed && target.startsWith('@authfn/')) {
        const range = installed.manifest.peerDependencies?.authfn ?? installed.manifest.dependencies?.authfn;
        if (typeof range !== 'string') continue;
        const declaredCore = project.scopes.filter(parent => contains(parent.cwd, cwd))
          .sort((a, b) => b.cwd.length - a.cwd.length)
          .flatMap(parent => parent.dependencies).find(dependency => dependency.name === 'authfn');
        const coreSource = declaredCore && resolvedSource(declaredCore);
        const core = exactVersion((await lookup(installed.root, 'authfn'))?.manifest.version)
          ?? (coreSource && 'range' in coreSource ? exactVersion(coreSource.range) : undefined);
        if (core && incompatible(core, range)) {
          findings.push({ rule: 'superfunctions/mixed-versions', file, fn, severity: 'error', match: `${target}@${range} vs authfn@${core}`,
            message: `${target} requires authfn ${range}, but this scope resolves authfn ${core}.` });
        }
      }
    }
  }

  for (let index = 0; index < pending.length; index++) {
    const { root, manifest, file } = pending[index];
    const edges = { ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const [name, spec] of Object.entries(edges)) {
      if (typeof spec !== 'string') continue;
      const installed = await lookup(root, name);
      if (!installed) continue;
      visit(installed, file);
      const source = classifySpec(spec);
      const target = installed.manifest.name ?? (source.kind === 'alias' ? source.packageName : name);
      const version = exactVersion(installed.manifest.version);
      if (!version || typeof target !== 'string') continue;
      const { adoption } = await inferAdoption({ cwd: root, dependencies: [{ name, section: 'dependencies', source }] });
      const fn = Object.keys(adoption)[0];
      if (fn) recordVersion(target, fn, file, undefined, version);
    }
  }

  const scopes = [...project.scopes].sort((a, b) => b.cwd.length - a.cwd.length);
  const ownerOf = (path: string) => scopes.find(({ cwd }) => contains(cwd, path));
  for (const { cwd, configPath, adoption, config } of project.scopes) {
    const file = join(cwd, 'package.json');
    const libraries = config && typeof config === 'object' && 'libraries' in config && Array.isArray(config.libraries)
      ? config.libraries.filter((path): path is string => typeof path === 'string') : [];
    const libraryOwners = new Map<string, string[]>();
    for (const library of libraries) {
      const directory = dirname(resolve(cwd, library));
      if (!contains(project.cwd, directory)) continue;
      const { adoption } = await inferAdoption({ cwd, config: { libraries: [library] },
        dependenciesAt: directory => ownerOf(directory)?.dependencies });
      for (const fn of Object.keys(adoption)) {
        libraryOwners.set(fn, [...(libraryOwners.get(fn) ?? []), directory]);
      }
    }
    for (const [fn, { sources }] of Object.entries(adoption)) {
      if (includeAdoptionNotes && sources.length === 1 && sources[0] === 'dependency' && !hasAdoptionDecision(cwd, fn)) {
        findings.push({ rule: 'superfunctions/adopted-by-dependency-only', file, match: fn, fn, severity: 'info',
          message: `Confirm ${fn} in lint.adopt or lint.decline. Adoption currently comes only from a dependency field or package name.` });
      }
      const installedAt = (path: string, includeMembers: boolean) => [...installedByScope].some(([directory, functions]) =>
        functions.has(fn) && (contains(directory, path) || (includeMembers && contains(path, directory))));
      const missingExplicit = sources.includes('lint.adopt') && !installedAt(cwd, true);
      const owners = libraryOwners.get(fn);
      const missingLibrary = sources.includes('libraries') &&
        (owners ? owners.some(owner => !installedAt(owner, false)) : !installedAt(cwd, true));
      if (missingExplicit || missingLibrary) {
        findings.push({ rule: 'superfunctions/declared-not-installed', file: configPath ?? file, match: fn, fn, severity: 'error',
          message: `Install a dependency for ${fn} or remove its adoption declaration.` });
      }
    }
  }

  for (const [name, { fn, file, declared, installed }] of versions) {
    // A stale installation of a single declared version is a different
    // problem from a repository using two versions of the same package.
    const mixed = new Set([...(declared.size > 1 ? declared : []), ...(installed.size > 1 ? installed : [])]);
    if (!mixed.size) continue;
    const list = [...mixed].sort().join(', ');
    findings.push({ rule: 'superfunctions/mixed-versions', file, fn, severity: 'error', match: `${name}: ${list}`,
      message: `Align ${name} versions across the project (${list}).` });
  }
  return findings;
}
