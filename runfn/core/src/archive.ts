import { Buffer } from "node:buffer";
import { once } from "node:events";
import { constants, createWriteStream, lstatSync, realpathSync, renameSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, opendir, readdir, rm, rmdir, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extract, pack, type Header } from "tar-stream";
import { archiveCleanupWarning, providerError, RunFnError } from "./errors.js";
import { validateWorkspacePath } from "./files.js";

export interface CopyOptions {
  /** Total regular-file bytes. Defaults to 64 MiB. */
  maxBytes?: number;
  /** Bytes in any one regular file. Defaults to maxBytes. */
  maxFileBytes?: number;
  /** Number of files and directories below the root, including implicit parents. Defaults to 10,000. */
  maxEntries?: number;
  /** Maximum number of path segments below the root, up to 64. Defaults to 64. */
  maxDepth?: number;
  signal?: AbortSignal;
}

export interface CopyInOptions extends CopyOptions {
  /** Receives a portable path below the source root. Excluding a directory prunes its subtree. */
  filter?: (relativePath: string) => boolean;
}

const MAX_PATH_DEPTH = 64;
const TAR_BLOCK_BYTES = 512;
const MAX_METADATA_BYTES = 16 * 1024;
const CHUNK_BYTES = 64 * 1024;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const EXECUTE_BITS = 0o111;

export function archiveLimits(options: CopyOptions) {
  if (!options || typeof options !== "object") {
    throw new RunFnError("INVALID_INPUT");
  }
  const {
    maxBytes = 64 * 1024 * 1024,
    maxFileBytes = maxBytes,
    maxEntries = 10_000,
    maxDepth = MAX_PATH_DEPTH,
    signal,
  } = options;
  if (![maxBytes, maxFileBytes, maxEntries, maxDepth].every(value => Number.isSafeInteger(value) && value >= 0) ||
      maxDepth > MAX_PATH_DEPTH || (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new RunFnError("INVALID_INPUT");
  }
  return { maxBytes, maxFileBytes, maxEntries, maxDepth, signal };
}

function optionsFor(folder: string, options: CopyOptions) {
  if (typeof folder !== "string" || !folder) throw new RunFnError("INVALID_INPUT");
  return archiveLimits(options);
}

type Limits = ReturnType<typeof optionsFor>;

export function archiveWireLimit(limits: Pick<Limits, "maxBytes" | "maxEntries">): number {
  // Include the framing and metadata that the tar reader consumes internally.
  return Math.min(Number.MAX_SAFE_INTEGER, limits.maxBytes +
    (limits.maxEntries + 1) * (MAX_METADATA_BYTES + 3 * TAR_BLOCK_BYTES) + 32 * 1024);
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RunFnError("ABORTED");
}

function transferError(error: unknown, signal?: AbortSignal): RunFnError {
  if (signal?.aborted) return new RunFnError("ABORTED");
  return error instanceof RunFnError ? error : new RunFnError("TRANSFER_FAILED");
}

function unsafeEntry(name: string): RunFnError {
  const label = JSON.stringify(name.slice(0, 160)).replace(/[\p{C}\p{Zl}\p{Zp}]/gu,
    char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  const error = new RunFnError("PATH_OUTSIDE");
  error.message = `Unsafe archive entry ${label}${name.length > 160 ? "…" : ""}.`;
  return error;
}

function checkedPath(path: string, name = path): string {
  // A replacement character can stand for a filename that could not be decoded as UTF-8.
  if (path.includes("\uFFFD")) throw unsafeEntry(name);
  try {
    return validateWorkspacePath(path);
  } catch {
    throw unsafeEntry(name);
  }
}

function fileMode(mode: number): number {
  return FILE_MODE | (mode & EXECUTE_BITS);
}

interface ArchiveMember {
  path: string;
  directory: boolean;
  explicit: boolean;
}

class ArchiveBounds {
  private readonly members = new Map<string, ArchiveMember>();
  private bytes = 0;

  constructor(private readonly limits: Limits) {}

  add(path: string, directory: boolean, name: string): void {
    const segments = path.split("/");
    if (segments.length > this.limits.maxDepth) throw new RunFnError("TRANSFER_FAILED");
    let prefix = "";
    for (const [index, segment] of segments.entries()) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const last = index === segments.length - 1;
      const isDirectory = !last || directory;
      const key = prefix.toLowerCase().toUpperCase().normalize("NFC");
      const existing = this.members.get(key);
      if (existing) {
        if (existing.path !== prefix || existing.directory !== isDirectory || (last && existing.explicit)) {
          throw unsafeEntry(name);
        }
        if (last) existing.explicit = true;
      } else {
        if (this.members.size >= this.limits.maxEntries) throw new RunFnError("TRANSFER_FAILED");
        this.members.set(key, { path: prefix, directory: isDirectory, explicit: last });
      }
    }
  }

  checkSize(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 ||
        bytes > this.limits.maxFileBytes || bytes > this.limits.maxBytes - this.bytes) {
      throw new RunFnError("TRANSFER_FAILED");
    }
  }

  readBytes(bytes: number, size: number, fileBytes: number): number {
    if (bytes > size - fileBytes || bytes > this.limits.maxBytes - this.bytes ||
        bytes > this.limits.maxFileBytes - fileBytes) {
      throw new RunFnError("TRANSFER_FAILED");
    }
    this.bytes += bytes;
    return fileBytes + bytes;
  }
}

