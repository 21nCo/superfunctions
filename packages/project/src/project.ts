import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { inferAdoption, type AdoptionInference } from './adoption.js';
import { findConfig } from './config/find.js';
import { loadConfigModule } from './config/module.js';
import { readDependencies, readLocalWorktreeLock, type Dependency, type LocalWorktreeLock } from './deps.js';
import { readMetadataFile } from './files/metadata.js';
import { walkFiles, type WalkFilesOptions } from './files/walk.js';
import { readWorkspaces, type Workspaces } from './workspaces.js';

export interface ProjectDependency extends Dependency {
  /** Absolute directory of the declaring package.json. */
  cwd: string;
}

export interface ProjectScope extends AdoptionInference {
  cwd: string;
  configPath: string | null;
  config: unknown;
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

/** Describe a local project. JavaScript and TypeScript config modules must be trusted by the caller. */
export async function loadProject({ cwd }: LoadProjectOptions): Promise<Project> {
  const root = resolve(cwd);
  const [configs, workspaces, localWorktreeLock] = await Promise.all([
    findConfig(root),
    readWorkspaces(root),
    readLocalWorktreeLock(root),
  ]);
  const configPaths = new Map(configs.nested.map(file => [dirname(file), file]));
  const directories = new Set([...configPaths.keys(), ...workspaces.directories]);
  directories.delete(root);
  const physicalRoot = directories.size ? await realpath(root) : undefined;

  async function loadScope(directory: string, configPath: string | null): Promise<ProjectScope> {
    const config = configPath === null ? null
      : (await loadConfigModule(configPath, { exportNames: ['config'] })).value;
    const text = await readMetadataFile(join(directory, 'package.json'), {
      root: directory === root ? undefined : physicalRoot,
    });
    const manifest = text === undefined ? {} : JSON.parse(text);
    const dependencies = readDependencies(manifest ?? {}, workspaces.catalogs)
      .map(dependency => ({ ...dependency, cwd: directory }));
    const inference = await inferAdoption({ cwd: directory, config, dependencies });
    return { cwd: directory, configPath, config, dependencies, ...inference };
  }

  const rootScope = await loadScope(root, configs.configPath);
  const scopes = [rootScope];
  for (const directory of [...directories].sort()) {
    scopes.push(await loadScope(directory, configPaths.get(directory) ?? null));
  }
  return {
    ...rootScope,
    dependencies: scopes.flatMap(scope => scope.dependencies),
    scopes,
    workspaces,
    ...(localWorktreeLock && { localWorktreeLock }),
    walkFiles: options => walkFiles(root, options),
  };
}
