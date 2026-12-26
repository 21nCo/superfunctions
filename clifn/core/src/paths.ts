import { appDirResolver, type AppPathsOptions } from "./app-dirs.js";
import { preparePrivateDirectory } from "./private-directory.js";

export { InvalidAppNameError, InvalidHomeDirectoryError, type AppPathsOptions } from "./app-dirs.js";

/** Per-app directories (D7). Each path ends with the app name segment, or `<app>\State` / `<app>\Cache` on Windows. */
export interface AppPaths {
  readonly config: string;
  readonly state: string;
  readonly cache: string;
}

/**
 * Resolves the config, state and cache directories for `appName` (D7) without touching the filesystem.
 *
 * Linux, macOS and every other POSIX platform use `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`,
 * else `~/.config`, `~/.local/state` and `~/.cache`, each followed by `/<app>`. Windows uses `%APPDATA%\<app>`
 * and `%LOCALAPPDATA%\<app>\State` / `\Cache`, else `<home>\AppData\Roaming` / `<home>\AppData\Local`.
 * Relative or empty environment values fall back to the defaults. A Windows value must be drive-absolute or a
 * UNC `\\server\share` path; device and extended-length prefixes (`\\.\`, `\\?\`) fall back too.
 */
export function resolveAppPaths(appName: string, options: AppPathsOptions = {}): AppPaths {
  const dir = appDirResolver(appName, options);
  return { config: dir("config"), state: dir("state"), cache: dir("cache") };
}

/**
 * Creates `dir` (and missing parents) with mode `0o700` on POSIX when it does not exist, and returns `dir`.
 * An existing directory is left as it is, with its mode. Concurrent calls on the same path both resolve. A symbolic
 * link at `dir`, dangling or not, rejects with code `CLIFN_APP_DIR_SYMLINK` and nothing is created through it; any
 * other non-directory rejects with `ENOTDIR`.
 */
export async function ensureAppDir(dir: string): Promise<string> {
  await preparePrivateDirectory(dir, {
    label: "ensureAppDir",
    symlinkError: () =>
      Object.assign(new Error(`The app directory ${JSON.stringify(dir)} is a symbolic link, so it was not used.`), {
        code: "CLIFN_APP_DIR_SYMLINK",
        path: dir,
      }),
  });
  return dir;
}
