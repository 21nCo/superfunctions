import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, lstat, readdir, stat, unlink, realpath, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, normalize, resolve, isAbsolute, relative, sep } from 'node:path';
import type { StorageAdapter, StorageAdapterCapabilities, StorageObjectStat } from '@superfunctions/storage';
import { createNotFoundError, createStorageError } from '@superfunctions/storage/internal/errors';

export interface LocalStorageConfig {
  rootDir: string;
}

const canonicalStorageKey = Symbol.for('@superfunctions/storage-local/canonical-key');

/** Folds letter case and Unicode form to recognize ordinary spelling changes from realpath. */
const foldName = (name: string) => name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');

const isMissing = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** `answer`, or null when there is no such file. Any other failure says nothing about the file and is thrown. */
const orMissing = <T>(answer: Promise<T>): Promise<T | null> =>
  answer.catch((err: unknown) => {
    if (isMissing(err)) return null;
    throw err;
  });

const statEntry = (path: string) => orMissing(lstat(path, { bigint: true }));

/** Directory entries looked at at once. */
const LISTING_BATCH = 64;

/**
 * The name `dir` lists for its entry `name`, or null when it has none. Linux's
 * realpath() keeps the caller's spelling, also on a mount that ignores part of a
 * name: letter case, Unicode form, some characters, a period at the end, or that
 * it is a short name. No rule here says which names are safe from that: the
 * directory is always read, and an entry that opens but is not listed is found by
 * its identity. Multiple directory entries can share an identity through hard links.
 */
async function listedName(dir: string, name: string): Promise<string | null> {
  const path = join(dir, name);
  const own = await statEntry(path);
  if (own === null) return null;
  const listed = await orMissing(readdir(dir));
  if (listed === null) return null;
  if (listed.includes(name)) return name;
  const matches: string[] = [];
  for (let index = 0; index < listed.length && matches.length < 2; index += LISTING_BATCH) {
    const batch = listed.slice(index, index + LISTING_BATCH);
    const entries = await Promise.all(batch.map((entry) => statEntry(join(dir, entry))));
    matches.push(...batch.filter((_, at) => entries[at]?.ino === own.ino && entries[at]?.dev === own.dev));
  }
  const current = await statEntry(path);
  if (current === null) return null;
  if (matches.length === 1 && current.ino === own.ino && current.dev === own.dev) return matches[0];
  throw createStorageError('Cannot tell which directory entry the key names', 'STORAGE_KEY_AMBIGUOUS');
}

