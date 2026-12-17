import { spawnSync, execFile } from "node:child_process";
import { request, type RequestOptions } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";

import { DevFnError } from "@devfn/core";
import { FIXED_PUBLIC_ORIGIN_PORT, effectiveProxySettings, isPortAvailable } from "@devfn/ports";

/**
 * macOS lets an unprivileged program bind port 443 only on all addresses, so DevFn's Caddy listens on its
 * configured HTTPS port and one packet-filter redirect carries loopback port 443 to it. Everything here is
 * generated text: the privileged steps are plain `/bin/sh` scripts handed to a single `sudo` call, and this
 * Node process never runs as root.
 */

/** Sub-anchor of `com.apple/*`, which the stock `/etc/pf.conf` already evaluates; a top-level anchor would never run. */
export const ANCHOR = "com.apple/com.superfunctions.devfn";
export const LABEL = "com.superfunctions.devfn.pf";
export const ANCHOR_FILE = "/etc/pf.anchors/com.superfunctions.devfn";
export const LOADER_FILE = "/Library/PrivilegedHelperTools/com.superfunctions.devfn-pf-load";
export const PLIST_FILE = "/Library/LaunchDaemons/com.superfunctions.devfn.pf.plist";
export const TOKEN_FILE = "/var/db/com.superfunctions.devfn.pf-token";
export const LOG_FILE = "/var/log/com.superfunctions.devfn.pf.log";
export const DEFAULT_CHECK_HOST = "rhombus.localhost";

export interface ForwardOptions { httpsPort: number; ipv6: boolean }

export interface PrivilegedPlan { argv: string[]; script: string }

export function validateForwardPort(value: unknown): number {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^[0-9]{1,5}$/.test(text)) throw new DevFnError("DEVFN_RUNTIME_INVALID", "The HTTPS port must be an integer between 1024 and 65535.");
  const port = Number(text);
  if (port < 1024 || port > 65535 || port === 443) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `The HTTPS port ${port} cannot be redirected from port 443: choose DevFn's own unprivileged listener port (1024-65535, not 443), for example 8443.`);
  }
  return port;
}

/** The only rules the anchor holds: loopback port 443 on lo0 to the DevFn HTTPS port, and `::1` when DevFn listens there. */
export function renderAnchorRules(options: ForwardOptions): string {
  const port = validateForwardPort(options.httpsPort);
  return [
    "# Managed by devfn forward-443. Redirects loopback port 443 to DevFn's HTTPS listener; nothing else.",
    `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${port}`,
    ...(options.ipv6 ? [`rdr on lo0 inet6 proto tcp from any to ::1 port 443 -> ::1 port ${port}`] : []),
    "",
  ].join("\n");
}

/** Loads only the anchor and records the pf enable token. It runs at boot and once per install. */
export function renderLoaderScript(): string {
  return fill(String.raw`#!/bin/sh
# Managed by devfn forward-443. Loads one pf anchor; changes no other rule.
PATH=/sbin:/usr/sbin:/bin:/usr/bin
umask 022
old=$(head -n 1 @@TOKEN_FILE@@ 2>/dev/null || true)
case "$old" in ''|*[!0-9]*) old="" ;; esac
reuse=0
if [ -n "$old" ]; then
  refs=$(pfctl -s References 2>/dev/null) || { echo "cannot list pf references; left the recorded token in place" >&2; exit 1; }
  if printf '%s\n' "$refs" | grep -qF -- "$old"; then reuse=1; fi
fi
if [ "$reuse" -eq 1 ]; then
  token="$old"
else
  out=$(pfctl -E 2>&1) || { echo "pfctl -E failed: $out" >&2; exit 1; }
  token=$(printf '%s\n' "$out" | sed -n 's/^Token : *\([0-9][0-9]*\).*/\1/p' | head -n 1)
  [ -n "$token" ] || { echo "pfctl -E gave no token" >&2; exit 1; }
fi
if [ "$reuse" -eq 0 ] && ! { printf '%s\n' "$token" > @@TOKEN_FILE@@.new && mv -f @@TOKEN_FILE@@.new @@TOKEN_FILE@@; }; then
  echo "could not record the pf token" >&2
  rm -f @@TOKEN_FILE@@.new
  pfctl -X "$token" >/dev/null 2>&1
  exit 1
fi
if ! pfctl -a @@ANCHOR@@ -f @@ANCHOR_FILE@@; then
  # Keep the recorded token unless its reference was just released, so undo can still release it.
  if [ "$reuse" -eq 0 ] && pfctl -X "$token" >/dev/null 2>&1; then
    rm -f @@TOKEN_FILE@@
  fi
  exit 1
fi
`);
}

