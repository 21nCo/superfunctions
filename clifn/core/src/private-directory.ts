// The no-follow check for per-user directories (CLI-31, CLI-67). Internal: not in the package's exports.
import { chmodSync, lstatSync, mkdirSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";

/** What the owner of a directory reports: its own error for a symbolic link, and its name for the `ENOTDIR` message. */
export interface PrivateDirectoryOwner {
  label: string;
  symlinkError(): Error;
}

/** One filesystem call of the check. Its result, or its error, is handed back to `directorySteps`. */
type Step = { call: "lstat" | "mkdir" | "mkdirParents" | "chmod"; path: string };
type Steps<T> = Generator<Step, T, Stats | undefined>;

/** The entry at `path` itself, or undefined when there is none. */
function* entryAt(path: string): Steps<Stats | undefined> {
  try {
    return yield { call: "lstat", path };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The check itself, written once for the synchronous and the asynchronous form below. */
function* directorySteps(requested: string, owner: PrivateDirectoryOwner): Steps<void> {
  const directory = finalDirectoryPath(requested);
  const parent = path.dirname(directory);
  let created = false;
  try {
    // Only a missing parent is created: a recursive mkdir that reaches a drive root can fail on Windows (EPERM).
    if (parent !== directory && (yield* entryAt(parent)) === undefined) {
      yield { call: "mkdirParents", path: parent };
    }
    // Not recursive, so success means this call made the final directory, not just an ancestor.
    yield { call: "mkdir", path: directory };
    created = true;
  } catch (error) {
    // A dangling link at the final entry fails `mkdir`: report it as a link. A real directory already there is used
    // whatever `mkdir` reported (a Windows drive root gives EPERM, not EEXIST). EEXIST otherwise means a non-directory,
    // which the check below reports.
    const existing = yield* entryAt(directory);
    if (existing?.isSymbolicLink()) throw owner.symlinkError();
    if (!existing?.isDirectory() && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = yield { call: "lstat", path: directory };
  if (info?.isSymbolicLink()) throw owner.symlinkError();
  if (!info?.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, ${owner.label} '${directory}'`), {
      code: "ENOTDIR",
      path: directory,
    });
  }
  if (created) yield { call: "chmod", path: directory };
}

function performSync({ call, path }: Step): Stats | undefined {
  if (call === "lstat") return lstatSync(path);
  if (call === "chmod") chmodSync(path, 0o700);
  else mkdirSync(path, { recursive: call === "mkdirParents", mode: 0o700 });
  return undefined;
}

async function perform({ call, path }: Step): Promise<Stats | undefined> {
  if (call === "lstat") return lstat(path);
  if (call === "chmod") await chmod(path, 0o700);
  else await mkdir(path, { recursive: call === "mkdirParents", mode: 0o700 });
  return undefined;
}

/**
 * Creates `requested` (and missing parents) with mode `0o700`, then checks the final entry with `lstat`, which never
 * follows a link: a symbolic link there, dangling or not, is rejected with the owner's error and nothing is created
 * through it. A non-directory is rejected with `ENOTDIR`. A real directory that already exists is used as it is; its
 * permissions are the caller's to manage. Only a directory this call created is set to `0o700`. A cooperating process
 * creating the same directory at the same time is tolerated.
 */
export function preparePrivateDirectorySync(requested: string, owner: PrivateDirectoryOwner): void {
  const steps = directorySteps(requested, owner);
  let step = steps.next();
  while (!step.done) {
    let result: Stats | undefined;
    try {
      result = performSync(step.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(result);
  }
}

/** `preparePrivateDirectorySync` without blocking the event loop, for callers that run beside the command's work. */
export async function preparePrivateDirectory(requested: string, owner: PrivateDirectoryOwner): Promise<void> {
  const steps = directorySteps(requested, owner);
  let step = steps.next();
  while (!step.done) {
    let result: Stats | undefined;
    try {
      result = await perform(step.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(result);
  }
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
