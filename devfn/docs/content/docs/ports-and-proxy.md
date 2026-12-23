---
title: Ports and localhost routes
description: Allocate per-worktree ports and publish concrete local URLs.
---

`@devfn/ports` uses machine-local locking and worktree identity to allocate and reconcile exact, preferred, ranged, ephemeral, and contiguous-block ports. `exact: true` fails closed on collision. Public port exposure needs an explicit manifest choice and `--allow-public` on each start. Inspect allocations with `npx devfn ports` and the full machine registry with `npx devfn ports report`.

`@devfn/proxy` manages one lock-protected Caddy route registry with concrete hostnames and loopback targets. It validates generated configuration before reload, returns 404 for unknown hosts, and refuses to take over an unrelated Caddy admin endpoint. Caddy listens on loopback only: ports 8080 and 8443 on macOS, which appear in published URLs, and 80 and 443 on Linux, which need `net.ipv4.ip_unprivileged_port_start` at or below 80 or `cap_net_bind_service` on the Caddy binary. A service already leasing a listener port must move to another port before a proxy route is activated.

Hostname templates accept `{project}` and `{instance}` and resolve to `.localhost` by default. Other development domains need explicit machine registration with `npx devfn domains register dev.example.test --tls internal`; the domain must already resolve only to loopback, and DevFn never edits DNS, hosts files, or trust stores. A registered route gets `<host>-<worktree>-<suffix>.<domain>` per worktree, plus `<host>.<domain>` for the primary worktree, and can match a path prefix or exact path, optionally stripping the prefix. Internal TLS uses Caddy's local CA, which clients must trust explicitly; certificate TLS uses PEM files whose DNS subject alternative names cover every generated hostname.

DevFn returns HTTP URLs only for explicit hostname routes or ports named by HTTP health checks. A database or arbitrary TCP listener remains a transport allocation rather than an invented HTTP URL. The [configuration reference](/docs/reference/configuration) covers port and hostname fields, while [ports](/docs/reference/ports) and [proxy](/docs/reference/proxy) document package behavior.

## Plain `https://<name>.localhost` on macOS

macOS lets an unprivileged program bind port 443 only on all addresses, not on `127.0.0.1` alone, so DevFn's Caddy stays on its unprivileged HTTPS port (8443 unless `DEVFN_PROXY_HTTPS_PORT` says otherwise) and listens on loopback only. On macOS it also serves the same local HTTPS sites on a dedicated forward target port, 8445, which nothing connects to directly. `devfn forward-443` adds a packet-filter redirect from loopback port 443 to port 8445, so `https://<name>.localhost` with no port reaches it, and the HTTPS port itself is left alone. Port 8445 is reserved: the admin, HTTP and HTTPS settings cannot use it. While the forward is installed, DevFn prints plain URLs without the port, and its own route checks, certificate inspection and OAuth relay origins use port 443.

**Direct connections to the redirect target port hang on macOS.** While the forward is installed, a direct TCP connection to its target port times out, while 443 and other ports work. That is why the target is a dedicated port (8445) used by nothing else: DevFn's HTTPS port (8443 by default) stays directly usable. A forward installed by an earlier DevFn release targets the HTTPS port itself; DevFn still detects it and uses the 443 address for its own checks and URLs, but you should run `install` again to move it to the dedicated port. `devfn/cli/scripts/diagnose-forward-443.sh` is a read-only script someone with root can run to capture the packet-level cause. DevFn only reads the world-readable anchor file `/etc/pf.anchors/com.superfunctions.devfn` to know the forward is installed (override the path with `DEVFN_FORWARD_ANCHOR_FILE`); it cannot see whether pf currently enforces it. Start the forward before the preview, or restart the preview, so Caddy binds port 8445.

```bash
npx devfn forward-443 install    # one sudo step: type your administrator password once
npx devfn forward-443 check      # curl https://rhombus.localhost works; nothing listens beyond loopback
npx devfn forward-443 undo       # one sudo step: removes everything install created
npx devfn forward-443 install --dry-run   # prints the exact privileged script without running anything
```

`install` runs as your normal user and makes one `sudo` call that runs a generated `/bin/sh` script. That script:

1. Refuses to continue, changing nothing, unless the running pf ruleset already evaluates `com.apple/*` anchors, as the macOS default does, and pf does not skip `lo0`.
2. Validates the rules with `pfctl -n`, then writes them to `/etc/pf.anchors/com.superfunctions.devfn`. The anchor `com.apple/com.superfunctions.devfn` holds only `rdr on lo0 ... to 127.0.0.1 port 443 -> 127.0.0.1 port 8445` (translation only, so your existing filter rules still apply), plus the same rule for `::1` when DevFn listens on `::1` (`--ipv6` or `--no-ipv6` override the detection).
3. Writes `/Library/PrivilegedHelperTools/com.superfunctions.devfn-pf-load`, which enables pf by reference (`pfctl -E`, keeping the returned token in `/var/db/com.superfunctions.devfn.pf-token`) and loads only that anchor with `pfctl -a`.
4. Writes `/Library/LaunchDaemons/com.superfunctions.devfn.pf.plist`, a boot-time job that only runs that loader, and starts it with `launchctl bootstrap`.
5. Waits for the anchor to show the redirect, compares the main ruleset (`pfctl -sn` and `pfctl -sr`) before and after, and rolls everything back if any step fails, the anchor does not load or the main ruleset changed.

