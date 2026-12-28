import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const MAX_METADATA_BYTES = 5 * 1024 * 1024;

/** Read a project's own metadata file, or `undefined` when it does not exist. */
export async function readMetadataFile(file: string): Promise<string | undefined> {
  let handle;
  try {
    // Without O_NONBLOCK, opening a named pipe waits for a writer.
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Not a regular file: ${file}`);
    const chunks: Buffer[] = [];
    let size = 0;
    // `end` is inclusive, so a file over the limit yields one byte too many.
    for await (const chunk of handle.createReadStream({ end: MAX_METADATA_BYTES, autoClose: false })) {
      chunks.push(chunk);
      size += chunk.length;
    }
    if (size > MAX_METADATA_BYTES) throw new Error(`File exceeds the supported size of 5 MB: ${file}`);
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
}
