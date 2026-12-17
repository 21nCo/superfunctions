---
title: Ports and localhost routes
description: Allocate per-worktree ports and publish concrete local URLs.
---

`@devfn/ports` uses machine-local locking and worktree identity to allocate and reconcile exact, preferred, ranged, ephemeral, and contiguous-block ports. `exact: true` fails closed on collision. Public port exposure needs an explicit manifest choice and `--allow-public` on each start. Inspect allocations with `npx devfn ports` and the full machine registry with `npx devfn ports report`.

`@devfn/proxy` manages one lock-protected Caddy route registry with concrete hostnames and loopback targets. It validates generated configuration before reload, returns 404 for unknown hosts, and refuses to take over an unrelated Caddy admin endpoint. Caddy listens on loopback only: ports 8080 and 8443 on macOS, which appear in published URLs, and 80 and 443 on Linux, which need `net.ipv4.ip_unprivileged_port_start` at or below 80 or `cap_net_bind_service` on the Caddy binary. A service already leasing a listener port must move to another port before a proxy route is activated.

Hostname templates accept `{project}` and `{instance}` and resolve to `.localhost` by default. Other development domains need explicit machine registration with `npx devfn domains register dev.example.test --tls internal`; the domain must already resolve only to loopback, and DevFn never edits DNS, hosts files, or trust stores. A registered route gets `<host>-<worktree>-<suffix>.<domain>` per worktree, plus `<host>.<domain>` for the primary worktree, and can match a path prefix or exact path, optionally stripping the prefix. Internal TLS uses Caddy's local CA, which clients must trust explicitly; certificate TLS uses PEM files whose DNS subject alternative names cover every generated hostname.

DevFn returns HTTP URLs only for explicit hostname routes or ports named by HTTP health checks. A database or arbitrary TCP listener remains a transport allocation rather than an invented HTTP URL. The [configuration reference](/docs/reference/configuration) covers port and hostname fields, while [ports](/docs/reference/ports) and [proxy](/docs/reference/proxy) document package behavior.

## Plain `https://<name>.localhost` on macOS

macOS lets an unprivileged program bind port 443 only on all addresses, not on `127.0.0.1` alone, so DevFn's Caddy stays on its unprivileged HTTPS port (8443 unless `DEVFN_PROXY_HTTPS_PORT` says otherwise) and listens on loopback only. `devfn forward-443` adds a packet-filter redirect so `https://<name>.localhost` with no port reaches it. While the forward is installed, DevFn prints plain URLs without the port, and its own route checks, certificate inspection and OAuth relay origins use port 443.

**Limitation: while the forward is installed, the HTTPS listener port (8443 by default) is not usable directly.** On macOS a direct connection to it hangs (it times out instead of being refused or answered), while 443 and other ports work. Use the 443 address. DevFn's own checks and URLs already do, `devfn doctor` says so, and the cause is still being investigated; `devfn/cli/scripts/diagnose-forward-443.sh` is a read-only script someone with root can run to capture it. DevFn only reads the world-readable anchor file `/etc/pf.anchors/com.superfunctions.devfn` to know the forward is installed (override the path with `DEVFN_FORWARD_ANCHOR_FILE`); it cannot see whether pf currently enforces it, and anything else that connects to the listener port directly still hangs.

```bash
npx devfn forward-443 install    # one sudo step: type your administrator password once
npx devfn forward-443 check      # curl https://rhombus.localhost works; nothing listens beyond loopback
npx devfn forward-443 undo       # one sudo step: removes everything install created
npx devfn forward-443 install --dry-run   # prints the exact privileged script without running anything
```

`install` runs as your normal user and makes one `sudo` call that runs a generated `/bin/sh` script. That script:

1. Refuses to continue, changing nothing, unless the running pf ruleset already evaluates `com.apple/*` anchors, as the macOS default does, and pf does not skip `lo0`.
2. Validates the rules with `pfctl -n`, then writes them to `/etc/pf.anchors/com.superfunctions.devfn`. The anchor `com.apple/com.superfunctions.devfn` holds only `rdr on lo0 ... to 127.0.0.1 port 443 -> 127.0.0.1 port <https-port>` (translation only, so your existing filter rules still apply), plus the same rule for `::1` when DevFn listens on `::1` (`--ipv6` or `--no-ipv6` override the detection).
3. Writes `/Library/PrivilegedHelperTools/com.superfunctions.devfn-pf-load`, which enables pf by reference (`pfctl -E`, keeping the returned token in `/var/db/com.superfunctions.devfn.pf-token`) and loads only that anchor with `pfctl -a`.
4. Writes `/Library/LaunchDaemons/com.superfunctions.devfn.pf.plist`, a boot-time job that only runs that loader, and starts it with `launchctl bootstrap`.
5. Waits for the anchor to show the redirect, compares the main ruleset (`pfctl -sn` and `pfctl -sr`) before and after, and rolls everything back if any step fails, the anchor does not load or the main ruleset changed.

The HTTPS port is the one DevFn's running Caddy recorded, else `--https-port`, else `DEVFN_PROXY_HTTPS_PORT`, else 8443; `--https-port` must match a running Caddy and cannot be DevFn's HTTP, admin or public origin (8444) port. Port 443 itself and ports below 1024 are rejected. If you change the port, run `install` again. `/etc/pf.conf` is never edited or replaced, and no other rule is flushed or disabled. Nothing secret is read, printed or stored.

`check` needs no privileges. It makes a TLS handshake and an HTTPS request to `https://rhombus.localhost` (or `--check-host <name>`, which must be a name served by a running preview) through `127.0.0.1:443`, and lists every TCP listener on port 443 on the machine with `netstat -an -p tcp` (`lsof` only names the processes it can see), failing on any listener that is not on `127.0.0.1` or `::1`. The redirect is a packet-filter rule, so no listener on 443 is expected; a process listening directly on loopback 443 makes the result inconclusive and also fails the check. Node does not use the system keychain, so `check` reports an untrusted DevFn certificate as information; `curl` and browsers use the keychain.

`undo` makes one `sudo` call that removes the LaunchDaemon, flushes only the `com.apple/com.superfunctions.devfn` anchor (`pfctl -a ... -F nat` and `-F rules`), releases the recorded pf token, and deletes the files `install` created. It stops with an error, keeping the files and token, if the job is still loaded or the anchor still holds rules, so it can be run again. It is safe to run twice. `devfn forward-443 print` shows the rules without any privileges. The command supports macOS only; Linux needs no forward.
