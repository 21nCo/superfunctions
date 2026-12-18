import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, parse, sep } from "node:path";
import ini from "ini";
import {
  APP_FORM_KEYS,
  appConfigFile,
  InvalidStoreOptionsError,
  selectStoreForm,
  storeFilePath,
  type StoreAppPathsOptions,
} from "./store-options.js";

export { InvalidStoreOptionsError };

export interface CredentialProfile {
  backend: string;
  key: string;
}

export interface CredentialStore {
  readonly path: string;
  getProfile(name: string): CredentialProfile;
  setProfile(name: string, profile: CredentialProfile): void;
  hasProfile(name: string): boolean;
  listProfiles(): string[];
  removeProfile(name: string): void;
}

export class MissingProfileError extends Error {
  readonly profile: string;
  readonly filePath: string;
  readonly code = "CLIFN_MISSING_PROFILE";

  constructor(profile: string, filePath: string) {
    super(`Profile "${profile}" was not found in credentials file: ${filePath}`);
    this.name = "MissingProfileError";
    this.profile = profile;
    this.filePath = filePath;
  }
}

/** Stable codes of the credential store's own failures. Each error's message is its code, as before `code` existed. */
export type CredentialErrorCode =
  | "CLIFN_CREDENTIAL_STORE_BUSY"
  | "CLIFN_CREDENTIAL_SYMLINK"
  | "CLIFN_CREDENTIAL_DIRECTORY_SYMLINK"
  | "CLIFN_INVALID_PROFILE_NAME";

function credentialError(code: CredentialErrorCode, options?: ErrorOptions): Error & { code: CredentialErrorCode } {
  return Object.assign(new Error(code, options), { code });
}

const defaultCredentialsPath = (): string => join(homedir(), ".conduct", "credentials");

/**
 * The Conduct default, captured at import as before (D2). When the home directory cannot be read at import, loading
 * the module still succeeds (so the other forms work) and the first call without an argument computes it instead.
 */
const DEFAULT_CREDENTIALS_PATH = ((): string | undefined => {
  try {
    return defaultCredentialsPath();
  } catch {
    return undefined;
  }
})();

function readProfiles(path: string): Record<string, CredentialProfile> {
  if (!existsSync(path)) {
    return Object.create(null);
  }

  if (lstatSync(path).isSymbolicLink()) throw credentialError("CLIFN_CREDENTIAL_SYMLINK");
  const raw = readFileSync(path, "utf8");
  const parsed = ini.parse(raw) as Record<string, unknown>;
  const out: Record<string, CredentialProfile> = Object.create(null);

  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) {
      continue;
    }
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.backend === "string" && typeof candidate.key === "string") {
      out[name] = {
        backend: candidate.backend,
        key: candidate.key,
      };
    }
  }

  return out;
}

function writeProfiles(path: string, profiles: Record<string, CredentialProfile>): void {
  const serialized = ini.stringify(profiles);
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temporary, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/**
 * Creates the credentials directory (and missing parents) with mode `0o700`, then checks the final entry with `lstat`,
 * which never follows a link: a symbolic link there, dangling or not, is rejected and nothing is written through it.
 * A real directory that already exists is used as it is; its permissions are the caller's to manage. Only a directory
 * this call created is set to `0o700`. A cooperating writer creating the same directory at the same time is tolerated.
 */
function prepareCredentialsDirectory(path: string): void {
  const directory = finalDirectoryPath(dirname(path));
  const parent = dirname(directory);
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
    if (existing?.isSymbolicLink()) throw credentialError("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
    if (!existing?.isDirectory() && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(directory);
  if (info.isSymbolicLink()) throw credentialError("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, credentials directory '${directory}'`), {
      code: "ENOTDIR",
      path: directory,
    });
  }
  if (created) chmodSync(directory, 0o700);
}

const PATH_SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;

/**
 * The directory with empty and `.` segments removed, so `lstat` sees its real last entry: `config/` or `config/.`
 * would resolve a link at `config` before the check. `..` segments are kept, so the filesystem resolves them.
 */
function finalDirectoryPath(directory: string): string {
  const { root } = parse(directory);
  const segments = directory.slice(root.length).split(PATH_SEPARATORS).filter((segment) => segment !== "" && segment !== ".");
  return segments.length > 0 ? root + segments.join(sep) : root || ".";
}

/** Exclusive read-modify-write lock. A crashed writer leaves a detectable lock, never lost updates. */
function mutateProfiles(path: string, change: (profiles: Record<string, CredentialProfile>) => void): void {
  prepareCredentialsDirectory(path);
  let fd: number;
  try { fd = openSync(`${path}.lock`, 'wx', 0o600); }
  catch (cause) { throw credentialError('CLIFN_CREDENTIAL_STORE_BUSY', { cause }); }
  try { const profiles = readProfiles(path); change(profiles); writeProfiles(path, profiles); }
  finally { closeSync(fd); unlinkSync(`${path}.lock`); }
}

/**
 * `{ appName }` stores credentials at `<config>/credentials` from `resolveAppPaths(appName)` on the current platform,
 * passing `env` and `homedir` through. `{ path }` is the same as passing the path string. Only own properties are
 * read (enumerable or not), once. `appName` or `path` must be a string; `env` or `homedir` set to `undefined` takes its
 * default. A key of another form or an unknown key throws `InvalidStoreOptionsError`.
 */
export type CredentialStoreOptions =
  | ({ appName: string; path?: never } & StoreAppPathsOptions)
  | { path: string; appName?: never };

function resolveCredentialsPath(pathOrOptions: string | CredentialStoreOptions | undefined): string {
  if (pathOrOptions === undefined) {
    return DEFAULT_CREDENTIALS_PATH ?? defaultCredentialsPath();
  }
  if (typeof pathOrOptions !== "object" || pathOrOptions === null) {
    // A string, and any other non-object a JavaScript caller passes, is used as the path exactly as before 0.3.0.
    return pathOrOptions as string;
  }
  const { form, options } = selectStoreForm(pathOrOptions, [
    { form: "app", selector: "appName", allowed: APP_FORM_KEYS },
    { form: "path", selector: "path", allowed: ["path"] },
  ]);
  return form === "path" ? storeFilePath(options.path as string) : appConfigFile(options, "credentials");
}

/**
 * A path string, `{ path }`, or `{ appName }` (see `CredentialStoreOptions`). Without an argument the store keeps
 * the Conduct default `~/.conduct/credentials` (D2).
 */
export function createCredentialStore(pathOrOptions?: string | CredentialStoreOptions): CredentialStore {
  const path = resolveCredentialsPath(pathOrOptions);
  return {
    path,
    getProfile(name: string): CredentialProfile {
      const profiles = readProfiles(path);
      const profile = profiles[name];
      if (!profile) {
        throw new MissingProfileError(name, path);
      }
      return profile;
    },
    setProfile(name: string, profile: CredentialProfile): void {
      if (!name || ["__proto__", "constructor", "prototype"].includes(name)) throw credentialError("CLIFN_INVALID_PROFILE_NAME");
      mutateProfiles(path, profiles => { Object.defineProperty(profiles, name, { value: profile, enumerable: true, configurable: true, writable: true }); });
    },
    hasProfile(name: string): boolean {
      const profiles = readProfiles(path);
      return Boolean(profiles[name]);
    },
    listProfiles(): string[] {
      const profiles = readProfiles(path);
      return Object.keys(profiles);
    },
    removeProfile(name: string): void {
      mutateProfiles(path, profiles => { delete profiles[name]; });
    },
  };
}
