# Migrating an existing project

1. Preserve all existing scripts and Compose data.
2. Run `devfn init`, inspect confirmed versus proposed detections, then rerun with `--yes` only when the preview is truthful.
3. Edit the manifest so every command, dependency, port, profile, and health check is explicit.
4. Run `devfn doctor --trust`; address missing runtimes and exact-port conflicts.
5. Before the first start, back up every pre-existing file targeted by `environmentOutputs[].path`; DevFn overwrites configured outputs and cannot restore prior contents.
6. Start with a minimal profile and compare it with the existing manual startup flow.
7. Add full, OAuth, test, or docs profiles incrementally. Public tunnels must remain explicit.
8. Verify `devfn down` preserves databases and volumes before adopting it as the daily command.

Existing receipts, leases and routes belong to the default runtime, which keeps the v0.1 instance identity, so upgrading adopts a running lifecycle as it is. Before starting a named runtime (`--runtime <name>`) beside it, give every `environmentOutputs[].path` a `{runtime}` file-name token and choose `artifacts` for Wrangler, Xcode and extfn processes.

Rollback by running `devfn down` (and `devfn down --runtime <name>` for each runtime `devfn runtimes` lists), then inspect `runtimeDir` and every `environmentOutputs[].path` in the manifest before removing generated files. The default generated location is `.devfn/`, but custom paths may live elsewhere. Preserve any target that existed before DevFn adoption; cleanup does not know whether a configured output replaced user-owned content. Finally remove the DevFn manifest and continue using the preserved original scripts. Docker volumes and source configuration are not deleted.

## Changed `logs --json` shape

`devfn logs --json` used to emit a bare map of process names to log text. It now emits `{ "ok": true, "runtime": <name or null>, "logs": { <name>: <text> } }`, so a process named `ok` cannot collide with the result field. Read `logs[<name>]` instead of `<name>`; the old shape is not kept behind a flag.

## Repeated startup, shutdown and exit codes

An unchanged healthy runtime now returns its existing receipt from `up` with `alreadyRunning: true` and exit 0. Scripts that used `DEVFN_ALREADY_RUNNING` can use that field and compare the `invocationId`. A profile with public exposure needs `--allow-public` on every `up`, also when it already runs; without it `up` exits 1 with `DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED` and leaves the runtime running. Review a changed manifest and approve it with `--trust` as usual. If `up` reports `DEVFN_RUNTIME_DRIFT`, use `restart` with the same selectors to apply the change. If it reports `DEVFN_RUNTIME_NOT_READY`, inspect `status` and use an explicit `down` or `restart` to recover the selected runtime.

`down` on a missing or stopped runtime now exits 0 with `{ "ok": true, "state": "stopped", "alreadyStopped": true, "runtime": "default" }` for the default runtime. If other runtimes have live receipts, their names appear in `otherRuntimes`. `logs <name>` exits 1 with `DEVFN_LOG_SOURCE_NOT_FOUND` for a name absent from the receipt and lists available names. A known source with no log output still exits 0.

The same applies to `@devfn/core`: `DevFnOrchestrator.up` resolves with `alreadyRunning: true` instead of rejecting, and rejects with `DEVFN_RUNTIME_DRIFT` or `DEVFN_RUNTIME_NOT_READY` instead of replacing a changed or degraded runtime unless `replace: true` is given. For a public profile, `up` needs `allowPublic: true` on every call. `down` resolves with `alreadyStopped: true` and no receipt fields when nothing runs. For a runtime whose receipt is gone but whose public routes still await withdrawal, it resolves with `state: "degraded"`, `runtime` and `cleanup` only. `up --rerun-task` on a ready runtime still fails with `DEVFN_ALREADY_RUNNING`; use `restart --rerun-task`.

Text and JSON use the same exit codes. `status` exits 0 for `ready` or `stopped`, 2 for `degraded` or `failed`, and 3 for `planning`, `starting` or `stopping`. `down` exits 2 when cleanup leaves the runtime degraded. `up` and `restart` exit 2 if their result is degraded. Command errors use exit 1. `doctor` still exits 1 when `ok` is false.
