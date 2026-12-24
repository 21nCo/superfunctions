# DevFn

DevFn runs heterogeneous local environments through one command contract while keeping application processes native and infrastructure Compose-backed where appropriate.

<!-- region:commands -->
```bash
npx @devfn/cli init
npx @devfn/cli init --yes
npx @devfn/cli doctor --trust
npx @devfn/cli up --profile default
npx @devfn/cli status --json
npx @devfn/cli logs app
npx @devfn/cli down
npx @devfn/cli domains register dev.example.test --tls internal
npx @devfn/cli domains list
npx @devfn/cli setup
npx @devfn/cli setup --dry-run
npx @devfn/cli forward-443 install
npx @devfn/cli forward-443 check
npx @devfn/cli forward-443 undo
npx @devfn/cli oauth-relay start dev.example.test
npx @devfn/cli oauth-relay status
npx @devfn/cli oauth-relay stop
npx @devfn/cli tunnel urls --profile share
npx @devfn/cli up --profile share --allow-public
npx @devfn/cli attach demo --port 7377
npx @devfn/cli attach demo --port 7377 -- node server.js
```

`setup` prepares this computer for plain `https://<name>.localhost` addresses. It lists what is missing (a pinned, verified Caddy when none is on `PATH`, access to port 443, and trust in Caddy's local certificate authority), asks once, and uses one `sudo` call for the steps that need it; `--dry-run` prints that script and changes nothing.

`forward-443` (macOS only) redirects loopback port 443 to a dedicated loopback forward target port (8445) so previews use plain `https://<name>.localhost`: `install` and `undo` each make one `sudo` call, `check` needs no privileges, `--dry-run` prints the privileged script, and `--ipv6`/`--no-ipv6` and `--check-host` adjust them. It uses its own pf anchor and a boot-time LaunchDaemon, never edits `/etc/pf.conf` and flushes only its anchor; a direct connection to the redirect target (8445) hangs on macOS, which is why nothing connects there and DevFn's own HTTPS port is not a target; DevFn prints and checks the 443 address; see [ports and localhost routes](../docs/content/docs/ports-and-proxy.md).

Registering a domain requires it to resolve already, and only to loopback addresses (`127.0.0.1`, or `::1` where available). A reserved name such as `dev.example.test` does not resolve until you configure local DNS for it yourself; registering it never edits resolver, hosts or trust-store configuration.
<!-- endregion:commands -->

Profiles that declare public processes or ports require `--allow-public` on every start.
`devfn oauth-relay start <domain>` serves one registered OAuth redirect URI host, `auth.<domain>` by default, for every worktree on the machine; see [the relay contract](../docs/configuration.md#oauth-callback-relay). `devfn tunnel register|list|unregister|urls|status|recover` manages public Cloudflare or ngrok tunnel bindings; `tunnel urls` and `tunnel status` report when each binding's public URLs are known and its provider's capability gaps; see [public tunnel routes](../docs/configuration.md#public-tunnel-routes) and [ngrok bindings](../docs/configuration.md#ngrok-bindings).
`devfn ports gc` reconciles leases and retires listener claims with conclusive evidence. It removes the proxy routes of an instance only when its recorded process and container owners, including those of failed or interrupted starts, are all verified dead (for example a deleted worktree); an owner whose identity cannot be read counts as running. Finally, gc collects released records.
`devfn restart` validates the selected profile and registered domains, then reserves replacement ports before stopping a ready instance. A rejected domain, route, or port selection leaves that instance running. After those checks it stops the instance and starts it again from the current working tree. If that start fails, the previous processes are not relaunched and the error says so. Cleanup of the failed start can itself fail and leave some of its new processes or containers running; when the error reports cleanup errors, run `devfn down` again.

The first load of any manifest requires `--trust` because JSON and executable manifests can both declare lifecycle commands. Trust is bound to the manifest digest, so edits require review and trust again. Lifecycle mutations return receipts in JSON mode; read-only commands return command-specific structured data, and failures use stable error codes. Runtime files are written with restrictive permissions under `.devfn/` by default.

Setup tasks (finite `task` processes or Compose services) run before the nodes that depend on them; a start fails, and rolls back, when one fails, times out or is cancelled. A SIGINT, SIGTERM or SIGHUP received during a start cancels the running task and the start (see below). A recorded success for a task's current input revision skips it. A non-idempotent task with an attempt since its last success that may have partly applied (an idempotent one reruns instead), or a run-once task whose inputs changed, blocks every later start before anything is mutated until `devfn up --rerun-task <name>` (repeatable; `devfn restart --rerun-task <name>` for a running lifecycle) runs it explicitly. A start also blocks while something an earlier attempt left running cannot be verified stopped. DevFn never reverts what a task did. See the configuration reference for the full rerun contract.

Repeated `up` returns the existing receipt with `alreadyRunning: true` when selected inputs still match and the runtime is verified ready. Use `restart` to apply changes after `DEVFN_RUNTIME_DRIFT`. For `DEVFN_RUNTIME_NOT_READY`, inspect `status` and recover the selected runtime with `down` or `restart`. A repeated `down` exits 0 with `alreadyStopped: true`. See the [CLI reference](../docs/content/docs/reference/cli.md) for exit codes in text and JSON.

For automation, `devfn up --json` emits one lifecycle receipt object containing `state`, `instanceId`, `invocationId`, allocations, managed processes/services, and resolved URLs. Failures emit `{ "ok": false, "error": { "code": "DEVFN_*", "message": "..." } }` and exit nonzero. Treat fields not documented here as additive.

DevFn v0.1 uses transactional CLI-managed state rather than a daemon. Runtime logic is platform-aware; macOS and Linux are the validated first-release hosts, while Windows process ownership is implemented but requires platform CI before it is declared supported.

`devfn up --name rhombus` serves the profile's local route on exactly `rhombus.localhost` for that start (`--name <route>=<name>` with several local routes; the manifest equivalent is `hostnames.<route>.name`). One running lifecycle holds a name at a time: another worktree or runtime asking for it fails with `DEVFN_LOCAL_NAME_HELD`, naming the holder and the `devfn down` that frees it; a holder verified dead is reclaimed. Without it, routes keep their unique worktree names. See the configuration reference.

`devfn attach <name> --port <port> [--host 127.0.0.1|::1] [--tls none] [--json] [-- <command> ...]` holds a single-label `<name>.localhost` route for a loopback port while a process runs, without needing a `devfn.config` manifest or `devfn up`. With `-- <command> ...`, DevFn runs the command with `DEVFN_ATTACH_URL` and `DEVFN_ATTACH_HOSTNAME`, exits with the child's status, and removes the route and claim on exit; without a command it holds the name until interrupted. To stop a wrapped command from a script or another terminal, send SIGTERM to the `devfn` process, which passes it to the command at once. When stdin, stdout or stderr is a terminal, Ctrl-C reaches the command directly and DevFn does not send it again, so a SIGINT sent only to `devfn` there is not passed on, and a SIGHUP is passed on only if the command is still running after 5 seconds, because closing the terminal normally reaches it directly too; a SIGTERM sent before then replaces it, and a SIGHUP after a SIGTERM is not passed on. If all three are redirected, DevFn passes SIGINT, SIGTERM and SIGHUP on at once, so a command run in the foreground can receive Ctrl-C twice. DevFn signals only the command it started: a launcher that does not pass signals on, such as some `sh -c` commands, can leave its own child running, so use `exec` in it or run the program directly. It shares the `local-names.json` claim store with `devfn up --name`, refuses conflicts with `DEVFN_LOCAL_NAME_HELD`, never asks for privileges (printing `https://<name>.localhost` only when `forward-443 check` passes, else `:<httpsPort>`, or `http://<name>.localhost:<httpPort>` with `--tls none`), and records the holder's PID and start identity so crashed holders and reused PIDs are reclaimed by `attach`, `up`, `down`, `ports gc`, and `doctor`. `devfn status`, `devfn url`, and `devfn doctor` list active attached names with their holder PID.

Interrupting a start: SIGINT, SIGTERM or SIGHUP received by `up` or `restart` at any point of the start (planning, port leasing, process and Compose start, readiness and listener waits, route install, setup tasks) rolls back what that invocation started, releases its leases and routes, records a `failed` receipt (an interrupt before anything was started leaves none) and fails with `DEVFN_START_INTERRUPTED` (`details.signal` names the signal), so the next `up` of that runtime starts at once. A second signal of any of these kinds ends DevFn at once. `--timeout <seconds>` bounds the whole start the same way and fails with `DEVFN_START_TIMEOUT` (`details.timeoutSeconds`); there is no default, so pass a value below your shell's or agent harness's own timeout. If `restart` is interrupted after the old runtime was stopped, the old runtime is not restarted, and the failed receipt and error say so; before that point the old runtime keeps running. Both codes exit 1. `down` is not interruptible this way: repeat `down` with the same options to complete interrupted cleanup. A signal that arrives while DevFn waits for another command's lifecycle lock, or inside a single `docker compose up`, is acted on when that step returns. SIGKILL cannot be handled; locks it leaves are recovered by the next command.

Named runtimes let one checkout run several lifecycles at once: `devfn up --runtime review` starts runtime `review` beside the default one, `devfn runtimes` lists them, and `down`, `restart`, `status`, `logs`, `doctor`, `url` and `tunnel urls` act on the runtime `--runtime` selects (the default runtime without it). A named runtime refuses environment outputs without a `{runtime}` file-name token and Wrangler, Xcode or extfn processes without an explicit `artifacts` choice; see the configuration reference.