function supportedSource(stat: Stats): boolean {
  return stat.isDirectory() || (stat.isFile() && stat.nlink === 1);
}

function sameSource(actual: Stats, expected: Stats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.mode === expected.mode &&
    actual.nlink === expected.nlink && actual.size === expected.size &&
    actual.mtimeMs === expected.mtimeMs && actual.ctimeMs === expected.ctimeMs;
}

/** Stream a plain tar archive of a local folder's contents. */
export async function packFolder(
  localFolder: string,
  options: CopyInOptions = {},
): Promise<ReadableStream<Uint8Array>> {
  const limits = optionsFor(localFolder, options);
  const { signal } = limits;
  const { filter } = options;
  if (filter !== undefined && typeof filter !== "function") throw new RunFnError("INVALID_INPUT");
  checkAbort(signal);
  const root = resolve(localFolder);
  const preflight = new ArchiveBounds(limits);
  const selected = new Map<string, Stats>();

  async function scan(parent: string, expected: Stats): Promise<void> {
    const folder = join(root, parent);
    const directory = await opendir(folder);
    try {
      if (!sameSource(await lstat(folder), expected)) throw new RunFnError("TRANSFER_FAILED");
      for (;;) {
        checkAbort(signal);
        const child = await directory.read();
        if (!child) break;
        const path = checkedPath(parent ? `${parent}/${child.name}` : child.name);
        if (filter && !filter(path)) continue;
        const stat = await lstat(join(root, path));
        if (!supportedSource(stat)) throw unsafeEntry(path);
        const isDirectory = stat.isDirectory();
        preflight.add(path, isDirectory, path);
        selected.set(path, stat);
        if (isDirectory) {
          await scan(path, stat);
        } else {
          preflight.checkSize(stat.size);
          preflight.readBytes(stat.size, stat.size, 0);
        }
      }
      if (!sameSource(await lstat(folder), expected)) throw new RunFnError("TRANSFER_FAILED");
    } finally {
      await directory.close();
    }
  }

  try {
    const stat = await lstat(root);
    if (!stat.isDirectory()) throw unsafeEntry(".");
    await scan("", stat);
    checkAbort(signal);
  } catch (error) {
    throw transferError(error, signal);
  }

  const archive = pack({ highWaterMark: CHUNK_BYTES });
  const output = new PassThrough({ highWaterMark: CHUNK_BYTES });
  const stop = new AbortController();
  const bounds = new ArchiveBounds(limits);
  const abort = () => output.destroy(new RunFnError("ABORTED"));
  const web = Readable.toWeb(output, { strategy: { highWaterMark: 0 } }) as ReadableStream<Uint8Array>;
  output.once("close", () => {
    stop.abort();
    signal?.removeEventListener("abort", abort);
  });
  archive.on("error", error => output.destroy(transferError(error, signal)));
  archive.pipe(output);
  signal?.addEventListener("abort", abort, { once: true });

  async function writeEntry(path: string, expected: Stats): Promise<void> {
    const local = join(root, path);
    const directory = expected.isDirectory();
    const current = await lstat(local);
    if (!supportedSource(current)) throw unsafeEntry(path);
    if (!sameSource(current, expected)) throw new RunFnError("TRANSFER_FAILED");
    checkAbort(stop.signal);
    const header = {
      name: path, size: directory ? 0 : current.size,
      type: directory ? "directory" : "file",
      mode: directory ? DIRECTORY_MODE : fileMode(current.mode), mtime: new Date(0),
    } satisfies Partial<Header>;

    if (directory) {
      await new Promise<void>((done, reject) => {
        const entry = archive.entry(header, error => error ? reject(error) : done());
        entry.on("error", () => {});
        entry.end(undefined);
      });
      return;
    }

    bounds.checkSize(current.size);
    const file = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (!supportedSource(opened) || !opened.isFile()) throw unsafeEntry(path);
      if (!sameSource(opened, expected)) throw new RunFnError("TRANSFER_FAILED");
      checkAbort(stop.signal);
      const entry = archive.entry(header);
      entry.on("error", error => output.destroy(transferError(error, signal)));
      const closed = new Promise<void>(done => entry.once("close", done));
      let bytes = 0;
      for (;;) {
        checkAbort(stop.signal);
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
        const { bytesRead } = await file.read(buffer);
        if (!bytesRead) break;
        bytes = bounds.readBytes(bytesRead, current.size, bytes);
        checkAbort(stop.signal);
        if (!entry.write(buffer.subarray(0, bytesRead))) await once(entry, "drain", { signal: stop.signal });
      }
      if (bytes !== current.size || !sameSource(await file.stat(), expected)) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      entry.end(undefined);
      await closed;
      checkAbort(stop.signal);
    } finally {
      await file.close();
    }
  }

  void (async () => {
    for (const [path, stat] of selected) {
      checkAbort(stop.signal);
      // Header-only entries also need to wait when the consumer is backpressured.
      if (output.writableNeedDrain) await once(output, "drain", { signal: stop.signal });
      await writeEntry(path, stat);
    }
    checkAbort(stop.signal);
    archive.finalize();
  })().catch(error => archive.destroy(transferError(error, signal)));
  return web;
}

