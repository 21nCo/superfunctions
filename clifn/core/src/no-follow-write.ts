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

import { openWindowsFile, type WindowsFile } from "./windows-file.mjs";

/**
 * The entry currently at a write target, read with `lstat` so a final symbolic link, dangling or not, is reported as
 * itself and never followed. A regular file carries its identity so the write can confirm it opened that same file.
 */
export type FinalEntry =
  | { kind: "missing" }
  | { kind: "file"; dev: bigint; ino: bigint; windowsIdentity?: string }
  | { kind: "symlink" }
  | { kind: "directory" }
  | { kind: "other" };

/** What to do with an entry that already exists: update a regular file, or leave the entry alone. */
export type ExistingEntryAction = "replace" | "skip";

export interface WriteDirectory {
  open(file: string, flags: number, mode?: number): number;
  verify(): void;
}

// Windows opens through CreateFileW with FILE_FLAG_OPEN_REPARSE_POINT. POSIX uses O_NOFOLLOW and O_EXCL.
const windows = process.platform === "win32";
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
// O_NONBLOCK keeps a FIFO swapped in after the check from blocking the open (ENXIO for a writer); it has no effect on
// a regular file.
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const CREATE_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
// No O_CREAT and no O_TRUNC: the file is truncated only after it is confirmed to be the regular file lstat saw.
const OPEN_EXISTING = constants.O_WRONLY | NO_FOLLOW | NON_BLOCK;
const OPEN_READ = constants.O_RDONLY | NO_FOLLOW | NON_BLOCK;
// Errors that mean the entry changed between the check and the open; the next attempt inspects it again.
const ENTRY_CHANGED = new Set(["ENOENT", "ELOOP", "EMLINK", "ENXIO", "EISDIR"]);
const MAX_ATTEMPTS = 3;
const CHANGED = Symbol("entry changed");
type Changed = typeof CHANGED;

export function lstatCurrentEntry(filePath: string, verify?: () => void): BigIntStats | undefined {
  try {
    return lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } finally {
    // A directory replacement can make lstat itself fail. Report the replacement before the lookup error.
    verify?.();
  }
}

