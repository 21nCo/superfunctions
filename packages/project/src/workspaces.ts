import { fork } from 'node:child_process';
import { once } from 'node:events';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DependencySection } from './deps.js';
import { insideRoot } from './files/metadata-read.mjs';
import { findMetadataRoot, readMetadataFile, readRootDeclaration } from './files/metadata.js';
import { SCAN_LIMIT_MESSAGE } from './scan-limits.mjs';

const SCAN_DEADLINE_MS = 30_000;
const SCAN_MEMORY_MB = 512;

const yarnCatalog = Symbol('unnamed Yarn catalog');
type Catalog = Record<string, string>;
export type Catalogs = Record<string, Catalog> & { [yarnCatalog]?: Catalog };

export interface Workspaces {
  patterns: string[];
  /** Absolute paths to member package directories, excluding the root itself. */
  directories: string[];
  catalogs: Catalogs;
}

type MemberDependencies = Record<string, {
  dependencies: Partial<Record<DependencySection, Record<string, string>>>;
  manifestPath: string | null;
}>;

/** @internal The child sends the unnamed Yarn catalog separately because IPC omits symbols. */
export type WorkspaceScanResult = Workspaces & { unnamedYarnCatalog?: Catalog; memberDependencies?: MemberDependencies };
type WorkspaceScan = Omit<WorkspaceScanResult, 'unnamedYarnCatalog'>;

/** Read the workspace declaration at the supplied project root. */
export async function readWorkspaces(cwd: string): Promise<Workspaces> {
  return scanWorkspaces(cwd, SCAN_DEADLINE_MS);
}

/** @internal Collect pnpm dependencies and keep malformed Yarn members as leaf scopes. */
export function readWorkspacesWithDependencies(
  cwd: string, physicalRoot: string, manifestSections: readonly DependencySection[],
): Promise<WorkspaceScan> {
  return scanWorkspaces(cwd, SCAN_DEADLINE_MS, { physicalRoot, manifestSections });
}

/** @internal Lets tests set a short deadline. */
export async function scanWorkspaces(
  cwd: string, deadlineMs: number, project?: { physicalRoot: string; manifestSections: readonly DependencySection[] },
): Promise<WorkspaceScan> {
  const root = resolve(cwd);
  const metadataRoot = project?.physicalRoot ?? await findMetadataRoot(root);
  if (metadataRoot === undefined) return { patterns: [], directories: [], catalogs: {} };
  const manifestSections = project?.manifestSections;
  const yaml = await readRootDeclaration(root, metadataRoot, 'pnpm-workspace.yaml');
  const json = yaml === undefined ? await readRootDeclaration(root, metadataRoot, 'package.json') : undefined;
  const physicalRoot = yaml !== undefined || json !== undefined ? metadataRoot : undefined;

  async function readYarnMetadata(file: unknown): Promise<string | undefined> {
    if (physicalRoot === undefined || typeof file !== 'string' || !isAbsolute(file)
      || !insideRoot(root, file) || (basename(file) !== 'package.json' && file !== join(root, '.yarnrc.yml'))) {
      throw new Error('Invalid Yarn metadata path');
    }
    return readMetadataFile(file, { root: physicalRoot });
  }

  // The declaration comes from the project, and glob, minimatch and yaml can run for ever on a hostile one.
  // Killing a process covers every such input. A worker thread does not: at its memory limit, V8 can abort
  // the whole program.
  const child = fork(fileURLToPath(new URL('./workspace-scan.mjs', import.meta.url)), {
    execArgv: [`--max-old-space-size=${SCAN_MEMORY_MB}`],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<WorkspaceScan>((resolveScan, reject) => {
      const exceeded = () => reject(new Error(SCAN_LIMIT_MESSAGE));
      timer = setTimeout(exceeded, deadlineMs);
      child.on('error', reject);
      child.on('message', (message: { workspaces: WorkspaceScanResult } | { error: Error } | { read: string }) => {
        if ('error' in message) reject(message.error);
        else if ('workspaces' in message) {
          const { unnamedYarnCatalog, ...workspaces } = message.workspaces;
          if (unnamedYarnCatalog) Object.defineProperty(workspaces.catalogs, yarnCatalog, { value: unnamedYarnCatalog });
          resolveScan(workspaces);
        } else {
          readYarnMetadata(message.read).then((source) => {
            if (child.connected) child.send({ source });
          }).catch(reject);
        }
      });
      // Node exits with 1 when the script cannot load. V8 aborts at the memory limit.
      child.once('exit', (code) => code === 1 ? reject(new Error('Workspace discovery could not start')) : exceeded());
      if (child.pid !== undefined) child.send({ root, physicalRoot, yaml, json, deadlineMs, manifestSections });
    });
  } finally {
    clearTimeout(timer);
    // Without a pid, the process never started and a kill could reach this process's own group.
    if (child.pid !== undefined && child.kill('SIGKILL')) await once(child, 'close');
  }
}

export function resolveCatalogSpec(catalogs: Catalogs, name: string, dependency: string, unnamed = false): string | undefined {
  const key = unnamed && Object.hasOwn(catalogs, yarnCatalog) ? yarnCatalog : name;
  const catalog = Object.hasOwn(catalogs, key) ? catalogs[key] : undefined;
  return catalog && Object.hasOwn(catalog, dependency) ? catalog[dependency] : undefined;
}
