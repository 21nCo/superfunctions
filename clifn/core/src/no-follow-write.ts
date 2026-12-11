import { type BigIntStats, closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";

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

// Windows has no O_NOFOLLOW or O_NONBLOCK; there the lstat check, the dev/ino comparison before any truncation, and
// O_EXCL (CREATE_NEW, which fails on any existing entry) apply.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const CREATE_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
// No O_CREAT and no O_TRUNC: the file is truncated only after fstat confirms it is the regular file lstat saw. O_NONBLOCK
// keeps a FIFO swapped in after the check from blocking the open (ENXIO); it has no effect on a regular file.
const OPEN_EXISTING = constants.O_WRONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
// Errors that mean the entry changed between the check and the open; the next attempt inspects it again.
const ENTRY_CHANGED = new Set(["ENOENT", "ELOOP", "EMLINK", "ENXIO"]);
const MAX_ATTEMPTS = 3;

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

function isSameFile(stats: BigIntStats, identity: { dev: bigint; ino: bigint }): boolean {
  return stats.isFile() && stats.dev === identity.dev && stats.ino === identity.ino;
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

/** Removes the file this writer created, and only if the entry at the path is still that file. */
function removeCreatedFile(filePath: string, created: { dev: bigint; ino: bigint }): void {
  try {
    const current = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (current !== undefined && isSameFile(current, created)) unlinkSync(filePath);
  } catch {
    // The entry is already gone, or cannot be checked; leave it.
  }
}

/** Creates the file only when no entry of any kind (including a dangling link) exists. Returns false on `EEXIST`. */
function createExclusive(filePath: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, CREATE_EXCLUSIVE, 0o666);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  let created: BigIntStats | undefined;
  try {
    withDescriptor(fd, () => {
      created = fstatSync(fd, { bigint: true });
      writeFileSync(fd, content, "utf8");
    });
  } catch (error) {
    if (created !== undefined) removeCreatedFile(filePath, created);
    throw error;
  }
  return true;
}

/**
 * Updates an existing regular file in place, like `writeFile`, so its owner, mode, hard links, ACLs and extended
 * attributes are kept and the parent directory need not be writable. The open does not follow a final link and the
 * file is truncated only after `fstat` shows it is the file `lstat` saw. Returns false when the entry changed first.
 */
function updateRegularFile(filePath: string, content: string, expected: { dev: bigint; ino: bigint }): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, OPEN_EXISTING);
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && ENTRY_CHANGED.has(code)) return false;
    throw error;
  }
  return withDescriptor(fd, () => {
    if (!isSameFile(fstatSync(fd, { bigint: true }), expected)) return false;
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf8");
    return true;
  });
}

/**
 * Writes `content` to `filePath` without following a final symbolic link. A missing target is created exclusively;
 * an existing entry goes to `decide`, which returns `"skip"`, returns `"replace"` for a regular file, or throws. When
 * the entry changes between the check and the write, it is inspected and decided again. The parent directory must
 * already exist. Ancestor directories are not re-checked here (CLI-3).
 */
export function writeFileNoFollow(
  filePath: string,
  content: string,
  decide: (entry: Exclude<FinalEntry, { kind: "missing" }>) => ExistingEntryAction,
): "written" | "skipped" {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const entry = inspectFinalEntry(filePath);
    if (entry.kind === "missing") {
      if (createExclusive(filePath, content)) return "written";
      continue;
    }
    if (decide(entry) === "skip") return "skipped";
    if (entry.kind !== "file") {
      throw new TypeError(`Only a regular file can be replaced; ${filePath} is a ${entry.kind}.`);
    }
    if (updateRegularFile(filePath, content, entry)) return "written";
  }
  throw Object.assign(new Error(`The entry at ${filePath} kept changing while it was being written.`), { code: "EEXIST" });
}
