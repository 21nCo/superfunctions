import { realpath } from 'node:fs/promises';

export { readMetadataFile } from './metadata-read.mjs';

/** Resolve the boundary for readers that treat a missing project as empty. */
export async function findMetadataRoot(cwd: string): Promise<string | undefined> {
  try {
    return await realpath(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
