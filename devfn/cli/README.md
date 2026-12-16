# DevFn

DevFn runs heterogeneous local environments through one command contract while keeping application processes native and infrastructure Compose-backed where appropriate.

```bash
npx @devfn/cli init
npx @devfn/cli init --yes
npx @devfn/cli doctor --trust
npx @devfn/cli up --profile default
npx @devfn/cli status --json
npx @devfn/cli logs app
npx @devfn/cli inspect --json
npx @devfn/cli down
```

### Read-only inspection

`devfn inspect` returns typed state for the recorded runtime: `ready`, `running`, `degraded`, `exited`, `stale` or `unknown`. A live PID without a declared readiness check is `running`, never `ready`. Process identity is verified against the recorded birth signature, so a reused PID is `stale`. Output is limited to documented fields: command lines show the executable name with credential-like arguments and URL credentials redacted; environment values, raw labels, host mount paths and health-check output are never returned.

Container inspection needs an explicit local engine and an approved fingerprint, and never uses inherited `DOCKER_HOST` or `DOCKER_CONTEXT`:

```bash
devfn inspect engine --docker-context desktop-linux      # prints the engine fingerprint to approve
devfn inspect --docker-context desktop-linux --engine-fingerprint <fingerprint> [--stats]
```

Only unix-socket or named-pipe endpoints are accepted; remote engines get a specific diagnostic. Containers are matched by full ID, creation time and DevFn ownership labels, so a replaced container is reported `stale`. Only containers recorded in this worktree's receipt are inspected; nothing is discovered or adopted, and inspection never starts, stops or changes a resource. Statistics are optional, time-limited and bounded.

Profiles that declare public processes or ports require `--allow-public` on every start.

The first load of any manifest requires `--trust` because JSON and executable manifests can both declare lifecycle commands. Trust is bound to the manifest digest, so edits require review and trust again. Lifecycle mutations return receipts in JSON mode; read-only commands return command-specific structured data, and failures use stable error codes. Runtime files are written with restrictive permissions under `.devfn/` by default.

For automation, `devfn up --json` emits one lifecycle receipt object containing `state`, `instanceId`, `invocationId`, allocations, managed processes/services, and resolved URLs. Failures emit `{ "ok": false, "error": { "code": "DEVFN_*", "message": "..." } }` and exit nonzero. Treat fields not documented here as additive.

DevFn v0.1 uses transactional CLI-managed state rather than a daemon. Runtime logic is platform-aware; macOS and Linux are the validated first-release hosts, while Windows process ownership is implemented but requires platform CI before it is declared supported.
