import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

/**
 * The entry currently at a write target, read with `lstat` so a final symbolic link, dangling or not, is reported as
 * itself and never followed. A regular file carries its identity so the write can confirm it opened that same file.
 */
export type FinalEntry =
  | { kind: "missing" }
  | { kind: "file"; dev: bigint; ino: bigint }
  | { kind: "symlink" }
  | { kind: "directory" }
  | { kind: "other" };

/** What to do with an entry that already exists: update a regular file, or leave the entry alone. */
export type ExistingEntryAction = "replace" | "skip";

// Windows has no O_NOFOLLOW or O_NONBLOCK; there the open may follow a link, so every platform also checks, after the
// open, that the descriptor and the path (lstat again) are still the regular file first seen. O_EXCL (CREATE_NEW on
// Windows) fails on any existing entry, a link included.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
// O_NONBLOCK keeps a FIFO swapped in after the check from blocking the open (ENXIO for a writer); it has no effect on
// a regular file.
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const CREATE_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
// No O_CREAT and no O_TRUNC: the file is truncated only after it is confirmed to be the regular file lstat saw.
const OPEN_EXISTING = constants.O_WRONLY | NO_FOLLOW | NON_BLOCK;
const OPEN_READ = constants.O_RDONLY | NO_FOLLOW | NON_BLOCK;
// Errors that mean the entry changed between the check and the open; the next attempt inspects it again.
const ENTRY_CHANGED = new Set(["ENOENT", "ELOOP", "EMLINK", "ENXIO"]);
const MAX_ATTEMPTS = 3;
const CHANGED = Symbol("entry changed");
type Changed = typeof CHANGED;

export function inspectFinalEntry(filePath: string): FinalEntry {
  const stats = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined) return { kind: "missing" };
  if (stats.isSymbolicLink()) return { kind: "symlink" };
  if (stats.isFile()) return { kind: "file", dev: stats.dev, ino: stats.ino };
  if (stats.isDirectory()) return { kind: "directory" };
  return { kind: "other" };
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isSameFile(stats: BigIntStats | undefined, identity: { dev: bigint; ino: bigint }): boolean {
  return stats !== undefined && stats.isFile() && stats.dev === identity.dev && stats.ino === identity.ino;
}

/** Validates and encodes the content before the file is opened, as `writeFile` does, so bad input never truncates. */
function encodeContent(content: string): Buffer {
  const value: unknown = content;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw Object.assign(new TypeError(`The content must be a string or a Uint8Array; received ${typeof value}.`), {
    code: "ERR_INVALID_ARG_TYPE",
  });
}

/** Runs `body` with `fd` and always closes it. A close failure is reported only when `body` succeeded. */
function withDescriptor<T>(fd: number, body: () => T): T {
  let result: T;
  try {
    result = body();
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Keep the error from `body`.
    }
    throw error;
  }
  closeSync(fd);
  return result;
}

/**
 * Opens the regular file `expected` without following a final link (where the platform can) and runs `body` only after
 * both the descriptor and the path, checked again with `lstat`, are that same file. The second `lstat` catches a link
 * that an open without O_NOFOLLOW followed to the moved original. Returns `CHANGED` when the entry changed.
 */
function withVerifiedFile<T>(
  filePath: string,
  flags: number,
  expected: { dev: bigint; ino: bigint },
  body: (fd: number) => T,
): T | Changed {
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && ENTRY_CHANGED.has(code)) return CHANGED;
    // Without O_NOFOLLOW the open may have followed a link swapped in for the file to an entry it cannot open (EACCES,
    // EPERM). Only an error from the file that was checked, still at the path, is reported as it is.
    if (!isSameFile(lstatSync(filePath, { bigint: true, throwIfNoEntry: false }), expected)) return CHANGED;
    throw error;
  }
  return withDescriptor(fd, () => {
    if (!isSameFile(fstatSync(fd, { bigint: true }), expected)) return CHANGED;
    if (!isSameFile(lstatSync(filePath, { bigint: true, throwIfNoEntry: false }), expected)) return CHANGED;
    return body(fd);
  });
}

/**
 * Creates the file only when no entry of any kind (including a dangling link) exists; `CHANGED` on `EEXIST`. A write
 * or close failure after the create keeps its error and leaves the entry, like `writeFile`: POSIX has no unlink by
 * descriptor, so removing it by path could remove an entry another writer put there.
 */
function createExclusive(filePath: string, data: Buffer): "written" | Changed {
  let fd: number;
  try {
    fd = openSync(filePath, CREATE_EXCLUSIVE, 0o666);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return CHANGED;
    throw error;
  }
  withDescriptor(fd, () => writeFileSync(fd, data));
  return "written";
}

/** Inspects the final entry and runs `attempt`, inspecting again (at most `MAX_ATTEMPTS` times) while it changes. */
function retryWhileChanging<T>(filePath: string, attempt: (entry: FinalEntry) => T | Changed): T {
  for (let count = 1; count <= MAX_ATTEMPTS; count += 1) {
    const result = attempt(inspectFinalEntry(filePath));
    if (result !== CHANGED) return result;
  }
  throw Object.assign(new Error(`The entry at ${filePath} kept changing while it was being accessed.`), { code: "EEXIST" });
}

function notRegularFile(filePath: string, kind: FinalEntry["kind"]): TypeError {
  return new TypeError(`Only a regular file can be used; ${filePath} is a ${kind}.`);
}

/**
 * Writes `content` to `filePath` without following a final symbolic link. A missing target is created exclusively;
 * an existing entry goes to `decide`, which returns `"skip"`, returns `"replace"` for a regular file, or throws. A
 * regular file is updated in place, like `writeFile`, so its owner, mode, hard links, ACLs and extended attributes are
 * kept and the parent directory need not be writable; it is truncated only after it is confirmed to be the file that
 * was checked. The content is validated after `decide` and before any create or open, so invalid content never
 * truncates a file. When the entry changes between the check and the write, it is inspected and decided again. The parent
 * directory must already exist. Ancestor directories are not re-checked here (CLI-3).
 */
export function writeFileNoFollow(
  filePath: string,
  content: string,
  decide: (entry: Exclude<FinalEntry, { kind: "missing" }>) => ExistingEntryAction,
): "written" | "skipped" {
  // Encoded once, only when something is to be written: a skipped or rejected entry reports that first, as before.
  let data: Buffer | undefined;
  const encoded = () => (data ??= encodeContent(content));
  return retryWhileChanging(filePath, (entry) => {
    if (entry.kind === "missing") return createExclusive(filePath, encoded());
    if (decide(entry) === "skip") return "skipped";
    if (entry.kind !== "file") throw notRegularFile(filePath, entry.kind);
    const bytes = encoded();
    return withVerifiedFile(filePath, OPEN_EXISTING, entry, (fd) => {
      ftruncateSync(fd, 0);
      writeFileSync(fd, bytes);
      return "written" as const;
    });
  });
}

/**
 * Reads `filePath` as UTF-8 without following a final symbolic link, or returns `undefined` when nothing is there.
 * `accept` sees each inspected entry first and throws to reject it (it must reject anything but a regular file or a
 * missing entry). When the entry changes between the check and the read, it is inspected and checked again.
 */
export function readFileNoFollow(filePath: string, accept: (entry: FinalEntry) => void): string | undefined {
  return retryWhileChanging(filePath, (entry) => {
    accept(entry);
    if (entry.kind === "missing") return undefined;
    if (entry.kind !== "file") throw notRegularFile(filePath, entry.kind);
    return withVerifiedFile(filePath, OPEN_READ, entry, (fd) => readFileSync(fd, "utf8"));
  });
}
