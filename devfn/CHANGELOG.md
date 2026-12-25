# DevFn changelog

Covers the `@devfn/*` packages, which are released together. A package that is not listed under a release did not change.

## @devfn/testing 0.1.2

Only `@devfn/testing` changed. It now depends on the packages of DevFn 0.3.0.

### Changed

- The networking qualification checks expect DevFn 0.3.0: a second `up` returns the running lifecycle, `status` and `down` use their new exit codes, and an interrupted start is recovered with `restart` (DEV-24).
- A qualification run also stops the proxy supervisor it started (DEV-115).

## 0.3.0

`@devfn/cli`, `@devfn/core` and `@devfn/proxy` 0.3.0, `@devfn/ports` 0.2.4, `@devfn/processes` 0.1.5 and `@devfn/compose` 0.1.5 (dependency versions only).

Scripts that check exit codes or error codes, and code that calls `@devfn/core` directly, need the steps in [Repeated startup, shutdown and exit codes](cli/MIGRATION.md#repeated-startup-shutdown-and-exit-codes).

### Added

- `devfn attach <name> --port <port>`, and `attach` from `@devfn/proxy/attach` for apps that bundle DevFn, give a running app the address `https://<name>.localhost` and return the URL to open. The address has a port until port 443 is set up (DEV-135).
- `devfn setup` asks once for what addresses without a port need. Apps that bundle DevFn call `ensurePlainNames` with `interactive: true` and pass its result to `attach` as `plainNames`; without the setup, `attach` then returns an address with the app's own port (DEV-136).
- Apps that bundle different DevFn versions share one local proxy when their versions and port settings are compatible (DEV-136).

### Changed

- `up` on a healthy, unchanged runtime succeeds with `alreadyRunning: true` instead of failing with `DEVFN_ALREADY_RUNNING`. `up --rerun-task` on a ready runtime still fails that way; use `restart --rerun-task` (DEV-24).
- `up` refuses a changed or unhealthy runtime with `DEVFN_RUNTIME_DRIFT` or `DEVFN_RUNTIME_NOT_READY` instead of replacing it. Use `devfn restart`, or `replace: true` in `@devfn/core` (DEV-24).
- `down` succeeds with `alreadyStopped: true` when nothing runs and nothing is left to clean up (DEV-24).
- `status` exits 2 for a degraded or failed runtime and 3 while it is planning, starting or stopping. `up`, `restart` and `down` exit 2 when they end degraded (DEV-24).
- `logs <name>` fails with `DEVFN_LOG_SOURCE_NOT_FOUND` for a name the started runtime does not have (DEV-24).

### Fixed

- A route health check that runs out of time reports the route's last answer, such as a 404, instead of "No response within 1 ms." (DEV-174).
- The proxy supervisor is replaced while it stops, and its recorded stop stays final (DEV-132).
- `devfn status` says why a proxy supervisor that crashed or vanished is gone (#881).
- Process groups that a stopped app leaves behind are reported (DEV-63).