The target port is fixed at 8445. If a DevFn release changes it, run `install` again. `/etc/pf.conf` is never edited or replaced, and no other rule is flushed or disabled. Nothing secret is read, printed or stored.

`check` needs no privileges. It makes a TLS handshake and an HTTPS request to `https://rhombus.localhost` (or `--check-host <name>`, which must be a name served by a running preview) through `127.0.0.1:443`, and lists every TCP listener on port 443 on the machine with `netstat -an -p tcp` (`lsof` only names the processes it can see), failing on any listener that is not on `127.0.0.1` or `::1`. The redirect is a packet-filter rule, so no listener on 443 is expected; a process listening directly on loopback 443 makes the result inconclusive and also fails the check. Node does not use the system keychain, so `check` reports an untrusted DevFn certificate as information; `curl` and browsers use the keychain.

`undo` makes one `sudo` call that removes the LaunchDaemon, flushes only the `com.apple/com.superfunctions.devfn` anchor (`pfctl -a ... -F nat` and `-F rules`), releases the recorded pf token, and deletes the files `install` created. It stops with an error, keeping the files and token, if the job is still loaded or the anchor still holds rules, so it can be run again. It is safe to run twice. `devfn forward-443 print` shows the rules without any privileges. The command supports macOS only; Linux needs no forward.

## Attaching a plain `.localhost` name without a manifest (`devfn attach`)

Apps started from their own command (without a `devfn.config` manifest or `devfn up`) can claim a single-label `<name>.localhost` route for a loopback port while the process runs, via the CLI or the `@devfn/proxy/attach` Node API:

```bash
npx @devfn/cli attach diffpanel --port 7377                  # holds the name until Ctrl-C
npx @devfn/cli attach diffpanel --port 7377 -- node app.js   # holds while app.js runs, exits with its status
npx @devfn/cli attach diffpanel --port 7377 --tls none       # plain http://diffpanel.localhost:<httpPort>
```

```ts
import { attach } from "@devfn/proxy/attach";

const handle = await attach({ name: "diffpanel", port: 7377 });
console.log(handle.url); // https://diffpanel.localhost when forward-443 is active, else :8443
// ...
await handle.release();
```

- **Stopping a wrapped command.** When stdin, stdout or stderr is a terminal, Ctrl-C reaches the command directly and DevFn does not send it again. To stop it from a script or another terminal, send `SIGTERM` to the `devfn` process, which passes it to the command at once; on a terminal, a `SIGINT` sent only to `devfn` is not passed on, and a `SIGHUP` is passed on only if the command is still running after 5 seconds, because closing the terminal normally reaches it directly too; a `SIGTERM` sent before then replaces it, and a `SIGHUP` after a `SIGTERM` is not passed on. If all three streams are redirected, DevFn passes `SIGINT`, `SIGTERM` and `SIGHUP` on at once, so a command run in the foreground can receive Ctrl-C twice. DevFn signals only the command it started: a launcher that does not pass signals on, such as some `sh -c` commands, can leave its own child running, so use `exec` in it or run the program directly.
- **Scope and validation.** Names must be a single lowercase DNS label under `.localhost` (1-63 characters, no dots, no uppercase, no registered domains). Targets must be literal loopback addresses (`127.0.0.1` or `::1`); public addresses are refused before any state is written.
- **Shared claim store and conflicts.** Attach uses the same `local-names.json` store and supervised Caddy as `devfn up --name`. If another live attach or `devfn up --name` lifecycle holds the name, attach fails with `DEVFN_LOCAL_NAME_HELD` naming the holder.
- **No privilege changes.** Attach never asks for `sudo` or modifies system settings. It reports whether `forward-443` is installed and prints the port-less `https://<name>.localhost` URL only when `forward-443 check` passes (or Caddy already listens on 443); otherwise it returns `https://<name>.localhost:<httpsPort>`.
- **Crash recovery and inspection.** Each attach claim records the holder's PID and process birth signature, so a process killed with `SIGKILL` or a reused PID with a different start identity is treated as dead and reclaimed by the next `attach`, `up`, `down`, `devfn ports gc`, or `devfn doctor`. `devfn status`, `devfn url`, and `devfn doctor` list active attached names with their holder PID.
