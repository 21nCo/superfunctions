import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

const MAX_METADATA_BYTES = 5 * 1024 * 1024;
// Darwin's <sys/fcntl.h> defines this flag, but Node does not export it.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const noFollow = process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW ?? 0;

export class UnverifiableMetadataError extends Error {
  /** @param {string} file */
  constructor(file) {
    super(`Cannot verify that Yarn metadata stays inside the project on ${process.platform}: ${file}`);
  }
}

/** @param {string} root @param {string} file */
export function insideRoot(root, file) {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** @param {unknown} error */
function missingPath(error) {
  const { code } = /** @type {NodeJS.ErrnoException} */ (error);
  return code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR';
}

/**
 * Check the open descriptor before reading bytes. Linux exposes its current path directly.
 * On macOS open also refuses symlinks in every component of the canonical path.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {import('node:fs').BigIntStats} opened
 * @param {string} root
 * @param {string} file
 * @param {boolean} [allowRealpathFallback]
 * @param {boolean} [source]
 */
async function openedInsideRoot(handle, opened, root, file, allowRealpathFallback = false, source = false) {
  if (process.platform === 'linux') {
    const path = await readlink(`/proc/self/fd/${handle.fd}`).catch(cause => {
      if (source) throw new Error('Cannot verify open source files through /proc/self/fd', { cause });
      if (!allowRealpathFallback) throw cause;
    });
    if (path !== undefined) return isAbsolute(path) && insideRoot(root, path);
  }
  if (source) return process.platform === 'darwin'; // O_NOFOLLOW_ANY checked every path component at open.
  // Check that the canonical name still leads to the same inode as the handle.
  const current = await lstat(file, { bigint: true });
  return Boolean(opened.dev && opened.ino)
    && current.dev === opened.dev && current.ino === opened.ino && await realpath(file) === file;
}

/**
 * @param {string} file
 * @param {{ root?: string, allowRealpathFallback?: boolean, source?: boolean }} options
 * @param {(handle: import('node:fs/promises').FileHandle, path: string) => Promise<string>} read
 * @returns {Promise<string | undefined>}
 */
async function readRegularFile(file, { root, allowRealpathFallback = false, source = false }, read) {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  const verifyOpenedPath = root !== undefined && (process.platform === 'linux' || process.platform === 'darwin');
  let path;
  let handle;
  try {
    path = root === undefined ? file : await realpath(file);
    if (root !== undefined && !insideRoot(root, path)) return undefined;
    if (root !== undefined && !verifyOpenedPath && !allowRealpathFallback) {
      if (source) throw new Error(`Cannot verify open source files on ${process.platform}`);
      throw new UnverifiableMetadataError(file);
    }
    // Without O_NONBLOCK, opening a named pipe waits for a writer.
    handle = await open(path, verifyOpenedPath ? flags | noFollow : flags);
  } catch (error) {
    const missing = root === undefined
      ? /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
      : missingPath(error);
    if (missing || (source && /** @type {NodeJS.ErrnoException} */ (error).code === 'EISDIR')) return undefined;
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) {
      if (source) return undefined;
      throw new Error(`Not a regular file: ${file}`);
    }
    if (root !== undefined) {
      const contained = await openedInsideRoot(handle, opened, root, path, allowRealpathFallback, source).catch((error) => {
        if (!missingPath(error)) throw error;
        return false;
      });
      if (!contained) return undefined;
    }
    return await read(handle, path);
  } finally {
    await handle.close();
  }
}

/**
 * Read a metadata file, or return undefined if it is missing or outside the optional canonical root.
 * A prefix probe uses the same checks and stops at the requested byte count.
 * @param {string} file
 * @param {{ root?: string, prefixBytes?: number, allowRealpathFallback?: boolean, onPath?: (path: string) => void }} [options]
 */
export async function readMetadataFile(file, { root, prefixBytes, allowRealpathFallback, onPath } = {}) {
  return readRegularFile(file, { root, allowRealpathFallback }, async (handle, path) => {
    const chunks = [];
    let size = 0;
    // `end` is inclusive. Read one extra byte only when enforcing the size limit.
    const end = prefixBytes === undefined ? MAX_METADATA_BYTES : prefixBytes - 1;
    for await (const chunk of handle.createReadStream({ end, autoClose: false })) {
      chunks.push(chunk);
      size += chunk.length;
    }
    if (size > MAX_METADATA_BYTES) throw new Error(`File exceeds the supported size of 5 MB: ${file}`);
    onPath?.(path);
    return Buffer.concat(chunks).toString('utf8');
  });
}

/**
 * Read a regular source file inside a canonical project root on Linux or macOS.
 * Missing files and paths that resolve outside the root are skipped.
 * @param {string} file
 * @param {string} root
 */
export async function readProjectSourceFile(file, root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError('Source reads require an absolute project root');
  return readRegularFile(file, { root, source: true }, handle => handle.readFile('utf8'));
}
