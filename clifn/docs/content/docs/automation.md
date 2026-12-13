---
title: Subprocesses and scaffolding
description: Execute commands and create files with explicit limits and overwrite policy.
---

`@clifn/core/exec` exports `createExec()`. Call `command(file, args, options)` with a separate executable and argument array. The result includes command, exit code or signal, captured stdout and stderr, timeout state, and duration. Capture defaults to one MiB per stream; set `maxBufferBytes` to change it. Output beyond the limit is dropped from the captured `stdout`/`stderr` without an error or flag, although streaming callbacks still receive every chunk. Timeout defaults to 30 seconds. Pass callbacks or `streamOutput` to observe chunks while the command runs.

```ts
import { createExec } from "@clifn/core/exec";

const result = await createExec().command("git", ["status", "--short"], {
  cwd: process.cwd(),
  timeoutMs: 10_000,
});
if (result.exitCode !== 0) throw new Error(result.stderr);
```

On timeout, `ExecTimeoutError` carries code `CLIFN_EXEC_TIMEOUT` and the partial result. The child receives SIGTERM, then SIGKILL after a short grace period. `runAction()` exposes this service as `ctx.exec` with inherited working directory and environment.

`@clifn/core/scaffold` exports `createScaffold()`. Its `apply()` accepts `mkdir` and `write-file` operations, a working directory, and `dryRun`. Each `write-file` operation sets `ifExists` to `error` (default), `skip`, or `overwrite`. It returns written and skipped paths. The service resolves the real path of the nearest existing path and rejects a target that escapes the configured root, including through an existing symlink. `write-file` never follows a symlink at the target itself, dangling or not. The containment check runs first, so a link that resolves outside the root is rejected with `CLIFN_SCAFFOLD_INVALID_PATH` in every mode. For any other link, `error` reports it as an existing target and `skip` leaves it in place. `overwrite` rejects it with `CLIFN_SCAFFOLD_INVALID_PATH`, and does the same for any other entry that is not a regular file. A new file is created only if no entry of any kind is at the path. An existing regular file is updated in place, keeping its owner and mode, and a link swapped in during the write is never used as the write destination. When the substitution is detected before the descriptor check or exclusive create completes, the entry is inspected again without repeating the containment check, so `error` reports it as an existing target, `skip` skips it and `overwrite` rejects it, wherever it points. A replacement after that point does not receive the write but need not change the reported outcome. On Linux and macOS, directory creation and file opens are relative to a verified directory descriptor. The root and traversed directories are checked before each mutation. A substitution detected at these checks is rejected with `CLIFN_SCAFFOLD_INVALID_PATH`. A completed file write is reported as written even if the path changes afterwards. When running Node with `--permission`, creating directories and creating or updating files require `--allow-addons` and an `--allow-fs-write` grant covering the requested and resolved paths. Skipping or reporting an existing file, or accepting an existing directory, requires only read access.

```ts
import { createScaffold } from "@clifn/core/scaffold";

const result = await createScaffold().apply([
  { kind: "mkdir", path: "src" },
  { kind: "write-file", path: "src/index.ts", content: "export {};\n", ifExists: "skip" },
], { cwd: process.cwd(), dryRun: false });
console.log({ written: result.written, skipped: result.skipped });
```

With `dryRun`, `apply()` writes nothing and returns the planned `written` and `skipped` paths; it does not print them, so display the result yourself before applying it. `ScaffoldError` carries `CLIFN_SCAFFOLD_EXISTS` or `CLIFN_SCAFFOLD_INVALID_PATH`.
