---
title: "@devfn/cli"
description: "The devfn command: init, doctor, up, status, logs, restart and down."
---

DevFn runs heterogeneous local environments through one command contract while keeping application processes native and infrastructure Compose-backed where appropriate.

Install `@devfn/cli` in the repository, then run the `devfn` command with `npx devfn` (or `npm exec devfn --`).

```bash
npm install --save-dev @devfn/cli
npx devfn init
npx devfn init --yes
npx devfn doctor --trust
npx devfn up --profile default
npx devfn status --json
npx devfn logs app
npx devfn down
npx devfn up --runtime review --profile default
npx devfn up --name rhombus
npx devfn runtimes --json
npx devfn down --runtime review
npx devfn domains register dev.example.test --tls internal
npx devfn domains list
npx devfn setup
npx devfn setup --dry-run
npx devfn forward-443 install
npx devfn forward-443 check
npx devfn forward-443 undo
```

`init` writes the `app` process with an HTTP readiness check (`/`, 60 s) and a `DEVFN_URL_APP` URL for `devfn url app`. It runs Vite scripts (`vite [dev|serve] [flags]`) on the leased port and loopback, and adds `--hostname 127.0.0.1` to `next dev|start`; scripts with a port flag, shell syntax, a `pre`/`post` hook, a Vite flag with a space-separated value or a Next host flag, and every other script, stay on `PORT` with a `// REVIEW:` line to check.