function nonzero(bytes: Uint8Array): boolean {
  return bytes.some(byte => byte !== 0);
}

function hasEmbeddedNul(field: Buffer): boolean {
  const nul = field.indexOf(0);
  return nul >= 0 && nonzero(field.subarray(nul + 1));
}

async function extractArchive(source: ReadableStream<Uint8Array>, staging: string, limits: Limits, checkStage: () => void): Promise<void> {
  const bounds = new ArchiveBounds(limits);
  const maxWireBytes = archiveWireLimit(limits);
  const parser = extract({ highWaterMark: 1 });
  const reader = source.getReader();
  const stop = new AbortController();
  const closed = new Promise<void>(done => parser.once("close", done));
  let processing: Promise<void> | undefined;
  let failure: RunFnError | undefined;
  let offset = 0;
  let memberEnd = 0;
  let payloadEnd = 0;
  let headerBlock: Buffer | undefined;
  let footer = false;
  let sawRoot = false;
  let finished = false;
  let gnuNameTerminated: boolean | undefined;

  function refuse(error: unknown): void {
    if (failure) return;
    failure = transferError(error, limits.signal);
    stop.abort();
    parser.destroy(failure);
    // A pending read resolves on cancel even if the underlying cancellation takes longer.
    void reader.cancel().catch(() => {});
  }

  const abort = () => refuse(new RunFnError("ABORTED"));
  parser.on("error", () => refuse(new RunFnError("TRANSFER_FAILED")));
  parser.on("finish", () => { finished = true; });
  parser.on("close", () => {
    if (!finished) refuse(new RunFnError("TRANSFER_FAILED"));
  });
  parser.on("entry", (header, entry, next) => {
    try {
      const name = header.name;
      const directory = header.type === "directory";
      const pax = header.pax as Record<string, unknown> | null | undefined;
      if ((!directory && header.type !== "file") || header.linkname || (directory && header.size !== 0) ||
          pax?.path === "" || (pax && Object.keys(pax).some(key => key.startsWith("GNU.sparse.")))) {
        throw unsafeEntry(name);
      }
      const block = headerBlock;
      if (!block || entry.offset !== offset) throw new RunFnError("TRANSFER_FAILED");
      if (hasEmbeddedNul(block.subarray(0, 100)) ||
          (block[262] === 0 && hasEmbeddedNul(block.subarray(345, 500))) ||
          gnuNameTerminated === false) {
        throw unsafeEntry(name);
      }
      gnuNameTerminated = undefined;
      if (pax?.size !== undefined &&
          (typeof pax.size !== "string" || !/^\d+$/.test(pax.size) || Number(pax.size) !== header.size)) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      bounds.checkSize(header.size);
      payloadEnd = offset + TAR_BLOCK_BYTES + header.size;
      memberEnd = Math.ceil(payloadEnd / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
      if (!Number.isSafeInteger(memberEnd) || memberEnd > maxWireBytes) throw new RunFnError("TRANSFER_FAILED");

      if (directory && (name === "." || name === "./")) {
        if (sawRoot) throw unsafeEntry(name);
        sawRoot = true;
        entry.resume();
        next();
        return;
      }
      let path = name.startsWith("./") ? name.slice(2) : name;
      if (directory && path.endsWith("/")) path = path.slice(0, -1);
      path = checkedPath(path, name);
      bounds.add(path, directory, name);
      const destination = join(staging, path);
      processing = (async () => {
        checkStage();
        await mkdir(directory ? destination : dirname(destination), { recursive: true, mode: DIRECTORY_MODE });
        checkAbort(stop.signal);
        checkStage();
        if (directory) {
          entry.resume();
        } else {
          async function* checkedChunks() {
            let bytes = 0;
            for await (const chunk of entry) {
              if (!(chunk instanceof Uint8Array)) throw new RunFnError("TRANSFER_FAILED");
              bytes = bounds.readBytes(chunk.byteLength, header.size, bytes);
              yield chunk;
            }
            if (bytes !== header.size) throw new RunFnError("TRANSFER_FAILED");
          }
          await pipeline(checkedChunks(), createWriteStream(destination, { flags: "wx", mode: FILE_MODE }),
            { signal: stop.signal });
          checkStage();
          await chmod(destination, fileMode(header.mode));
        }
      })().then(() => { if (!failure) next(); }, refuse);
    } catch (error) {
      refuse(error);
    }
  });

  let wireBytes = 0;
  const remainder = Buffer.allocUnsafe(TAR_BLOCK_BYTES);
  let remaining = 0;

  async function feed(block: Buffer): Promise<void> {
    if (failure) throw failure;
    // tar-stream treats zero header blocks as skippable. At a member boundary they mark the footer.
    if (footer || (offset === memberEnd && !nonzero(block))) {
      if (nonzero(block)) throw new RunFnError("TRANSFER_FAILED");
      footer = true;
    } else {
      const inBody = offset < memberEnd;
      headerBlock = inBody ? undefined : block;
      if (inBody && offset + block.length > payloadEnd && nonzero(block.subarray(Math.max(0, payloadEnd - offset)))) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      if (!inBody && offset - memberEnd > MAX_METADATA_BYTES) throw new RunFnError("TRANSFER_FAILED");
      if (!parser.write(block)) await once(parser, "drain", { signal: stop.signal });
      // GNU long names are consumed by the parser. Check their NUL padding before the member arrives.
      if (!inBody && offset === memberEnd && (block[156] === 0x4c || block[156] === 0x4e)) {
        gnuNameTerminated = false;
      } else if (!inBody && offset >= memberEnd && gnuNameTerminated !== undefined) {
        if (hasEmbeddedNul(block) || (gnuNameTerminated && nonzero(block))) throw new RunFnError("TRANSFER_FAILED");
        gnuNameTerminated ||= block.includes(0);
      }
    }
    offset += block.length;
  }

  limits.signal?.addEventListener("abort", abort, { once: true });
  try {
    checkAbort(limits.signal);
    for (;;) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        // The archive reader has no credential list for screening provider diagnostics.
        throw providerError(error, () => true, "TRANSFER_FAILED");
      });
      if (failure) throw failure;
      if (done) break;
      if (!(value instanceof Uint8Array) || value.byteLength > maxWireBytes - wireBytes) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      wireBytes += value.byteLength;
      for (let start = 0; start < value.byteLength;) {
        const available = value.byteLength - start;
        if (remaining || available < TAR_BLOCK_BYTES) {
          const take = Math.min(TAR_BLOCK_BYTES - remaining, available);
          remainder.set(value.subarray(start, start + take), remaining);
          remaining += take;
          start += take;
          if (remaining === TAR_BLOCK_BYTES) {
            await feed(Buffer.from(remainder));
            remaining = 0;
          }
        } else {
          const blockBytes = available - available % TAR_BLOCK_BYTES;
          const span = footer ? CHUNK_BYTES : offset < memberEnd ? memberEnd - offset : TAR_BLOCK_BYTES;
          const take = Math.min(blockBytes, span, CHUNK_BYTES);
          await feed(Buffer.from(value.subarray(start, start + take)));
          start += take;
        }
      }
    }
    if (!footer || remaining || offset - memberEnd < 2 * TAR_BLOCK_BYTES) throw new RunFnError("TRANSFER_FAILED");
    await processing;
    if (!failure) parser.end(undefined);
  } catch (error) {
    refuse(error);
  } finally {
    await closed;
    await processing;
    limits.signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  if (failure) throw failure;
}

