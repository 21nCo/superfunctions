import { dirname, join, resolve } from 'node:path';
import { classifySpec, type Dependency } from './deps.js';
import { findMetadataRoot, readMetadataFile } from './files/metadata.js';
import { walkFiles } from './files/walk.js';
import { findNodeModulesPaths } from './packages/discover.js';
import { readSuperfunctionsField } from './packages/field.js';
import { loadSource } from './source/load.js';

// Fallbacks from the Superfunctions adoption scanner (21n/superfunctions-adoption v1.0.0).
const knownFns = new Set([
  'authfn', 'datafn', 'mcpfn', 'mdfn', 'sendfn', 'billfn', 'filefn', 'searchfn',
  'logfn', 'secfn', 'apifn', 'extfn', 'flowfn', 'mailfn', 'langfn', 'cachefn', 'catchfn',
  'watchfn', 'recfn', 'memoryfn', 'uifn', 'devfn', 'testfn', 'botfn', 'hostfn', 'clifn',
  'cmsfn', 'docsfn', 'probefn', 'userfn', 'plugfn', 'reviewfn', 'iconfn',
]);
const knownInits = new Map(Object.entries({
  authfn: ['authfn'], datafn: ['dataFn', 'datafn', 'createDatafnServer'], filefn: ['createFileFn', 'filefn'],
  mcpfn: ['defineMcpFnServer', 'createMcpFnServer'], billfn: ['createBillFn'],
  memoryfn: ['memoryfn'], langfn: ['langfn'],
  searchfn: ['searchFn', 'createSearchFnServer'], mailfn: ['createMailFnCloudflareHandlers'],
  mdfn: ['createMdfnServer'], watchfn: ['createWatch'],
  secfn: ['createSecFnServer', 'secfn'], sendfn: ['sendFn', 'sendfn', 'createSendFn'],
  uifn: ['uiFn'], plugfn: ['plugFn'], hostfn: ['hostFn'], iconfn: ['iconFn'],
}));
const packageName = /^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/;

function builtInFn(name: string): string | undefined {
  if (name === 'superfunctions' || knownFns.has(name)) return name;
  if (!name.startsWith('@') || !packageName.test(name)) return undefined;
  const [scope, pkg] = name.slice(1).split('/');
  if (scope === 'superfunctions') {
    if (pkg.startsWith('storage')) return 'filefn';
    const [prefix] = pkg.split('-', 1);
    return knownFns.has(prefix) ? prefix : pkg;
  }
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

interface LibraryInitializer {
  fn: string;
  packageName: string;
  directory: string;
}

export interface InferAdoptionOptions {
  cwd: string;
  config?: unknown;
  dependencies?: readonly Dependency[];
  physicalRoot?: string;
  dependenciesAt?: (directory: string) => readonly Dependency[] | undefined;
  /** Report each recognized initializer with its import name and physical importing directory. */
  onLibraryInitializer?: (initializer: LibraryInitializer) => void;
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
export async function inferAdoption({
  cwd, config, dependencies = [], physicalRoot, dependenciesAt, onLibraryInitializer,
}: InferAdoptionOptions): Promise<AdoptionInference> {
  const cfg = record(config);
  const adoption = new Map<string, AdoptionEntry>();
  const resolutionContexts = new Map<string, {
    nodeModules: string[];
    manifests: Map<string, Awaited<ReturnType<typeof installedManifest>>>;
  }>();
  const targetEntry = ({ name, source }: Dependency): [string, string] => {
    const spec = source.kind === 'catalog' && source.resolvedSpec ? classifySpec(source.resolvedSpec) : source;
    return [name, spec.kind === 'alias' ? spec.packageName : name];
  };
  const targets = new Map(dependencies.map(targetEntry));

  async function installedManifest(name: string, nodeModules: readonly string[]) {
    if (!packageName.test(name)) return undefined;
    for (const dir of nodeModules) {
      // Trust ordinary node_modules lookup, including hoisted and linked installs outside the project, for name and superfunctions only.
      const source = await readMetadataFile(join(dir, name, 'package.json'));
      if (source !== undefined) {
        try {
          const manifest: unknown = JSON.parse(source);
          const installedName = nonemptyString(record(manifest)?.name);
          return {
            packageName: installedName && packageName.test(installedName) ? installedName : undefined,
            field: readSuperfunctionsField(manifest),
          };
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return undefined;
        }
      }
    }
    return undefined;
  }

  async function describePackage(name: string, importingDirectory?: string, declaredTargets?: Map<string, string>) {
    const directory = importingDirectory ?? cwd;
    let context = resolutionContexts.get(directory);
    if (!context) {
      context = { nodeModules: findNodeModulesPaths(directory), manifests: new Map() };
      resolutionContexts.set(directory, context);
    }
    const { nodeModules, manifests } = context;
    if (!manifests.has(name)) manifests.set(name, await installedManifest(name, nodeModules));
    const manifest = manifests.get(name);
    const target = (importingDirectory === undefined ? undefined : manifest?.packageName)
      ?? declaredTargets?.get(name) ?? targets.get(name) ?? name;
    const field = manifest?.field;
    const builtIn = builtInFn(target);
    const initFunction = nonemptyString(field?.initFunction);
    const fn = nonemptyString(field?.fn) ?? nonemptyString(record(field?.fn)?.name) ?? nonemptyString(field?.namespace)
      ?? strings(field?.libraryNames).map(nonemptyString).find(Boolean) ?? builtIn ?? (initFunction ? target : undefined);
    return { fn, builtIn, initFunction };
  }

  function add(fn: string, source: AdoptionSource) {
    let entry = adoption.get(fn);
    if (!entry) adoption.set(fn, entry = { sources: [] });
    if (!entry.sources.includes(source)) entry.sources.push(source);
    return entry;
  }

  if (record(cfg?.adapter)) add('db', 'adapter');
  for (const name of targets.keys()) {
    const { fn } = await describePackage(name);
    if (fn) add(fn, 'dependency');
  }

  const libraries = strings(cfg?.libraries).map(file => resolve(cwd, file));
  const autoDiscover = record(cfg?.autoDiscover);
  const parser = libraries.length || autoDiscover || cfg?.autoDiscover === true ? await loadSource() : undefined;
  const root = parser?.status === 'loaded' ? physicalRoot ?? await findMetadataRoot(cwd) : undefined;
  if (parser?.status === 'loaded' && root !== undefined) {
    const { findImportedCalls, parseSourceFile } = parser.source;
    const selected = libraries.length || !(autoDiscover || cfg?.autoDiscover === true) ? libraries : await walkFiles(cwd, {
      patterns: Array.isArray(autoDiscover?.patterns) ? strings(autoDiscover.patterns) : undefined,
      exclude: Array.isArray(autoDiscover?.exclude) ? strings(autoDiscover.exclude) : undefined,
    });
    for (const library of new Set(selected)) {
      let directory = dirname(library);
      const text = await readMetadataFile(library, {
        root, allowRealpathFallback: true, onPath: path => { directory = dirname(path); },
      }).catch(() => undefined);
      if (text === undefined) continue;
      const declaredTargets = new Map(dependenciesAt?.(directory)?.map(targetEntry));
      for (const { specifier, name } of findImportedCalls(parseSourceFile(library, text))) {
        const pkg = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        if (!packageName.test(pkg)) continue;
        const { fn, builtIn, initFunction } = await describePackage(pkg, directory, declaredTargets);
        if (fn && (name === initFunction || (builtIn && knownInits.get(builtIn)?.includes(name)))) {
          add(fn, 'libraries');
          onLibraryInitializer?.({ fn, packageName: pkg, directory });
        }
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