`setup` prepares this computer for plain `https://<name>.localhost` addresses. It lists what is missing (a pinned, verified Caddy when none is on `PATH`, access to port 443, and trust in Caddy's local certificate authority), asks once, and uses one `sudo` call for the steps that need it; `--dry-run` prints that script and changes nothing.

`forward-443` (macOS only) redirects loopback port 443 to a dedicated loopback forward target port (8445) so previews use plain `https://<name>.localhost`: `install` and `undo` each make one `sudo` call, `check` needs no privileges, `--dry-run` prints the privileged script, and `--ipv6`/`--no-ipv6` and `--check-host` adjust them. It uses its own pf anchor and a boot-time LaunchDaemon, never edits `/etc/pf.conf` and flushes only its anchor; see [ports and localhost routes](/docs/ports-and-proxy).

Registering a domain requires it to resolve already, and only to loopback addresses (`127.0.0.1`, or `::1` where available). A reserved name such as `dev.example.test` does not resolve until you configure local DNS for it yourself; registering it never edits resolver, hosts or trust-store configuration.

Interrupting a start: SIGINT, SIGTERM or SIGHUP received by `up` or `restart` at any point of the start (planning, port leasing, process and Compose start, readiness and listener waits, route install, setup tasks) rolls back what that invocation started, releases its leases and routes, records a `failed` receipt (an interrupt before anything was started leaves none) and fails with `DEVFN_START_INTERRUPTED` (`details.signal` names the signal), so the next `up` of that runtime starts at once. A second signal of any of these kinds ends DevFn at once. `--timeout <seconds>` bounds the whole start the same way and fails with `DEVFN_START_TIMEOUT` (`details.timeoutSeconds`); there is no default, so pass a value below your shell's or agent harness's own timeout. If `restart` is interrupted after the old runtime was stopped, the old runtime is not restarted, and the failed receipt and error say so; before that point the old runtime keeps running. Both codes exit 1. `down` is not interruptible this way: repeat `down` with the same options to complete interrupted cleanup. A signal that arrives while DevFn waits for another command's lifecycle lock, or inside a single `docker compose up`, is acted on when that step returns. SIGKILL cannot be handled; locks it leaves are recovered by the next command.

Profiles that declare public processes or ports require `--allow-public` on every start.

`--name <name>` (or `--name <route>=<name>`, repeatable) on `up` and `restart` serves a local route on exactly `<name>.localhost` for that start instead of its worktree name. One running lifecycle holds a name at a time: another checkout or runtime asking for it fails with `DEVFN_LOCAL_NAME_HELD`, naming where the holder runs and the `devfn down` that frees it, and a holder verified dead is reclaimed. `status` lists held names under `names`; see the [configuration reference](/docs/reference/configuration).

`--runtime <name>` selects a named runtime of the checkout for `up`, `down`, `restart`, `status`, `logs`, `doctor`, `url` and `tunnel urls`; any other command rejects it. Without it a command selects the default runtime. `npx devfn runtimes` lists every runtime of the checkout that has a receipt, with its instance ID, state and profile.
`npx devfn ports gc` reconciles leases and retires listener claims with conclusive evidence. It removes the proxy routes of an instance only when its recorded process and container owners, including those of failed or interrupted starts, are all verified dead (for example a deleted worktree); an owner whose identity cannot be read counts as running. Finally, gc collects released records.
`npx devfn restart` validates the selected profile and registered domains, then reserves replacement ports before stopping a ready instance. A rejected domain, route, or port selection leaves that instance running. After those checks it stops the instance and starts it again from the current working tree. If that start fails, the previous processes are not relaunched and the error says so. Cleanup of the failed start can itself fail and leave some of its new processes or containers running; when the error reports cleanup errors, run `npx devfn down` again.

Repeated `up` on a verified healthy runtime with matching inputs returns the existing receipt with `alreadyRunning: true` and the same `invocationId`. Setup tasks, leases and public consumers stay with that invocation. `DEVFN_RUNTIME_DRIFT` means selected inputs have changed. Inspect them, then repeat the command with `restart` in place of `up` to apply the change. `DEVFN_RUNTIME_NOT_READY` means DevFn could not verify the runtime as ready. Use `status` to inspect it and `down` or `restart` to recover the selected runtime. A changed executable of a prerequisite or of the launcher a process adapter runs (`npm`, `corepack` or `xcodebuild`), or one found elsewhere (a prerequisite through your current shell's `PATH`, a launcher through the `PATH` its process gets), also counts as drift for `up`; `status` does not compare it. What the start itself installs does not count, unless it replaces the launcher of a process that already runs; make such a process depend on the setup task. The `turbo`, `wrangler` and `extfn` adapters launch through `npm`, so an upgrade of the project's own copy of those tools is not reported; use `restart` to apply it. Claims an interrupted command left without a receipt are ended once DevFn verifies that nothing they started still runs; otherwise the error lists the process groups, containers or interrupted Compose launches to check. A start of an earlier DevFn release that recorded no processes proves nothing, so DevFn cannot tell whether something it started still runs: stop anything it left yourself, then run `down`, which ends the claim once no command refreshes it and its ports are free. Before `down` reports such a runtime stopped, it ends its interrupted Compose launches and removes the public and proxy routes it left; it exits 2 while a public route still awaits withdrawal. A runtime started with another state directory is refused with that directory's path. Keep the same runtime, manifest and state-directory selectors. `--allow-public` is required when starting a public profile, including on `restart`.

When the selected runtime has no receipt or is already stopped, `down` returns `{ "ok": true, "state": "stopped", "alreadyStopped": true, "runtime": "default" }` for the default runtime. When applicable it includes `otherRuntimes`, the names of other runtimes with live receipts. `logs <name>` returns an empty string for a selected source with an empty log. `DEVFN_LOG_SOURCE_NOT_FOUND` lists the available sources if the name does not occur in the receipt.

| Exit | Meaning in text and JSON |
| --- | --- |
| `0` | `status` is ready or stopped, `down` is stopped, `up` or `restart` is ready, or `logs` succeeded. |
| `1` | A command error. `doctor` also uses this code when `ok` is false. |
| `2` | `status` is degraded or failed, or `up`, `restart` or `down` returned a degraded result. `down` includes cleanup errors and retains leases when it cannot verify that their owners stopped. |
| `3` | `status` observed `planning`, `starting` or `stopping`. Once the command behind it has not refreshed its claim for five minutes, the state is `degraded` instead. |

`attach` with a command does not use this table: it exits with the command's own status, or 128 plus the signal number when a signal ends it. `status` in a folder without a manifest exits 0 with `"state": "attached"` while names are attached, and lists them under `attached`.

The first load of any manifest requires `--trust` because JSON and executable manifests can both declare lifecycle commands. Trust is bound to the manifest digest, so edits require review and trust again. Lifecycle mutations return receipts in JSON mode; read-only commands return command-specific structured data, and failures use stable error codes. Runtime files are written with restrictive permissions under `.devfn/` by default.

Text output is meant for scripts: `devfn url <name>` prints the bare URL and `devfn url` one bare URL per line, with nothing else on stdout, so `$(devfn url web)` is the URL. `devfn status` prints a header line (runtime, state, profile), then one line per process, service, task and route with its state, a line for each process whose inherited `envAllowlist` variables differ in the current shell from the ones `up` used (names only; `--json` reports them as `environmentChanged`), then `proxy` lines for a runtime with routes (whether DevFn's Caddy runs, its supervisor's state, restarts in the last hour, and the last exit with the path of `caddy.log`; `--json` reports them as `proxy`), then one line per URL and one `public url` line per live public URL (marked when reassigned since start); it never prints JSON. In JSON, `ok` is true when `up` or `restart` returns `ready`, `down` returns `stopped`, or `status` returns `ready`, `stopped` or `attached`. `logs --json` emits `{ "ok": true, "runtime": <name or null>, "logs": { <name>: <text> } }`. After `up` reaches `ready`, `status` reports its port allocations as `active`; after `down` they are `released` (or `stale` when the lease had already gone stale and was not yet collected).

For automation, `npx devfn up --json` emits one lifecycle receipt object containing `state`, `instanceId`, `invocationId`, allocations, managed processes/services, and resolved URLs. Failures emit `{ "ok": false, "error": { "code": "DEVFN_*", "message": "..." } }` and exit nonzero. Treat fields not documented here as additive.

DevFn v0.1 uses transactional CLI-managed state rather than a daemon. Runtime logic is platform-aware; macOS and Linux are the validated first-release hosts, while Windows process ownership is implemented but requires platform CI before it is declared supported.
