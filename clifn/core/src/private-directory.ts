// The no-follow check for per-user directories (CLI-31, CLI-67). Internal: not in the package's exports.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";

/** What the owner of a directory reports: its own error for a symbolic link, and its name for the `ENOTDIR` message. */
export interface PrivateDirectoryOwner {
  label: string;
  symlinkError(): Error;
}

/**
 * Creates `requested` (and missing parents) with mode `0o700`, then checks the final entry with `lstat`, which never
 * follows a link: a symbolic link there, dangling or not, is rejected with the owner's error and nothing is created
 * through it. A non-directory is rejected with `ENOTDIR`. A real directory that already exists is used as it is; its
 * permissions are the caller's to manage. Only a directory this call created is set to `0o700`. A cooperating process
 * creating the same directory at the same time is tolerated.
 */
export function preparePrivateDirectory(requested: string, owner: PrivateDirectoryOwner): void {
  const directory = finalDirectoryPath(requested);
  const parent = path.dirname(directory);
  let created = false;
  try {
    // Only a missing parent is created: a recursive mkdir that reaches a drive root can fail on Windows (EPERM).
    if (parent !== directory && lstatSync(parent, { throwIfNoEntry: false }) === undefined) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    // Not recursive, so success means this call made the final directory, not just an ancestor.
    mkdirSync(directory, { mode: 0o700 });
    created = true;
  } catch (error) {
    // A dangling link at the final entry fails `mkdir`: report it as a link. A real directory already there is used
    // whatever `mkdir` reported (a Windows drive root gives EPERM, not EEXIST). EEXIST otherwise means a non-directory,
    // which the check below reports.
    const existing = lstatSync(directory, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) throw owner.symlinkError();
    if (!existing?.isDirectory() && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(directory);
  if (info.isSymbolicLink()) throw owner.symlinkError();
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, ${owner.label} '${directory}'`), {
      code: "ENOTDIR",
      path: directory,
    });
  }
  if (created) chmodSync(directory, 0o700);
}

/**
 * The directory with empty and `.` segments removed, so `lstat` sees its real last entry: `config/` or `config/.`
 * would resolve a link at `config` before the check. `..` segments are kept, so the filesystem resolves them. An empty
 * string stays empty, which `mkdir` rejects, rather than becoming the working directory.
 */
export function finalDirectoryPath(directory: string, platformPath: typeof path.posix = path): string {
  const { root } = platformPath.parse(directory);
  const separators = platformPath.sep === "\\" ? /[\\/]+/ : /\/+/;
  const segments = directory.slice(root.length).split(separators).filter((segment) => segment !== "" && segment !== ".");
  if (segments.length > 0) return root + segments.join(platformPath.sep);
  return root || (directory === "" ? "" : ".");
}