export function createLocalStorageAdapter(config: LocalStorageConfig): StorageAdapter {
  const { rootDir } = config;

  const normalizedRoot = resolve(normalize(rootDir));
  let resolvedRoot: string | null = null;

  async function getResolvedRoot(): Promise<string> {
    if (resolvedRoot === null) {
      resolvedRoot = await orMissing(realpath(normalizedRoot));
      // Not there yet: asked again once it is, since it may lie behind a symlink.
      if (resolvedRoot === null) return normalizedRoot;
    }
    return resolvedRoot;
  }

  const capabilities: StorageAdapterCapabilities = {
    signedUploadUrls: false,
    signedDownloadUrls: false,
    multipart: false,
    proxyStreamingUpload: true,
    proxyStreamingDownload: true,
  };

  function isWithinRoot(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);
    return rel !== '..' && !rel.startsWith(`..${'/'}`) && !rel.startsWith(`..${'\\'}`) && !isAbsolute(rel);
  }

  function validateKey(key: string): void {
    if (!key || key.length === 0) {
      throw new Error('Invalid key: key cannot be empty');
    }

    if (isAbsolute(key)) {
      throw new Error('Invalid key: absolute paths are not allowed');
    }

    // Refuse dot segments in the key as given, before normalizing: normalize()
    // would resolve `a/../b` to `b`, letting one key name another key's file.
    // Backslash is a separator only on Windows; on POSIX it is part of a name.
    const separator = process.platform === 'win32' ? /[\\/]/ : /\//;
    for (const segment of key.split(separator)) {
      if (segment === '.' || segment === '..') {
        throw createStorageError('Invalid key: path traversal detected (dot segment)', 'STORAGE_INVALID_KEY');
      }
    }

    const normalizedKey = normalize(key);

    if (normalizedKey.startsWith('..') || normalizedKey.includes('/..') || normalizedKey.includes('\\..')) {
      throw new Error('Invalid key: path traversal detected');
    }

    const forbidden = ['\0', ':', '*', '?', '"', '<', '>', '|'];
    for (const char of forbidden) {
      if (key.includes(char)) {
        throw new Error(`Invalid key: forbidden character '${char}'`);
      }
    }
  }

  function resolvePath(key: string): string {
    validateKey(key);

    const resolved = join(normalizedRoot, normalize(key));

    if (!isWithinRoot(normalizedRoot, resolved)) {
      throw new Error('Invalid key: path traversal detected');
    }

    return resolved;
  }

  async function validateResolvedPath(filePath: string): Promise<void> {
    try {
      const real = await realpath(filePath);
      const root = await getResolvedRoot();
      if (!isWithinRoot(root, real)) {
        throw new Error('Invalid key: path traversal detected via symlink');
      }
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }

  /**
   * The one spelling of a key: without the separators normalize() drops and,
   * where the file system ignores part of a name, with the names on disk; the
   * part of the path that does not exist yet keeps its own. A symbolic link
   * keeps its own name. The lookup reports whether it found the entire path.
   */
  async function storedKey(key: string): Promise<{ key: string; exists: boolean }> {
    const root = await getResolvedRoot();
    const names = normalize(key).split(sep).filter((name) => name !== '');
    if (process.platform === 'darwin' || process.platform === 'win32') {
      // Here realpath() answers with the names on disk.
      for (let length = names.length; length > 0; length -= 1) {
        const own = names.slice(0, length);
        const real = await orMissing(realpath(join(root, ...own)));
        if (real === null) continue;
        const onDisk = relative(root, real).split(sep);
        if (foldName(onDisk.join('/')) === foldName(own.join('/'))) {
          return { key: [...onDisk, ...names.slice(length)].join('/'), exists: length === names.length };
        }
        // Through a symbolic link, or a spelling no fold covers: name by name.
        break;
      }
    }
    for (let index = 0; index < names.length; index += 1) {
      const listed = await listedName(join(root, ...names.slice(0, index)), names[index]);
      if (listed === null) return { key: names.join('/'), exists: false };
      names[index] = listed;
    }
    return { key: names.join('/'), exists: true };
  }

  return {
    name: 'local',
    capabilities,

    /**
     * `key` in the answer, or in the not-found error, is the key's one spelling
     * (see storedKey). `Key` in that error is the key as asked, given only for a
     * certain miss: without the root folder nothing is known about the file.
     */
    async statObject({ key: requestedKey }: { key: string }): Promise<StorageObjectStat> {
      const filePath = resolvePath(requestedKey);

      const stats = await orMissing(validateResolvedPath(filePath).then(() => stat(filePath)));
      const { key, exists } = await storedKey(requestedKey);
      if (!stats?.isFile() || !exists) {
        const root = await stat(normalizedRoot).catch(() => undefined);
        throw Object.assign(createNotFoundError(undefined, root?.isDirectory() ? requestedKey : undefined), { key });
      }
      const result = { key, size: stats.size, lastModifiedAt: stats.mtime.toISOString() };
      // The spelling is relative to the key this adapter received.
      return key === requestedKey ? result : Object.assign(result, { [canonicalStorageKey]: { requestedKey, key } });
    },

    async deleteObject(input: { key: string }): Promise<void> {
      const filePath = resolvePath(input.key);

      try {
        await validateResolvedPath(filePath);
        await unlink(filePath);
      } catch (err: unknown) {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
          return;
        }
        throw err;
      }
    },

    async openUploadStream(input: { key: string; contentType?: string }): Promise<WritableStream> {
      const filePath = resolvePath(input.key);
      const dir = dirname(filePath);

      await mkdir(dir, { recursive: true });

      const dirRealPath = await realpath(dir);
      const root = await getResolvedRoot();
      if (!isWithinRoot(root, dirRealPath)) {
        throw new Error('Invalid key: path traversal detected via symlink');
      }
      try {
        const fileStats = await lstat(filePath);
        if (fileStats.isSymbolicLink()) {
          throw new Error('Invalid key: upload target cannot be a symlink');
        }
      } catch (err: unknown) {
        if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
          throw err;
        }
      }

      // Written to a temporary file next to the target and renamed over it on
      // close, so an aborted or failed upload never leaves partial bytes at the
      // key, and a reader never sees a half-written object.
      // A short, fixed-length name in the same directory, so a key whose last
      // segment is near the filesystem's name limit still fits.
      const tempPath = join(dir, `.upl-${randomBytes(8).toString('hex')}.tmp`);
      const nodeStream = createWriteStream(tempPath, { flags: 'wx' });
      let streamError: Error | null = null;
      // Set once the stream finished cleanly: the rename then owns the file
      // (and removes it itself if the rename fails).
      let committed = false;
      // Removes the temporary file once the stream has closed, unless it was
      // renamed over the key. Runs for abort, close errors and write errors
      // (a failed write errors the Web stream, so its abort never reaches us).
      // Only a file this writer created: a failed exclusive open (EEXIST) never
      // opened it, so another file at that path is left alone.
      let opened = false;
      nodeStream.on('open', () => {
        opened = true;
      });
      const removeTemp = () => {
        if (opened && !committed) unlink(tempPath).catch(() => {});
      };
      nodeStream.on('close', removeTemp);
      nodeStream.on('error', (err) => {
        streamError = err;
      });

      return new WritableStream({
        write(chunk) {
          return new Promise((resolve, reject) => {
            if (streamError) {
              reject(streamError);
              return;
            }
            const buffer = chunk instanceof Uint8Array ? Buffer.from(chunk) : chunk;
            const ok = nodeStream.write(buffer);
            if (ok) {
              resolve();
            } else {
              const cleanup = () => {
                nodeStream.off('drain', onDrain);
                nodeStream.off('error', onError);
              };
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onError = (err: Error) => {
                cleanup();
                reject(err);
              };
              nodeStream.once('drain', onDrain);
              nodeStream.once('error', onError);
            }
          });
        },
        close() {
          return new Promise((resolve, reject) => {
            if (streamError) {
              reject(streamError);
              return;
            }
            const cleanup = () => {
              nodeStream.off('finish', onFinish);
              nodeStream.off('error', onError);
            };
            const onFinish = () => {
              cleanup();
              committed = true;
              rename(tempPath, filePath).then(
                () => resolve(undefined),
                async (err: unknown) => {
                  await unlink(tempPath).catch(() => {});
                  reject(err);
                },
              );
            };
            const onError = (err: Error) => {
              cleanup();
              const removed = opened ? unlink(tempPath).catch(() => {}) : Promise.resolve();
              removed.finally(() => reject(err));
            };
            nodeStream.once('finish', onFinish);
            nodeStream.once('error', onError);
            nodeStream.end();
          });
        },
        abort(reason) {
          // Resolves once the stream is closed and its temporary file removed.
          return new Promise<void>((resolve) => {
            const done = () => {
              // Only a file this writer created (see removeTemp).
              const removed = opened ? unlink(tempPath).catch(() => {}) : Promise.resolve();
              removed.finally(() => resolve());
            };
            if (nodeStream.closed) {
              done();
              return;
            }
            nodeStream.once('close', done);
            nodeStream.destroy(reason instanceof Error ? reason : new Error(String(reason)));
          });
        },
      });
    },

    async openDownloadStream(input: {
      key: string;
      range?: { start: number; endInclusive: number };
    }): Promise<ReadableStream> {
      const filePath = resolvePath(input.key);

      try {
        await validateResolvedPath(filePath);
        const stats = await stat(filePath);

        if (!stats.isFile()) {
          throw createNotFoundError();
        }

        if (input.range) {
          if (input.range.start < 0) {
            throw new Error('Invalid range: start must be non-negative');
          }
          if (input.range.endInclusive < input.range.start) {
            throw new Error('Invalid range: end must be >= start');
          }
          if (input.range.start >= stats.size) {
            throw new Error('Invalid range: start beyond file size');
          }
        }
      } catch (err: unknown) {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
          throw createNotFoundError();
        }
        throw err;
      }

      const options = input.range
        ? { start: input.range.start, end: input.range.endInclusive }
        : undefined;

      const nodeStream = createReadStream(filePath, options);
      nodeStream.pause();

      return new ReadableStream({
        start(controller) {
          nodeStream.on('data', (chunk: Buffer | string) => {
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            controller.enqueue(new Uint8Array(buffer));
            nodeStream.pause();
          });
          nodeStream.on('end', () => {
            controller.close();
          });
          nodeStream.on('error', (err) => {
            controller.error(err);
          });
        },
        pull() {
          nodeStream.resume();
        },
        cancel() {
          nodeStream.destroy();
        },
      });
    },
  };
}
