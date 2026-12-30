// The no-follow check for per-user directories (CLI-31, CLI-67). Internal: not in the package's exports.
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  type BigIntStats,
} from "node:fs";
import { chmod, lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** What the owner of a directory reports: its own error for a symbolic link, and its name for the `ENOTDIR` message. */
export interface PrivateDirectoryOwner {
  label: string;
  symlinkError(): Error;
}

/**
 * One filesystem call of the check. Its result, or its error, is handed back to `directorySteps`. The `Handle` calls
 * act on the directory the last `openHandle` opened.
 */
type Step = {
  call: "lstat" | "mkdir" | "mkdirParents" | "chmod" | "openHandle" | "statHandle" | "chmodHandle" | "closeHandle";
  path: string;
};
type Steps<T> = Generator<Step, T, BigIntStats | undefined>;

const PRIVATE_MODE = 0o700;
/** Opens a directory without following a link. The flags are missing on Windows, which does not use the handle. */
const DIRECTORY_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** The entry at `path` itself, or undefined when there is none. */
function* entryAt(path: string): Steps<BigIntStats | undefined> {
  try {
    return yield { call: "lstat", path };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Sets the mode of the directory just created and checked, through a handle on it, so an entry that replaced it in the
 * meantime keeps its mode: a link there is reported as a link, anything else as a plain error.
 */
function* makePrivate(directory: string, checked: BigIntStats, owner: PrivateDirectoryOwner): Steps<void> {
  if (process.platform === "win32") {
    yield { call: "chmod", path: directory };
    return;
  }
  try {
    yield { call: "openHandle", path: directory };
  } catch (error) {
    if ((yield* entryAt(directory))?.isSymbolicLink()) throw owner.symlinkError();
    throw error;
  }
  try {
    const opened = yield { call: "statHandle", path: directory };
    if (opened?.dev !== checked.dev || opened.ino !== checked.ino) {
      if ((yield* entryAt(directory))?.isSymbolicLink()) throw owner.symlinkError();
      throw new Error(`The ${owner.label} '${directory}' was replaced while it was being created, so it was not used.`);
    }
    // Usually `mkdir` already gave these rights. Node's permission model refuses every change through a handle, so one is
    // made only when it is needed: a setgid bit inherited from the parent gives nobody access and stays.
    if ((opened.mode & 0o777n) !== BigInt(PRIVATE_MODE)) yield { call: "chmodHandle", path: directory };
  } finally {
    yield { call: "closeHandle", path: directory };
  }
}

/** The check itself, written once for the synchronous and the asynchronous form below. */
function* directorySteps(requested: string, owner: PrivateDirectoryOwner): Steps<void> {
  const directory = finalDirectoryPath(requested);
  const parent = path.dirname(directory);
  let created = false;
  try {
    // Not recursive, so success means this call made the final directory, not just an ancestor.
    try {
      yield { call: "mkdir", path: directory };
    } catch (error) {
      // Only a missing parent is created, and an existing one is not looked at: Node's permission model may grant the
      // directory alone, and a recursive mkdir that reaches a drive root can fail on Windows (EPERM).
      if (parent === directory || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      yield { call: "mkdirParents", path: parent };
      yield { call: "mkdir", path: directory };
    }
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
  if (created) yield* makePrivate(directory, info, owner);
}

/** Performs the steps of one check synchronously. */
function syncPerformer(): (step: Step) => BigIntStats | undefined {
  let handle = -1;
  return ({ call, path }) => {
    switch (call) {
      case "lstat": return lstatSync(path, { bigint: true });
      case "statHandle": return fstatSync(handle, { bigint: true });
      case "openHandle": handle = openSync(path, DIRECTORY_FLAGS); break;
      case "chmodHandle": fchmodSync(handle, PRIVATE_MODE); break;
      case "closeHandle": closeSync(handle); break;
      case "chmod": chmodSync(path, PRIVATE_MODE); break;
      default: mkdirSync(path, { recursive: call === "mkdirParents", mode: PRIVATE_MODE });
    }
    return undefined;
  };
}

/** Performs the steps of one check without blocking the event loop. */
function asyncPerformer(): (step: Step) => Promise<BigIntStats | undefined> {
  let handle: FileHandle | undefined;
  return async ({ call, path }) => {
    switch (call) {
      case "lstat": return lstat(path, { bigint: true });
      case "statHandle": return handle?.stat({ bigint: true });
      case "openHandle": handle = await open(path, DIRECTORY_FLAGS); break;
      case "chmodHandle": await handle?.chmod(PRIVATE_MODE); break;
      case "closeHandle": await handle?.close(); break;
      case "chmod": await chmod(path, PRIVATE_MODE); break;
      default: await mkdir(path, { recursive: call === "mkdirParents", mode: PRIVATE_MODE });
    }
    return undefined;
  };
}

/**
 * Creates `requested` (and missing parents) with mode `0o700`, then checks the final entry with `lstat`, which never
 * follows a link: a symbolic link there, dangling or not, is rejected with the owner's error and nothing is created
 * through it. A non-directory is rejected with `ENOTDIR`. A real directory that already exists is used as it is; its
 * permissions are the caller's to manage. Only when this call created the directory is it set to `0o700`, through a
 * handle on the entry `lstat` checked; an entry that takes its place after that check keeps its mode and the call
 * fails. Missing parents are requested with `0o700`, less what the umask removes. A cooperating process creating the
 * same directory at the same time is tolerated.
 */
export function preparePrivateDirectorySync(requested: string, owner: PrivateDirectoryOwner): void {
  const steps = directorySteps(requested, owner);
  const perform = syncPerformer();
  let step = steps.next();
  while (!step.done) {
    let result: BigIntStats | undefined;
    try {
      result = perform(step.value);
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
  const perform = asyncPerformer();
  let step = steps.next();
  while (!step.done) {
    let result: BigIntStats | undefined;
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
