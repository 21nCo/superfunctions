import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * The entry currently at a write target, read with `lstat` so a final symbolic link, dangling or not, is reported as
 * itself and never followed.
 */
export type FinalEntry =
  | { kind: "missing" }
  | { kind: "file"; mode: number }
  | { kind: "symlink" }
  | { kind: "directory" }
  | { kind: "other" };

/** What to do with an entry that already exists: replace a regular file, or leave the entry alone. */
export type ExistingEntryAction = "replace" | "skip";

// Windows has no O_NOFOLLOW; there the lstat check and O_EXCL (CREATE_NEW, which fails on any existing entry) apply.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const CREATE_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
const MAX_ATTEMPTS = 3;

export function inspectFinalEntry(filePath: string): FinalEntry {
  const stats = lstatSync(filePath, { throwIfNoEntry: false });
  if (stats === undefined) return { kind: "missing" };
  if (stats.isSymbolicLink()) return { kind: "symlink" };
  if (stats.isFile()) return { kind: "file", mode: stats.mode & 0o7777 };
  if (stats.isDirectory()) return { kind: "directory" };
  return { kind: "other" };
}

function isErrorCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function removeQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // The entry is already gone, or was replaced by one this writer must not touch.
  }
}

function writeNewFile(filePath: string, content: string, mode: number, chmod: boolean): void {
  const fd = openSync(filePath, CREATE_EXCLUSIVE, mode);
  try {
    if (chmod) fchmodSync(fd, mode);
    writeFileSync(fd, content, "utf8");
  } catch (error) {
    closeSync(fd);
    removeQuietly(filePath);
    throw error;
  }
  closeSync(fd);
}

/** Creates the file only when no entry of any kind (including a dangling link) exists. Returns false on `EEXIST`. */
function createExclusive(filePath: string, content: string): boolean {
  try {
    writeNewFile(filePath, content, 0o666, false);
    return true;
  } catch (error) {
    if (isErrorCode(error, "EEXIST")) return false;
    throw error;
  }
}

/**
 * Writes a sibling temporary file with the existing mode and renames it over the target. `rename` replaces the
 * directory entry itself, so a link or hard link substituted after the check is replaced, not written through.
 */
function replaceRegularFile(filePath: string, content: string, mode: number): void {
  // Like an in-place write, a file the caller may not write to is refused (EACCES), even though rename would succeed.
  accessSync(filePath, constants.W_OK);
  const temporary = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  writeNewFile(temporary, content, mode, true);
  try {
    renameSync(temporary, filePath);
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  }
}

/**
 * Writes `content` to `filePath` without following a final symbolic link. A missing target is created exclusively;
 * an existing entry goes to `decide`, which returns `"skip"`, returns `"replace"` for a regular file, or throws. The
 * parent directory must already exist. Ancestor directories are not re-checked here (CLI-3).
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
    replaceRegularFile(filePath, content, entry.mode);
    return "written";
  }
  throw Object.assign(new Error(`The entry at ${filePath} kept changing while it was being written.`), { code: "EEXIST" });
}
