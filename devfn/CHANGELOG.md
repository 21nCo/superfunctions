# DevFn changelog

Covers the `@devfn/*` packages, which are released together. A package that is not listed under a release did not change.

## 0.3.0

`@devfn/cli`, `@devfn/core` and `@devfn/proxy` 0.3.0, `@devfn/ports` 0.2.4, `@devfn/processes` 0.1.5 and `@devfn/compose` 0.1.5 (dependency versions only).

Scripts that check exit codes or error codes, and code that calls `@devfn/core` directly, need the steps in [Repeated startup, shutdown and exit codes](cli/MIGRATION.md#repeated-startup-shutdown-and-exit-codes).

### Added

- `devfn attach <name> --port <port>`, and `@devfn/proxy/attach` for apps that bundle DevFn, give a running app the address `https://<name>.localhost` (DEV-135).
- `devfn setup`, and `ensurePlainNames` for apps that bundle DevFn, ask once for what addresses without a port need. An app opens on an address with a port when setup is declined (DEV-136).
- Apps that bundle different DevFn versions share one local proxy (DEV-136).

### Changed

- `up` on a healthy, unchanged runtime succeeds with `alreadyRunning: true` instead of failing with `DEVFN_ALREADY_RUNNING` (DEV-24).
- `up` refuses a changed or unhealthy runtime with `DEVFN_RUNTIME_DRIFT` or `DEVFN_RUNTIME_NOT_READY` instead of replacing it. Use `devfn restart`, or `replace: true` in `@devfn/core` (DEV-24).
- `down` on a stopped or missing runtime succeeds with `alreadyStopped: true` (DEV-24).
- `status` exits 2 for a degraded or failed runtime and 3 while it is starting or stopping. `up`, `restart` and `down` exit 2 when they end degraded (DEV-24).
- A profile with public exposure needs `--allow-public` (`allowPublic: true`) on every `up`, also when it already runs (DEV-24).
- `logs <name>` fails with `DEVFN_LOG_SOURCE_NOT_FOUND` for an unknown name (DEV-24).

### Fixed

- A route health check that runs out of time reports the route's last answer, such as a 404, instead of "No response within 1 ms." (DEV-174).
- The proxy supervisor is replaced while it stops, and its recorded stop stays final (DEV-132).
- Process groups that a stopped app leaves behind are reported (DEV-63).
