import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { readMetadataFile } from './metadata-read.mjs';

export { readMetadataFile };

type RootDeclaration = 'package.json' | 'pnpm-workspace.yaml' | 'superfunctions.lock.json';

/** Where the descriptor path is unavailable, match the open file's device and inode to the canonical path. */
export function readRootDeclaration(cwd: string, physicalRoot: string, file: RootDeclaration): Promise<string | undefined> {
  return readMetadataFile(join(cwd, file), { root: physicalRoot, allowRealpathFallback: true });
}

/** Resolve the boundary for readers that treat a missing project as empty. */
export async function findMetadataRoot(cwd: string): Promise<string | undefined> {
  try {
    return await realpath(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