function trustedArchiveDirectory(info: Stats, uid: number): boolean {
  return info.isDirectory() && (info.uid === uid || info.uid === 0) && (!(info.mode & 0o022) || !!(info.mode & 0o1000));
}

/** Receive a complete plain tar archive before renaming a sibling directory into place. */
export async function unpackFolder(
  source: ReadableStream<Uint8Array>,
  localFolder: string,
  options: CopyOptions = {},
): Promise<void> {
  if (!(source instanceof ReadableStream)) throw new RunFnError("INVALID_INPUT");
  let staging: string | undefined;
  let handle: FileHandle | undefined;
  let identity: Stats | undefined;
  let parentIdentity: Stats | undefined;
  let failure: RunFnError | undefined;
  let parent: string;
  const check = (rollback = false) => {
    const same = (path: string, expected?: Stats) => {
      const actual = lstatSync(path, { throwIfNoEntry: false });
      return actual?.isDirectory() && actual.dev === expected?.dev && actual.ino === expected?.ino;
    };
    const uid = process.getuid?.();
    const trusted = !rollback || !!handle || uid === undefined || (!!parentIdentity &&
      trustedArchiveDirectory(parentIdentity, uid) && (parentIdentity.uid === uid || !!(parentIdentity.mode & 0o1000)));
    try { if (trusted && staging && same(staging, identity) && same(parent, parentIdentity)) return; } catch { /* Refuse. */ }
    const error = new RunFnError("TRANSFER_FAILED");
    error.message = "RunFn could not verify the archive staging directory. Files were left in place.";
    throw error;
  };
  try {
    const limits = optionsFor(localFolder, options);
    checkAbort(limits.signal);
    let target = resolve(localFolder);
    parent = `${dirname(target)}/.`;
    if (process.platform !== "linux") {
      parent = realpathSync(parent);
      const uid = process.getuid?.();
      for (let ancestor = parent; uid !== undefined; ancestor = dirname(ancestor)) {
        if (!trustedArchiveDirectory(lstatSync(ancestor), uid)) {
          const error = new RunFnError("TRANSFER_FAILED");
          error.message = `RunFn refused an unsafe archive destination ancestor (ownership or permissions): ${ancestor}`;
          throw error;
        }
        if (dirname(ancestor) === ancestor) break;
      }
      target = join(parent, basename(target));
    }
    if (lstatSync(target, { throwIfNoEntry: false })) throw new RunFnError("TRANSFER_FAILED");
    parentIdentity = lstatSync(parent);
    staging = await mkdtemp(join(parent, ".runfn-archive-"));
    identity = lstatSync(staging);
    if (process.platform === "linux") {
      handle = await open(staging, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const actual = await handle.stat();
      if (actual.ino !== identity.ino || actual.dev !== identity.dev) identity = undefined;
    }
    check();
    const privateStage = handle ? `/proc/self/fd/${handle.fd}` : staging;
    await extractArchive(source, privateStage, limits, check);
    checkAbort(limits.signal);
    // Keep the final check and rename in one turn for concurrent copies in this process.
    // Another program can still create the target in between. The rename may replace an empty folder on Unix.
    // It fails on a file, a folder with content, or any existing target folder on Windows.
    check();
    if (lstatSync(target, { throwIfNoEntry: false })) throw new RunFnError("TRANSFER_FAILED");
    renameSync(staging, target);
    staging = undefined;
  } catch (error) {
    if (!source.locked) void source.cancel().catch(() => {});
    failure = transferError(error);
  } finally {
    try {
      if (staging) {
        check(true);
        const directory = handle ? `/proc/self/fd/${handle.fd}` : staging;
        for (const name of await readdir(directory)) {
          check(true);
          await rm(join(directory, name), { recursive: true, force: true });
        }
        check(true);
        await rmdir(staging);
      }
    } catch (error) {
      const rollback = transferError(error);
      if (!failure) throw rollback;
      const original = failure;
      failure = new RunFnError(original.code, original);
      failure.message = original.message + " " + archiveCleanupWarning;
    }
    finally { await handle?.close(); }
  }
  if (failure) throw failure;
}
