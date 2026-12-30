import { resolve } from 'node:path';
import { satisfies, validRange } from 'semver';
import { findMetadataRoot, readRootDeclaration } from './files/metadata.js';
import { resolveCatalogSpec, type Catalogs } from './workspaces.js';

export type DependencySpec = { spec: string } & (
  | { kind: 'npm'; range: string }
  | { kind: 'workspace'; reference: string }
  | { kind: 'catalog'; catalog: string; resolvedSpec?: string }
  | { kind: 'alias'; packageName: string; range: string }
  | { kind: 'local' | 'git' | 'unknown' }
);

/** A tag or other non-range spec has no version constraint to verify. */
export function satisfiesNpmRange(version: unknown, range: string): boolean | undefined {
  return validRange(range) === null ? undefined : typeof version === 'string' && satisfies(version, range);
}

function isHttpGitRepository(spec: string): boolean {
  if (!URL.canParse(spec)) return false;
  const { hostname, pathname } = new URL(spec);
  const host = hostname.replace(/^www\./, '');
  const path = pathname.replace(/(?<!\/)\/+$/, '');
  const parts = path.slice(1).split('/');
  if (host === 'git.sr.ht') return Boolean(parts[0] && parts[1] && parts[2] !== 'archive');
  if (/\.git$/i.test(path)) return true;
  if (parts.some((part) => !part)) return false;
  switch (host) {
    case 'github.com': return parts.length === 2 || (parts.length >= 4 && parts[2] === 'tree');
    case 'bitbucket.org': return parts.length >= 2 && !['get', 'downloads'].includes(parts[2]);
    case 'gitlab.com': return parts.length >= 2 && !parts.includes('-');
    case 'gist.github.com': return parts.length <= 2;
    default: return false;
  }
}

/** Classify a declared spec without contacting a registry or evaluating it. */
export function classifySpec(raw: string): DependencySpec {
  const spec = raw.trim();
  if (spec.startsWith('workspace:')) return { kind: 'workspace', spec, reference: spec.slice('workspace:'.length) };
  if (spec.startsWith('catalog:')) return { kind: 'catalog', spec, catalog: spec.slice('catalog:'.length) || 'default' };
  if (spec.startsWith('npm:')) {
    const range = spec.slice('npm:'.length);
    // Yarn's npm protocol also qualifies a range for the existing package name.
    if (/^(?:[~^<>=*]|v?(?:\d+|x)(?:\.(?:\d+|x|\*)){0,2}(?:[-+][\w.+-]+)?(?:\s|\|\||$))/i.test(range)) {
      return { kind: 'npm', spec, range };
    }
    const target = /^((?:@[\w.-]+\/)?[\w.-]+)(?:@(.+))?$/.exec(range);
    return target ? { kind: 'alias', spec, packageName: target[1], range: target[2] ?? '*' } : { kind: 'unknown', spec };
  }
  if (/^(?:file:|link:|portal:|\.|[\\/]|[a-z]:[\\/]|~[\\/])/i.test(spec)) return { kind: 'local', spec };
  if (/^(?:git\+|git:|github:|gitlab:|bitbucket:|gist:|sourcehut:|ssh:|[^@\s:/]+@[^:\s/]+:)/i.test(spec)) return { kind: 'git', spec };
  const archive = /\.(?:tgz|tar(?:\.gz)?)$/i.test(spec.split(/[?#]/, 1)[0]);
  if (/^https?:\/\//i.test(spec)) return { kind: !archive && isHttpGitRepository(spec) ? 'git' : 'local', spec };
  if (/^[a-z][\w+.-]*:/i.test(spec) || spec.startsWith('@')) return { kind: 'unknown', spec };
  if (archive) return { kind: 'local', spec };
  if (/^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(spec)) return { kind: 'git', spec };
  if (spec.includes('/') || spec.includes('\\')) return { kind: 'local', spec };
  if (spec.includes(':')) return { kind: 'unknown', spec };
  return { kind: 'npm', spec, range: spec || '*' };
}

/** @internal Shared with the workspace scanner when reading pnpm member manifests. */
export const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
export type DependencySection = typeof dependencySections[number];

export interface Dependency {
  name: string;
  section: DependencySection;
  source: DependencySpec;
  optionalPeer?: true;
}

/** Keep each declaration, including names that occur in more than one section. */
export function readDependencies(manifest: Partial<Record<DependencySection, unknown>> & {
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}, catalogs: Catalogs = {}): Dependency[] {
  const dependencies: Dependency[] = [];
  for (const section of dependencySections) {
    const declarations = manifest[section];
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) continue;
    for (const [name, spec] of Object.entries(declarations)) {
      if (typeof spec !== 'string') continue;
      const source = classifySpec(spec);
      if (source.kind === 'catalog') {
        source.resolvedSpec = resolveCatalogSpec(catalogs, source.catalog, name, source.spec === 'catalog:');
      }
      const optionalPeer = section === 'peerDependencies' && manifest.peerDependenciesMeta?.[name]?.optional === true;
      dependencies.push({ name, section, source, ...(optionalPeer && { optionalPeer }) });
    }
  }
  return dependencies;
}

export interface LocalWorktreeLock {
  mode: 'local-worktree';
  branch?: string;
}

export async function readLocalWorktreeLock(cwd: string): Promise<LocalWorktreeLock | undefined> {
  const root = resolve(cwd);
  const physicalRoot = await findMetadataRoot(root);
  return physicalRoot === undefined ? undefined : readProjectWorktreeLock(root, physicalRoot);
}

/** @internal Use the same canonical boundary as the rest of the project scan. */
export async function readProjectWorktreeLock(root: string, physicalRoot: string): Promise<LocalWorktreeLock | undefined> {
  const source = await readRootDeclaration(root, physicalRoot, 'superfunctions.lock.json');
  if (source === undefined) return undefined;
  try {
    const lock = JSON.parse(source);
    if (lock?.mode === 'local-worktree') {
      return { mode: 'local-worktree', ...(typeof lock.branch === 'string' && { branch: lock.branch }) };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}