/** A boot-time job that only runs the loader. */
export function renderLaunchDaemonPlist(): string {
  return fill(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>@@LABEL@@</string>
  <key>ProgramArguments</key>
  <array>
    <string>@@LOADER_FILE@@</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>@@LOG_FILE@@</string>
  <key>StandardErrorPath</key>
  <string>@@LOG_FILE@@</string>
</dict>
</plist>
`);
}

/**
 * Shell function shared by install (rollback) and undo: unloads our job, flushes only our anchor, releases only our
 * pf token and deletes our files. It stops, keeping the files and token for a retry, when the job or the rules remain.
 */
const UNDO_FUNCTION = String.raw`devfn_undo() {
  launchctl bootout system/@@LABEL@@ >/dev/null 2>&1 || true
  if launchctl print system/@@LABEL@@ >/dev/null 2>&1; then
    echo "Could not unload @@LABEL@@; nothing was removed." >&2
    return 1
  fi
  pfctl -a @@ANCHOR@@ -F nat >/dev/null 2>&1 || true
  pfctl -a @@ANCHOR@@ -F rules >/dev/null 2>&1 || true
  if ! anchor_nat=$(pfctl -a @@ANCHOR@@ -sn 2>/dev/null) || ! anchor_rules=$(pfctl -a @@ANCHOR@@ -sr 2>/dev/null) || [ -n "$anchor_nat$anchor_rules" ]; then
    echo "Anchor @@ANCHOR@@ could not be confirmed empty; the token and files were kept. Run undo again." >&2
    return 1
  fi
  if [ -f @@TOKEN_FILE@@ ]; then
    token=$(head -n 1 @@TOKEN_FILE@@)
    case "$token" in
      ''|*[!0-9]*) ;;
      *)
        if ! pfctl -X "$token" >/dev/null 2>&1; then
          if ! refs=$(pfctl -s References 2>/dev/null) || printf '%s\n' "$refs" | grep -qF -- "$token"; then
            echo "Could not release the pf reference; the token and files were kept. Run undo again." >&2
            return 1
          fi
        fi
        ;;
    esac
  fi
  rm -f @@PLIST_FILE@@ @@LOADER_FILE@@ @@ANCHOR_FILE@@ @@TOKEN_FILE@@ @@TOKEN_FILE@@.new @@LOG_FILE@@
}
`;

/** The script of the one privileged install step. */
export function renderInstallScript(options: ForwardOptions): string {
  const port = validateForwardPort(options.httpsPort);
  const expected = `-> 127.0.0.1 port ${port}`;
  return fill(String.raw`set -eu
PATH=/sbin:/usr/sbin:/bin:/usr/bin
[ "$(uname -s)" = Darwin ] || { echo "devfn forward-443 supports macOS only" >&2; exit 1; }
umask 022
@@UNDO_FUNCTION@@
snapshot() { pfctl -sn 2>/dev/null && pfctl -sr 2>/dev/null; }
# Preflight: read-only, so a refusal changes nothing and leaves any earlier install in place.
nat_rules=$(pfctl -sn 2>/dev/null) || { echo "Cannot read the pf ruleset; nothing was changed." >&2; exit 1; }
case "$nat_rules" in
  *'rdr-anchor "com.apple/*"'*) ;;
  *) echo "The system pf ruleset does not evaluate com.apple/* anchors; nothing was changed." >&2; exit 1 ;;
esac
if pfctl -sI -v -i lo0 2>/dev/null | grep -q '^lo0.*skip'; then
  echo "pf skips lo0 (set skip on lo0), so a loopback redirect would never apply; nothing was changed." >&2
  exit 1
