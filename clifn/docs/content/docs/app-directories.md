---
title: App directories
description: Find per-user config, state and cache paths on Linux, macOS and Windows.
---

Use the same app name for your settings, credentials and update check. Pick one lowercase path segment such as `my-cli`, even when the npm name is scoped. Start with a letter or digit and use up to 64 characters from `a-z`, `0-9`, `.`, `_` and `-`. For Windows, also avoid trailing dots and device names such as `nul` or `con.txt`. Invalid names throw `CLIFN_INVALID_APP_NAME`.

| Purpose | Linux and macOS | Windows |
| --- | --- | --- |
| Config and preferences | `$XDG_CONFIG_HOME/<app>` or `~/.config/<app>` | `%APPDATA%\<app>` or `~\AppData\Roaming\<app>` |
| State that persists between runs | `$XDG_STATE_HOME/<app>` or `~/.local/state/<app>` | `%LOCALAPPDATA%\<app>\State` or `~\AppData\Local\<app>\State` |
| Discardable cache | `$XDG_CACHE_HOME/<app>` or `~/.cache/<app>` | `%LOCALAPPDATA%\<app>\Cache` or `~\AppData\Local\<app>\Cache` |

Empty or relative overrides fall back to the home-based paths. Windows roots can be drive-absolute or UNC shares. Drive-relative, device and extended-length paths fall back to the defaults. If a fallback needs a home directory and it is unusable, resolution throws `CLIFN_INVALID_HOME_DIRECTORY`.

`resolveAppPaths` only computes names. Call `ensureAppDir` before writing your own files. On POSIX, a directory it creates gets mode `0700`; the call fails if the umask removes the owner's read right. Missing parents are requested with mode `0700` too, but the system's umask can take rights away from them. It accepts an existing directory without changing its mode and reports `ENOTDIR` for a file at the target.

## Linked directories

The callers in the table below do not write per-user files through a symbolic link at the app directory itself, whether or not the link's target exists. For `createProjectConfig`, this covers the config directory it derives from `{ appName }`, not a file location you name yourself with `path` or `cwd`. If a dotfiles manager links `~/.config/my-cli`, replace the link with a real directory. A link higher up, such as `~/.config`, still works.

| Caller | Result for a linked directory |
| --- | --- |
| `ensureAppDir` | Rejects with code `CLIFN_APP_DIR_SYMLINK` |
| `createProjectConfig({ appName })` | `write` and `set` throw `InvalidConfigError`, also for a linked subdirectory named in `fileName` |
| `createCredentialStore` | Writes throw `CLIFN_CREDENTIAL_DIRECTORY_SYMLINK` |
| `@clifn/core/auth` | Rejects with code `credential_directory_symlink`; `login` does so before it contacts the issuer |
| Update check | Skips its cache and lets the command continue. The notice can repeat from one run to the next |

## Save a setting

`createProjectConfig({ appName })` uses `<config>/config.json`, or the name passed as `fileName` within that directory. `createCredentialStore({ appName })` uses `<config>/credentials`. Calling either without arguments keeps its older Conduct default. The [configuration guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/configuration.md) describes the explicit-path and project-local forms.

This example redirects the settings store to a disposable config directory on each platform.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectConfig } from "@clifn/core/config";

const root = mkdtempSync(join(tmpdir(), "my-cli-config-"));
try {
  const settings = createProjectConfig({
    appName: "my-cli",
    env: { XDG_CONFIG_HOME: root, APPDATA: root },
  });
  settings.set("theme", "dark");
  assert.equal(settings.get("theme"), "dark");
  assert.equal(settings.path, join(root, "my-cli", "config.json"));
} finally {
  rmSync(root, { recursive: true, force: true });
}
```

Omit the `env` override in production to use the user's config directory.