export function inspectFinalEntry(filePath: string, verify?: () => void): FinalEntry {
  const stats = lstatCurrentEntry(filePath, verify);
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
export function withDescriptor<T>(fd: number, body: (fd: number) => T): T {
  return withClose(() => closeSync(fd), () => body(fd));
}

export function withClose<T>(close: () => void, body: () => T): T {
  let result: T;
  try {
    result = body();
  } catch (error) {
    try {
      close();
    } catch {
      // Keep the error from `body`.
    }
    throw error;
  }
  close();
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
  directory?: WriteDirectory,
): T | Changed {
  let fd: number;
  try {
    fd = (directory?.open ?? openSync)(filePath, flags);
  } catch (error) {
    directory?.verify();
    const code = errorCode(error);
    if (code !== undefined && ENTRY_CHANGED.has(code)) return CHANGED;
    // Without O_NOFOLLOW the open may have followed a link swapped in for the file to an entry it cannot open (EACCES,
    // EPERM). Only an error from the file that was checked, still at the path, is reported as it is.
    if (!isSameFile(lstatCurrentEntry(filePath, directory?.verify), expected)) return CHANGED;
    throw error;
  }
  return withDescriptor(fd, () => {
    if (!isSameFile(fstatSync(fd, { bigint: true }), expected)) return CHANGED;
    if (!isSameFile(lstatCurrentEntry(filePath, directory?.verify), expected)) return CHANGED;
    return body(fd);
  });
}

function withVerifiedWindowsFile<T>(
  path: string,
  mode: "read" | "replace",
  expected: string | undefined,
  body: (file: WindowsFile) => T,
): T | Changed {
  let verified = false;
  try {
    const file = openWindowsFile(path, mode);
    return withClose(file.close, () => {
      verified = file.identity === expected && file.isCurrent();
      return verified ? body(file) : CHANGED;
    });
  } catch (error) {
    if (!verified && (ENTRY_CHANGED.has(errorCode(error) ?? "") || inspectFinalEntry(path).kind !== "file")) return CHANGED;
    throw error;
  }
}

/**
 * Creates the file only when no entry of any kind (including a dangling link) exists; `CHANGED` on `EEXIST`. A write
 * or close failure after the create keeps its error and leaves the entry, like `writeFile`: POSIX has no unlink by
 * descriptor, so removing it by path could remove an entry another writer put there.
 */
function createExclusive(filePath: string, data: Buffer, directory?: WriteDirectory): "written" | Changed {
  if (windows) {
    let file: WindowsFile;
    try {
      file = openWindowsFile(filePath, "create");
    } catch (error) {
      if (errorCode(error) === "EEXIST" || inspectFinalEntry(filePath).kind !== "missing") return CHANGED;
      throw error;
    }
    withClose(file.close, () => file.write(data));
    return "written";
  }
  let fd: number;
  try {
    fd = (directory?.open ?? openSync)(filePath, CREATE_EXCLUSIVE, 0o666);
  } catch (error) {
    directory?.verify();
    if (errorCode(error) === "EEXIST") return CHANGED;
    throw error;
  }
  return withDescriptor(fd, () => {
    if (directory) {
      const opened = fstatSync(fd, { bigint: true });
      const entry = lstatCurrentEntry(filePath, directory.verify);
      if (!isSameFile(entry, opened)) return CHANGED;
    }
    writeFileSync(fd, data);
    return "written";
  });
}

/** Inspects the final entry and runs `attempt`, inspecting again (at most `MAX_ATTEMPTS` times) while it changes. */
function retryWhileChanging<T>(
  filePath: string,
  attempt: (entry: FinalEntry) => T | Changed,
  directory?: WriteDirectory,
): T {
  for (let count = 1; count <= MAX_ATTEMPTS; count += 1) {
    const result = windows ? withWindowsEntry(filePath, attempt) : attempt(inspectFinalEntry(filePath, directory?.verify));
    if (result !== CHANGED) return result;
  }
  throw Object.assign(new Error(`The entry at ${filePath} kept changing while it was being accessed.`), { code: "EEXIST" });
}

// Keep the native classification handle open through the attempt so its file identity cannot be reused.
function withWindowsEntry<T>(path: string, attempt: (entry: FinalEntry) => T | Changed): T | Changed {
  let file: WindowsFile;
  try {
    file = openWindowsFile(path, "identify");
  } catch (error) {
    const entry = inspectFinalEntry(path);
    if (entry.kind !== "file") return attempt(entry);
    if (ENTRY_CHANGED.has(errorCode(error) ?? "")) return CHANGED;
    throw error;
  }
  return withClose(file.close, () => {
    const entry = inspectFinalEntry(path);
    return attempt(entry.kind === "file" ? { ...entry, windowsIdentity: file.identity } : entry);
  });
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
 * directory must already exist. Scaffold supplies a bound directory for POSIX mutations.
 */
export function writeFileNoFollow(
  filePath: string,
  content: string,
  decide: (entry: Exclude<FinalEntry, { kind: "missing" }>) => ExistingEntryAction,
  directory?: WriteDirectory,
): "written" | "skipped" {
  // Encoded once, only when something is to be written: a skipped or rejected entry reports that first, as before.
  let data: Buffer | undefined;
  const encoded = () => (data ??= encodeContent(content));
  return retryWhileChanging(filePath, (entry) => {
    if (entry.kind === "missing") return createExclusive(filePath, encoded(), directory);
    if (decide(entry) === "skip") return "skipped";
    if (entry.kind !== "file") throw notRegularFile(filePath, entry.kind);
    const bytes = encoded();
    if (windows) return withVerifiedWindowsFile(filePath, "replace", entry.windowsIdentity, (file) => {
      file.truncate();
      file.write(bytes);
      return "written" as const;
    });
    return withVerifiedFile(filePath, OPEN_EXISTING, entry, (fd) => {
      ftruncateSync(fd, 0);
      writeFileSync(fd, bytes);
      return "written" as const;
    }, directory);
  }, directory);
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
    if (windows) return withVerifiedWindowsFile(filePath, "read", entry.windowsIdentity, (file) => file.read().toString("utf8"));
    return withVerifiedFile(filePath, OPEN_READ, entry, (fd) => readFileSync(fd, "utf8"));
  });
}