fi
before=$(snapshot) || { echo "Cannot read the pf ruleset; nothing was changed." >&2; exit 1; }
lock=/var/run/devfn-forward-443.lock
mkdir "$lock" 2>/dev/null || { echo "Another devfn forward-443 install or undo is running (remove $lock if none is)." >&2; exit 1; }
work=""
armed=0
# The lock is released last, after any rollback.
cleanup() {
  status=$?
  if [ -n "$work" ]; then rm -rf "$work" || echo "Note: could not remove $work." >&2; fi
  if [ "$armed" -eq 1 ]; then
    echo "Install did not finish; rolling back." >&2
    devfn_undo || echo "WARNING: rollback was incomplete. Run: devfn forward-443 undo" >&2
  fi
  rmdir "$lock" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
work=$(mktemp -d /var/run/devfn-forward-443.XXXXXX)
cat > "$work/anchor" <<'DEVFN_ANCHOR_EOF'
@@ANCHOR_RULES@@DEVFN_ANCHOR_EOF
cat > "$work/loader" <<'DEVFN_LOADER_EOF'
@@LOADER@@DEVFN_LOADER_EOF
cat > "$work/plist" <<'DEVFN_PLIST_EOF'
@@PLIST@@DEVFN_PLIST_EOF
pfctl -n -a @@ANCHOR@@ -f "$work/anchor"
plutil -lint "$work/plist" >/dev/null
# First persistent change: any failure from here on rolls back.
armed=1
devfn_undo
[ -d /etc/pf.anchors ] || install -d -m 0755 -o root -g wheel /etc/pf.anchors
[ -d /Library/PrivilegedHelperTools ] || install -d -m 0755 -o root -g wheel /Library/PrivilegedHelperTools
install -m 0644 -o root -g wheel "$work/anchor" @@ANCHOR_FILE@@
install -m 0755 -o root -g wheel "$work/loader" @@LOADER_FILE@@
install -m 0644 -o root -g wheel "$work/plist" @@PLIST_FILE@@
launchctl bootstrap system @@PLIST_FILE@@
loaded=0
i=0
while [ "$i" -lt 15 ]; do
  if pfctl -a @@ANCHOR@@ -sn 2>/dev/null | grep -qF -- '@@EXPECTED@@'; then loaded=1; break; fi
  i=$((i + 1))
  sleep 1
done
if [ "$loaded" -ne 1 ]; then
  echo "The anchor did not load. Loader log:" >&2
  tail -n 20 @@LOG_FILE@@ >&2 2>/dev/null || true
  exit 1
fi
after=$(snapshot) || { echo "Cannot re-read the pf ruleset." >&2; exit 1; }
if [ "$before" != "$after" ]; then
  echo "The system pf ruleset changed during install." >&2
  exit 1
fi
armed=0
echo "Installed anchor @@ANCHOR@@ (127.0.0.1:443 -> 127.0.0.1:@@PORT@@) and LaunchDaemon @@LABEL@@."
echo "The system pf ruleset is unchanged."
`, { UNDO_FUNCTION: fill(UNDO_FUNCTION).trimEnd(), ANCHOR_RULES: renderAnchorRules(options), LOADER: renderLoaderScript(), PLIST: renderLaunchDaemonPlist(), EXPECTED: expected, PORT: String(port) });
}

/** The script of the one privileged undo step. Safe to run twice. */
export function renderUndoScript(): string {
  return fill(String.raw`set -eu
PATH=/sbin:/usr/sbin:/bin:/usr/bin
@@UNDO_FUNCTION@@
lock=/var/run/devfn-forward-443.lock
mkdir "$lock" 2>/dev/null || { echo "Another devfn forward-443 install or undo is running (remove $lock if none is)." >&2; exit 1; }
trap 'rmdir "$lock" 2>/dev/null' EXIT
trap 'exit 1' INT TERM HUP
devfn_undo || exit 1
echo "Removed LaunchDaemon @@LABEL@@ and flushed only anchor @@ANCHOR@@."
`, { UNDO_FUNCTION: fill(UNDO_FUNCTION).trimEnd() });
}

/** One `sudo` call; the script travels as an argument, so root never reads a file a user could change. */
export function privilegedPlan(script: string): PrivilegedPlan {
  return { argv: ["/usr/bin/sudo", "--", "/bin/sh", "-c", script], script };
}

function fill(template: string, extra: Record<string, string> = {}): string {
  const values: Record<string, string> = { LABEL, ANCHOR, ANCHOR_FILE, LOADER_FILE, PLIST_FILE, TOKEN_FILE, LOG_FILE, ...extra };
  return template.replace(/@@([A-Z_]+)@@/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Unknown template field ${name}.`);
    return value;
  });
}

export interface ForwardCommandInput {
  action: string | undefined;
  httpsPort?: string;
  ipv6?: boolean;
  checkHost?: string;
  dryRun: boolean;
  json?: boolean;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}

/**
 * The port DevFn's Caddy listens on for HTTPS: the running Caddy's recorded port, else `--https-port`, else the
 * DevFn setting, else the macOS default. An explicit port must match a running Caddy and avoid the public origin port.
 */
