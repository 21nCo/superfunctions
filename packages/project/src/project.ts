import { realpath } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { inferAdoption, type AdoptionInference } from './adoption.js';
import { findConfig } from './config/find.js';
import { unwrapProjectConfig } from './config/load.js';
import { loadConfigModule } from './config/module.js';
import { dependencySections, readDependencies, readProjectWorktreeLock, type Dependency, type LocalWorktreeLock } from './deps.js';
import { insideRoot } from './files/metadata-read.mjs';
import { readMetadataFile, readRootDeclaration } from './files/metadata.js';
import { walkFiles, type WalkFilesOptions } from './files/walk.js';
import { readWorkspacesWithDependencies, type Workspaces } from './workspaces.js';

export interface ProjectDependency extends Dependency {
  /** Absolute directory of the declaring package manifest. */
  cwd: string;
}

export interface ProjectScope extends AdoptionInference {
  cwd: string;
  configPath: string | null;
  config: unknown;
  /** Loaded package manifest, null if it could not be loaded, or absent for a scope without a manifest. */
  manifestPath?: string | null;
  dependencies: ProjectDependency[];
}

export interface Project extends ProjectScope {
  /** All declarations in the project. The root's own declarations are in scopes[0]. */
  dependencies: ProjectDependency[];
  /** The root first, followed by nested configs and workspace members in path order. */
  scopes: ProjectScope[];
  workspaces: Workspaces;
  localWorktreeLock?: LocalWorktreeLock;
  walkFiles(options?: WalkFilesOptions): Promise<string[]>;
}

export interface LoadProjectOptions {
  cwd: string;
}

function parseJson(text: string, file: string, allowMalformed = false): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    if (allowMalformed && error instanceof SyntaxError) return undefined;
    throw new Error(`Cannot parse ${file}`);
  }
}

async function readProjectConfig(file: string, root: string): Promise<unknown> {
  if (extname(file).toLowerCase() === '.json') {
    const text = await readMetadataFile(file, { root });
    return text === undefined ? null : parseJson(text, file);
  }
  const { value } = await loadConfigModule(file, { exportNames: ['config'] });
  return unwrapProjectConfig(value);
}

/** Describe a local project. JavaScript and TypeScript config modules must be trusted by the caller. */
export async function loadProject({ cwd }: LoadProjectOptions): Promise<Project> {
  const root = resolve(cwd);
  const physicalRoot = await realpath(root);
  const [configs, { memberDependencies, ...workspaces }, localWorktreeLock] = await Promise.all([
    findConfig(root),
    readWorkspacesWithDependencies(root, physicalRoot, dependencySections),
    readProjectWorktreeLock(root, physicalRoot),
  ]);
  const configPaths = new Map(configs.nested.map(file => [dirname(file), file]));
  const directories = new Set([...configPaths.keys(), ...workspaces.directories]);
  directories.delete(root);

  async function loadScope(directory: string, configPath: string | null) {
    const config = configPath === null ? null : await readProjectConfig(configPath, physicalRoot);
    const member = memberDependencies?.[directory];
    let manifest: unknown = member?.dependencies;
    let manifestPath = member?.manifestPath;
    let hasManifest = member !== undefined;
    if (!member) {
      const file = join(directory, 'package.json');
      const text = directory === root
        ? await readRootDeclaration(directory, physicalRoot, 'package.json')
        : await readMetadataFile(file, { root: physicalRoot });
      if (text !== undefined) {
        hasManifest = true;
        manifest = parseJson(text, file, directory !== root);
        manifestPath = manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? file : null;
      }
    }
    const dependencies = readDependencies(manifest && typeof manifest === 'object' ? manifest : {}, workspaces.catalogs)
      .map(dependency => ({ ...dependency, cwd: directory }));
    const packageDirectory = hasManifest ? await realpath(directory).catch(() => '') : '';
    return { cwd: directory, configPath, config, dependencies, packageDirectory, ...(manifestPath !== undefined && { manifestPath }) };
  }

  const declarations = [await loadScope(root, configs.configPath)];
  for (const directory of [...directories].sort()) {
    declarations.push(await loadScope(directory, configPaths.get(directory) ?? null));
  }
  const deepestFirst = declarations.filter(scope => scope.packageDirectory).sort((a, b) => b.packageDirectory.length - a.packageDirectory.length);
  const dependenciesAt = (directory: string) => deepestFirst.find(scope => insideRoot(scope.packageDirectory, directory))?.dependencies;
  const scopes: ProjectScope[] = [];
  for (const { packageDirectory: _, ...declaration } of declarations) {
    scopes.push({ ...declaration, ...await inferAdoption({ ...declaration, physicalRoot, dependenciesAt }) });
  }
  return {
    ...scopes[0],
    dependencies: scopes.flatMap(scope => scope.dependencies),
    scopes,
    workspaces,
    ...(localWorktreeLock && { localWorktreeLock }),
    walkFiles: options => walkFiles(root, options),
  };
}
