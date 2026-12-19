---
title: Processes and Compose
description: Run native applications and worktree-scoped infrastructure.
---

Native process adapters include `command`, `npm`, `pnpm`, `turbo`, `wrangler`, `xcode`, and `extfn`. Commands run locally under supervision with declared working directory, dependency order, environment, ports, readiness, and shutdown timeout. Turbo, Wrangler, and ExtFn resolve project-local binaries without downloading missing tools; pnpm follows the repository's Corepack pin. Yarn and Bun discovery is proposed and does not create guessed processes.

Compose services use Docker Compose 2.24.4 or newer. DevFn names the Compose project with a digest of the project prefix and the worktree owner, generates host-port overrides with loopback mapping by default, starts only the requested service with `--no-deps`, and preserves persistent volumes during ordinary cleanup. Services with `secretEnv` disable Docker log persistence and cannot use log-pattern readiness. Sibling Compose services on a shared network receive container-context `DEVFN_URL_*` values such as `http://web:8080`, while native processes receive loopback URLs. Ready receipts fingerprint the effective Compose service and its referenced definitions, so an edited Compose source degrades status and the next start restarts the owned service.

Readiness checks may use HTTP, TCP, command, or log patterns. Local-process exposure verification needs `lsof` on macOS/Linux or `netstat` on Windows. Run `doctor` to surface missing prerequisites. See [processes](/docs/reference/processes), [Compose](/docs/reference/compose), and [configuration](/docs/reference/configuration) for exact settings.

On macOS and Linux, a DevFn wrapper can exit while members of its process group keep running. `devfn status` shows the process as `unverified` and lists the group ID and up to 20 live members with their PIDs and command previews. `devfn down` includes the same diagnostic under `cleanup.orphans` in JSON and keeps the runtime degraded with its leases held. If the host cannot list the members within two seconds, the diagnostic includes a `listingError` code.

Verify that each reported PID still belongs to the runtime before stopping it, then rerun `devfn down` for the same runtime. For a named runtime such as `api`, use `devfn status --runtime api` and `devfn down --runtime api`. DevFn refuses to signal a group with an unverified identity. Command previews are capped at 200 characters. DevFn withholds arguments that resemble credentials, as well as arguments from launches whose original environment may have carried declared secrets. The observed commands are omitted from saved receipts.