export async function resolveForwardPort(input: Pick<ForwardCommandInput, "httpsPort" | "env" | "stateDir">): Promise<number> {
  const effective = await effectiveProxySettings(input.stateDir, input.env, "darwin");
  if (input.httpsPort === undefined) return validateForwardPort(effective.settings.httpsPort);
  const port = validateForwardPort(input.httpsPort);
  const taken = [FIXED_PUBLIC_ORIGIN_PORT, effective.settings.httpPort, effective.settings.adminPort];
  if (taken.includes(port)) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Port ${port} is another DevFn listener (HTTP, admin or public origin); choose DevFn's HTTPS port.`);
  if (effective.running && effective.settings.httpsPort !== port) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `DevFn's running Caddy listens for HTTPS on ${effective.settings.httpsPort}, not ${port}. Stop it first, or omit --https-port to use ${effective.settings.httpsPort}.`);
  }
  return port;
}

function requireUnprivilegedMacos(dryRun: boolean): void {
  if (dryRun) return;
  if (process.platform !== "darwin") throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "devfn forward-443 supports macOS only; Linux needs no forward (see the proxy docs).");
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "Run devfn forward-443 as your normal user: it asks for administrator rights once, only for the step that needs them.");
}

/** With `json`, the script's own messages go to stderr so stdout carries only the JSON result. */
function runPrivileged(plan: PrivilegedPlan, json: boolean): number {
  const result = spawnSync(plan.argv[0], plan.argv.slice(1), { stdio: ["inherit", json ? 2 : "inherit", "inherit"] });
  if (result.error) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", `Could not run sudo: ${result.error.message}`);
  return result.status ?? 1;
}

export interface Listener { command: string; address: string; loopback: boolean }

const isLoopbackAddress = (address: string) => address === "::1" || address === "127.0.0.1" || /^127\.\d+\.\d+\.\d+$/.test(address);

/** Reads `netstat -an -p tcp`: every machine-wide listener on port 443, whoever owns it. Rows look like `tcp4 0 0 *.443 *.* LISTEN`. */
export function parseNetstat443(output: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6 || !fields[0].startsWith("tcp") || fields[fields.length - 1] !== "LISTEN") continue;
    const local = /^(.*)\.443$/.exec(fields[3]);
    if (!local) continue;
    listeners.push({ command: "unknown", address: local[1], loopback: isLoopbackAddress(local[1]) });
  }
  return listeners;
}

/** Reads `lsof -nP -iTCP:443 -sTCP:LISTEN`, which names processes but shows only the caller's own without root. */
export function parseListeners443(output: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of output.split("\n").slice(1)) {
    const match = /^(\S+)\s.*\sTCP\s+(\S+):443\s+\(LISTEN\)\s*$/.exec(line.trim());
    if (!match) continue;
    const address = match[2].replace(/^\[|\]$/g, "");
    listeners.push({ command: match[1], address, loopback: isLoopbackAddress(address) });
  }
  return listeners;
}

const execFileAsync = promisify(execFile);

