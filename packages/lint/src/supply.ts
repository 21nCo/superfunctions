import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { classifySpec, findNodeModulesPaths, inferAdoption, type LintSeverity, type ProjectDependency } from '@superfunctions/project';
import { readProjectSourceFile } from '@superfunctions/project/files';
import { satisfies, type LintProject } from './pack.js';
import { contains } from './severity.js';

const PACKAGE = /^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/;
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

export interface SupplyFinding {
  rule: string;
  file: string;
  match: string;
  message: string;
  severity: LintSeverity;
  fn?: string;
}

interface Installed {
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

async function installedManifest(name: string, directories: string[]): Promise<Installed | undefined> {
  if (!PACKAGE.test(name)) return undefined;
  for (const directory of directories) {
    const root = await realpath(join(directory, name)).catch(() => undefined);
    if (!root) continue;
    const text = await readProjectSourceFile(join(root, 'package.json'), root);
    if (text === undefined) continue;
    try {
      return JSON.parse(text.replace(/^\uFEFF/, '')) as Installed;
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
  try {
    const [, ...parts] = VERSION.exec(version) ?? [];
    return !satisfies(parts.map(Number), range);
  } catch {
    // An unsupported range cannot prove a mismatch.
    return false;
  }
}

export async function checkSupply(project: LintProject, includeAdoptionNotes: boolean): Promise<SupplyFinding[]> {
  const findings: SupplyFinding[] = [];
  const versions = new Map<string, {
    fn: string; file: string; declared: Set<string>; installed: Set<string>;
  }>();
  if (project.localWorktreeLock) {
    findings.push({ rule: 'superfunctions/no-local-source', file: join(project.cwd, 'superfunctions.lock.json'),
      match: 'local-worktree', message: 'Replace the local-worktree lock with npm releases.', severity: 'error' });
  }
  const dependenciesByScope = new Map<string, Set<string>>();
  for (const scope of project.scopes) {
    const { cwd, dependencies } = scope;
    const file = join(cwd, 'package.json');
    const functions = new Set<string>();
    dependenciesByScope.set(cwd, functions);
    if (!dependencies.length) continue;

    const directories = findNodeModulesPaths(cwd);
    const manifests = new Map<string, Promise<Installed | undefined>>();
    function manifest(name: string) {
      let result = manifests.get(name);
      if (!result) {
        result = installedManifest(name, directories);
        manifests.set(name, result);
      }
      return result;
    }

    for (const dependency of dependencies) {
      // Resolve identity one declaration at a time, using the project package's
      // metadata and fallback mapping even when the lint policy declines a fn.
      const source = resolvedSource(dependency);
      const { adoption: identities } = await inferAdoption({ cwd, dependencies: [{ ...dependency, source }] });
      const fn = Object.keys(identities)[0];
      if (!fn) continue;
      functions.add(fn);
      const { name, section } = dependency;
      if (source.kind === 'local' || source.kind === 'git') {
        const spec = dependency.source.spec === source.spec ? source.spec : `${dependency.source.spec} → ${source.spec}`;
        findings.push({ rule: 'superfunctions/no-local-source', file, severity: 'error', fn,
          match: `${section}: ${name}@${spec}`, message: `Use an npm release for ${name} instead of ${spec}.` });
      }

      const target = source.kind === 'alias' ? source.packageName : name;
      const installed = await manifest(name);
      const declaredVersion = 'range' in source ? exactVersion(source.range) : undefined;
      const installedVersion = exactVersion(installed?.version);
      let record = versions.get(target);
      if (!record) {
        record = { fn, file, declared: new Set(), installed: new Set() };
        versions.set(target, record);
      }
      if (declaredVersion) record.declared.add(declaredVersion);
      if (installedVersion) record.installed.add(installedVersion);

      if (target.startsWith('@authfn/')) {
        const range = installed?.peerDependencies?.authfn ?? installed?.dependencies?.authfn;
        if (typeof range !== 'string') continue;
        const declaredCore = project.scopes.filter(parent => contains(parent.cwd, cwd))
          .sort((a, b) => b.cwd.length - a.cwd.length)
          .flatMap(parent => parent.dependencies).find(dependency => dependency.name === 'authfn');
        const coreSource = declaredCore && resolvedSource(declaredCore);
        const core = exactVersion((await manifest('authfn'))?.version)
          ?? (coreSource && 'range' in coreSource ? exactVersion(coreSource.range) : undefined);
        if (core && incompatible(core, range)) {
          findings.push({ rule: 'superfunctions/mixed-versions', file, fn, severity: 'error', match: `${target}@${range} vs authfn@${core}`,
            message: `${target} requires authfn ${range}, but this scope resolves authfn ${core}.` });
        }
      }
    }
  }

  for (const { cwd, configPath, adoption } of project.scopes) {
    for (const [fn, { sources }] of Object.entries(adoption)) {
      const file = join(cwd, 'package.json');
      if (includeAdoptionNotes && sources.length === 1 && sources[0] === 'dependency') {
        findings.push({ rule: 'superfunctions/adopted-by-dependency-only', file, match: fn, fn, severity: 'info',
          message: `Confirm ${fn} in lint.adopt or lint.decline. Adoption currently comes only from a dependency field or package name.` });
      }
      if (sources.some(source => source === 'lint.adopt' || source === 'libraries') &&
          ![...dependenciesByScope].some(([directory, functions]) => contains(directory, cwd) && functions.has(fn))) {
        findings.push({ rule: 'superfunctions/declared-not-installed', file: configPath ?? file, match: fn, fn, severity: 'error',
          message: `Add a dependency for ${fn} or remove its adoption declaration.` });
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
