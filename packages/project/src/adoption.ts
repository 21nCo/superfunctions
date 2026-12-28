import { join, resolve } from 'node:path';
import { classifySpec, type Dependency } from './deps.js';
import { readMetadataFile } from './files/metadata.js';
import { walkFiles } from './files/walk.js';
import { findNodeModulesPaths } from './packages/discover.js';
import { readSuperfunctionsField } from './packages/field.js';
import { loadSource } from './source/load.js';

// Fallbacks from the Superfunctions adoption scanner (21n/superfunctions-adoption v1.0.0).
const knownFns = new Set([
  'authfn', 'datafn', 'mcpfn', 'mdfn', 'sendfn', 'billfn', 'filefn', 'searchfn',
  'logfn', 'secfn', 'apifn', 'extfn', 'flowfn', 'mailfn', 'langfn', 'cachefn', 'catchfn',
  'watchfn', 'recfn', 'memoryfn', 'uifn', 'devfn', 'testfn', 'botfn', 'hostfn', 'clifn',
  'cmsfn', 'docsfn', 'probefn', 'userfn', 'plugfn', 'reviewfn',
]);
const knownInits = {
  authfn: 'authfn', dataFn: 'datafn', createFileFn: 'filefn', searchFn: 'searchfn',
  createSecFnServer: 'secfn', sendFn: 'sendfn', uiFn: 'uifn', plugFn: 'plugfn', hostFn: 'hostfn',
};
const packageName = /^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/;

function builtInFn(name: string): string | undefined {
  if (name === 'superfunctions' || knownFns.has(name)) return name;
  if (!name.startsWith('@') || !packageName.test(name)) return undefined;
  const [scope, pkg] = name.slice(1).split('/');
  if (scope === 'superfunctions') return pkg.startsWith('storage') ? 'filefn' : pkg;
  if (knownFns.has(scope)) return scope;
  return undefined;
}

export type AdoptionSource = 'adapter' | 'dependency' | 'libraries' | 'lint.adopt';

export interface AdoptionEntry {
  sources: AdoptionSource[];
  /** Patterns from scoped lint.adopt entries, relative to this scope's directory. */
  paths?: string[];
  /** Additional patterns from lint.scopes. A file must also match this set when present. */
  scopePaths?: string[];
}

export type AdoptionMap = Record<string, AdoptionEntry>;

export interface InferAdoptionOptions {
  cwd: string;
  config?: unknown;
  dependencies?: readonly Dependency[];
}

export interface AdoptionInference {
  adoption: AdoptionMap;
  libraryAnalysis: 'not-requested' | 'parsed' | 'typescript-unavailable';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Infer adoption from local declarations. Library calls are read as source when TypeScript is available. */
export async function inferAdoption({ cwd, config, dependencies = [] }: InferAdoptionOptions): Promise<AdoptionInference> {
  const cfg = record(config);
  const adoption = new Map<string, AdoptionEntry>();
  const inits = new Map(Object.entries(knownInits));
  const nodeModules = findNodeModulesPaths(cwd);
  const manifests = new Map<string, Awaited<ReturnType<typeof installedField>>>();
  const targets = new Map<string, string>();

  async function installedField(name: string) {
    if (!packageName.test(name)) return undefined;
    for (const dir of nodeModules) {
      const source = await readMetadataFile(join(dir, name, 'package.json'));
      if (source !== undefined) {
        try {
          return readSuperfunctionsField(JSON.parse(source));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return undefined;
        }
      }
    }
    return undefined;
  }

  async function register(name: string, registry: Map<string, string>) {
    const target = targets.get(name) ?? name;
    if (!manifests.has(name)) manifests.set(name, await installedField(name));
    const field = manifests.get(name);
    const fn = field
      ? nonemptyString(field.fn) ?? nonemptyString(field.namespace)
        ?? strings(field.libraryNames).map(nonemptyString).find(Boolean) ?? target
      : builtInFn(target);
    if (fn && typeof field?.initFunction === 'string') registry.set(field.initFunction, fn);
    return fn;
  }

  function add(fn: string, source: AdoptionSource) {
    let entry = adoption.get(fn);
    if (!entry) adoption.set(fn, entry = { sources: [] });
    if (!entry.sources.includes(source)) entry.sources.push(source);
    return entry;
  }

  if (record(cfg?.adapter)) add('db', 'adapter');
  for (const dependency of dependencies) {
    const spec = dependency.source.kind === 'catalog' && dependency.source.resolvedSpec
      ? classifySpec(dependency.source.resolvedSpec) : dependency.source;
    targets.set(dependency.name, spec.kind === 'alias' ? spec.packageName : dependency.name);
    const fn = await register(dependency.name, inits);
    if (fn) add(fn, 'dependency');
  }

  const libraries = strings(cfg?.libraries).map(file => resolve(cwd, file));
  const autoDiscover = record(cfg?.autoDiscover);
  const parser = libraries.length || autoDiscover || cfg?.autoDiscover === true ? await loadSource() : undefined;
  if (parser?.status === 'loaded') {
    const { findCalls, findImports, parseSourceFile } = parser.source;
    const discovered = autoDiscover || cfg?.autoDiscover === true ? await walkFiles(cwd, {
      patterns: Array.isArray(autoDiscover?.patterns) ? strings(autoDiscover.patterns) : undefined,
      exclude: Array.isArray(autoDiscover?.exclude) ? strings(autoDiscover.exclude) : undefined,
    }) : [];
    for (const library of new Set([...libraries, ...discovered])) {
      const text = await readMetadataFile(library);
      if (text === undefined) continue;
      const source = parseSourceFile(library, text);
      const fileInits = new Map(inits);
      for (const { specifier } of findImports(source)) {
        const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        if (packageName.test(name)) await register(name, fileInits);
      }
      for (const call of findCalls(source, name => fileInits.has(name))) {
        const fn = fileInits.get(call.expression.getText(source));
        if (fn) add(fn, 'libraries');
      }
    }
  }

  const lint = record(cfg?.lint);
  const declaredPaths = new Map<string, string[] | undefined>();
  for (const item of Array.isArray(lint?.adopt) ? lint.adopt : []) {
    const entry = record(item);
    const fn = typeof item === 'string' ? item : entry?.fn;
    if (typeof fn !== 'string' || !fn) continue;
    add(fn, 'lint.adopt');
    const paths = strings(entry?.paths);
    const previous = declaredPaths.get(fn);
    if (Array.isArray(entry?.paths) && (!declaredPaths.has(fn) || previous)) {
      declaredPaths.set(fn, [...new Set([...(previous ?? []), ...paths])]);
    } else {
      declaredPaths.set(fn, undefined);
    }
  }
  for (const [fn, paths] of declaredPaths) {
    if (paths) adoption.get(fn)!.paths = paths;
  }
  for (const [fn, paths] of Object.entries(record(lint?.scopes) ?? {})) {
    const entry = adoption.get(fn);
    if (entry && Array.isArray(paths)) {
      entry.scopePaths = strings(paths);
    }
  }
  for (const fn of Object.keys(record(lint?.decline) ?? {})) adoption.delete(fn);
  return {
    adoption: Object.fromEntries(adoption),
    libraryAnalysis: parser?.status === 'loaded' ? 'parsed' : parser?.status ?? 'not-requested',
  };
}