/** The machine-wide inventory decides; lsof only names the processes it can see. */
async function listeners443(): Promise<{ listeners: Listener[]; error?: string }> {
  let listeners: Listener[];
  try {
    const { stdout, stderr } = await execFileAsync("netstat", ["-an", "-p", "tcp"], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
    if (stderr.trim() !== "" || !/^Proto\s/m.test(stdout)) return { listeners: [], error: `The netstat socket inventory is incomplete${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}.` };
    listeners = parseNetstat443(stdout);
  } catch (error) {
    return { listeners: [], error: `Could not list listeners with netstat: ${(error as Error).message}` };
  }
  try {
    const named = parseListeners443((await execFileAsync("lsof", ["-nP", "-iTCP:443", "-sTCP:LISTEN"], { timeout: 10_000 })).stdout);
    listeners = listeners.map((listener) => ({ ...listener, command: named.find((item) => item.address === listener.address)?.command ?? listener.command }));
  } catch { /* lsof exits 1 when it sees nothing; the netstat inventory already decided */ }
  return { listeners };
}

interface ForwardProbe { address: string; ok: boolean; status?: number; trusted?: boolean; error?: string }

/** TLS handshake and one HTTPS request to `host` through the given loopback address on port 443; the name is sent as SNI and Host. */
async function probeForward(address: string, host: string): Promise<ForwardProbe> {
  const handshake = await new Promise<{ trusted: boolean } | { error: string }>((resolve) => {
    const socket = tlsConnect({ host: address, port: 443, servername: host, rejectUnauthorized: false, timeout: 8_000 }, () => {
      const trusted = socket.authorized;
      socket.end();
      resolve({ trusted });
    });
    socket.on("error", (error) => resolve({ error: error.message }));
    socket.on("timeout", () => { socket.destroy(); resolve({ error: "timed out" }); });
  });
  if ("error" in handshake) return { address, ok: false, error: handshake.error };
  const options: RequestOptions = { host: address, port: 443, servername: host, headers: { host }, path: "/", method: "HEAD", rejectUnauthorized: false, timeout: 8_000 };
  return await new Promise((resolve) => {
    const req = request(options, (response) => { response.resume(); resolve({ address, ok: true, status: response.statusCode ?? 0, trusted: handshake.trusted }); });
    req.on("error", (error) => resolve({ address, ok: false, trusted: handshake.trusted, error: error.message }));
    req.on("timeout", () => { req.destroy(); resolve({ address, ok: false, error: "timed out" }); });
    req.end();
  });
}

export interface ForwardCheckResult {
  ok: boolean;
  host: string;
  curl: string;
  probes: ForwardProbe[];
  listeners: Listener[];
  problems: string[];
}

/** Runs without privileges. The IPv4 probe and the listener scan decide; `::1` is reported but only the IPv4 forward is required. */
export async function checkForward(host: string, probe: typeof probeForward = probeForward, scan: typeof listeners443 = listeners443): Promise<ForwardCheckResult> {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(host)) throw new DevFnError("DEVFN_RUNTIME_INVALID", "--check-host must be a hostname such as rhombus.localhost.");
  const problems: string[] = [];
  const probes = [await probe("127.0.0.1", host)];
  if (await isPortAvailable(0, "tcp", "::1")) probes.push(await probe("::1", host));
  if (!probes[0].ok) problems.push(`https://${host} did not answer through 127.0.0.1:443 (${probes[0].error ?? "no response"}). Start a preview that serves ${host}, and check the forward is installed.`);
  const scanned = await scan();
  const wide = scanned.listeners.filter((listener) => !listener.loopback);
  if (wide.length) problems.push(`Non-loopback listener on port 443: ${wide.map((listener) => `${listener.command} on ${listener.address}`).join(", ")}.`);
  const direct = scanned.listeners.filter((listener) => listener.loopback);
  if (direct.length) problems.push(`A process listens directly on loopback port 443 (${direct.map((listener) => `${listener.command} on ${listener.address}`).join(", ")}), so a response there cannot show the forward works. The redirect itself creates no listener.`);
  if (scanned.error) problems.push(scanned.error);
  return { ok: problems.length === 0, host, curl: `curl https://${host}`, probes, listeners: scanned.listeners, problems };
}

export async function forwardCommand(input: ForwardCommandInput): Promise<{ result: Record<string, unknown>; exitCode: number }> {
  const action = input.action;
  if (action === "check") {
    const result = await checkForward(input.checkHost ?? DEFAULT_CHECK_HOST);
    return { result: { ...result }, exitCode: result.ok ? 0 : 1 };
  }
  if (action !== "install" && action !== "undo" && action !== "print") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Usage: devfn forward-443 install|check|undo|print [--https-port <port>] [--ipv6|--no-ipv6] [--check-host <name>] [--dry-run].");
  }
  if (action === "undo") {
    const plan = privilegedPlan(renderUndoScript());
    if (input.dryRun) return { result: { ok: true, dryRun: true, script: plan.script }, exitCode: 0 };
    requireUnprivilegedMacos(false);
    const exitCode = runPrivileged(plan, input.json === true);
    return { result: { ok: exitCode === 0, action }, exitCode };
  }
  const httpsPort = await resolveForwardPort(input);
  const ipv6 = input.ipv6 ?? await isPortAvailable(0, "tcp", "::1");
  const options = { httpsPort, ipv6 };
  if (action === "print") return { result: { ok: true, httpsPort, ipv6, anchor: ANCHOR, rules: renderAnchorRules(options) }, exitCode: 0 };
  const plan = privilegedPlan(renderInstallScript(options));
  if (input.dryRun) return { result: { ok: true, dryRun: true, httpsPort, ipv6, script: plan.script }, exitCode: 0 };
  requireUnprivilegedMacos(false);
  const exitCode = runPrivileged(plan, input.json === true);
  return { result: { ok: exitCode === 0, action, httpsPort, ipv6 }, exitCode };
}
