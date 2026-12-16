import { spawnSync, execFile } from "node:child_process";
import { request, type RequestOptions } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";

import { DevFnError } from "@devfn/core";
import { isPortAvailable, requestedProxySettings } from "@devfn/ports";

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
export const LOADER_FILE = "/usr/local/libexec/com.superfunctions.devfn-pf-load";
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
    `rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${port}`,
    ...(options.ipv6 ? [`rdr pass on lo0 inet6 proto tcp from any to ::1 port 443 -> ::1 port ${port}`] : []),
    "",
  ].join("\n");
}

/** Loads only the anchor and records the pf enable token. It runs at boot and once per install. */
export function renderLoaderScript(): string {
  return fill(String.raw`#!/bin/sh
# Managed by devfn forward-443. Loads one pf anchor; changes no other rule.
PATH=/sbin:/usr/sbin:/bin:/usr/bin
umask 022
out=$(pfctl -E 2>&1) || { echo "pfctl -E failed: $out" >&2; exit 1; }
token=$(printf '%s\n' "$out" | sed -n 's/^Token : *\([0-9][0-9]*\).*/\1/p' | head -n 1)
[ -n "$token" ] || { echo "pfctl -E gave no token" >&2; exit 1; }
printf '%s\n' "$token" > @@TOKEN_FILE@@
if ! pfctl -a @@ANCHOR@@ -f @@ANCHOR_FILE@@; then
  pfctl -X "$token" >/dev/null 2>&1
  rm -f @@TOKEN_FILE@@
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

/** Shell function shared by install (rollback) and undo: releases only our pf token and flushes only our anchor. */
const UNDO_FUNCTION = String.raw`devfn_undo() {
  launchctl bootout system/@@LABEL@@ >/dev/null 2>&1 || true
  pfctl -a @@ANCHOR@@ -F nat >/dev/null 2>&1 || true
  pfctl -a @@ANCHOR@@ -F rules >/dev/null 2>&1 || true
  if [ -f @@TOKEN_FILE@@ ]; then
    token=$(head -n 1 @@TOKEN_FILE@@)
    case "$token" in ''|*[!0-9]*) ;; *) pfctl -X "$token" >/dev/null 2>&1 || true ;; esac
  fi
  rm -f @@PLIST_FILE@@ @@LOADER_FILE@@ @@ANCHOR_FILE@@ @@TOKEN_FILE@@ @@LOG_FILE@@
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
# The stock ruleset evaluates com.apple/* anchors; without that line the anchor would never run, so change nothing.
if ! pfctl -sn 2>/dev/null | grep -qF 'rdr-anchor "com.apple/*"'; then
  echo "The system pf ruleset does not evaluate com.apple/* anchors; nothing was changed." >&2
  exit 1
fi
before=$(pfctl -sn -sr 2>/dev/null | cksum)
work=$(mktemp -d /var/run/devfn-forward-443.XXXXXX)
trap 'rm -rf "$work"' EXIT
cat > "$work/anchor" <<'DEVFN_ANCHOR_EOF'
@@ANCHOR_RULES@@DEVFN_ANCHOR_EOF
cat > "$work/loader" <<'DEVFN_LOADER_EOF'
@@LOADER@@DEVFN_LOADER_EOF
cat > "$work/plist" <<'DEVFN_PLIST_EOF'
@@PLIST@@DEVFN_PLIST_EOF
pfctl -n -a @@ANCHOR@@ -f "$work/anchor"
plutil -lint "$work/plist" >/dev/null
devfn_undo
install -d -m 0755 -o root -g wheel /etc/pf.anchors /usr/local/libexec
install -m 0644 -o root -g wheel "$work/anchor" @@ANCHOR_FILE@@
install -m 0755 -o root -g wheel "$work/loader" @@LOADER_FILE@@
install -m 0644 -o root -g wheel "$work/plist" @@PLIST_FILE@@
if ! launchctl bootstrap system @@PLIST_FILE@@; then devfn_undo; exit 1; fi
loaded=0
i=0
while [ "$i" -lt 15 ]; do
  if pfctl -a @@ANCHOR@@ -sn 2>/dev/null | grep -qF -- '@@EXPECTED@@'; then loaded=1; break; fi
  i=$((i + 1))
  sleep 1
done
if [ "$loaded" -ne 1 ]; then
  echo "The anchor did not load; rolling back. Loader log:" >&2
  tail -n 20 @@LOG_FILE@@ >&2 2>/dev/null || true
  devfn_undo
  exit 1
fi
after=$(pfctl -sn -sr 2>/dev/null | cksum)
if [ "$before" != "$after" ]; then
  echo "WARNING: the system pf ruleset changed during install. Run: devfn forward-443 undo" >&2
  exit 1
fi
echo "Installed anchor @@ANCHOR@@ (127.0.0.1:443 -> 127.0.0.1:@@PORT@@) and LaunchDaemon @@LABEL@@."
echo "The system pf ruleset is unchanged."
`, { UNDO_FUNCTION: fill(UNDO_FUNCTION).trimEnd(), ANCHOR_RULES: renderAnchorRules(options), LOADER: renderLoaderScript(), PLIST: renderLaunchDaemonPlist(), EXPECTED: expected, PORT: String(port) });
}

/** The script of the one privileged undo step. Safe to run twice. */
export function renderUndoScript(): string {
  return fill(String.raw`set -eu
PATH=/sbin:/usr/sbin:/bin:/usr/bin
@@UNDO_FUNCTION@@
devfn_undo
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
  env: NodeJS.ProcessEnv;
}

/** The port DevFn's Caddy listens on for HTTPS: `--https-port`, then the DevFn setting, then the macOS default. */
export function resolveForwardPort(input: Pick<ForwardCommandInput, "httpsPort" | "env">): number {
  if (input.httpsPort !== undefined) return validateForwardPort(input.httpsPort);
  return validateForwardPort(requestedProxySettings(input.env, "darwin").httpsPort);
}

function requireUnprivilegedMacos(dryRun: boolean): void {
  if (dryRun) return;
  if (process.platform !== "darwin") throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "devfn forward-443 supports macOS only; Linux needs no forward (see the proxy docs).");
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "Run devfn forward-443 as your normal user: it asks for administrator rights once, only for the step that needs them.");
}

function runPrivileged(plan: PrivilegedPlan): number {
  const result = spawnSync(plan.argv[0], plan.argv.slice(1), { stdio: "inherit" });
  if (result.error) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", `Could not run sudo: ${result.error.message}`);
  return result.status ?? 1;
}

export interface Listener { command: string; address: string; loopback: boolean }

/** Reads `lsof -nP -iTCP:443 -sTCP:LISTEN` output; a listener is loopback only when its address is 127.0.0.1 or ::1. */
export function parseListeners443(output: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of output.split("\n").slice(1)) {
    const match = /^(\S+)\s.*\sTCP\s+(\S+):443\s+\(LISTEN\)\s*$/.exec(line.trim());
    if (!match) continue;
    const address = match[2].replace(/^\[|\]$/g, "");
    listeners.push({ command: match[1], address, loopback: address === "127.0.0.1" || address === "::1" });
  }
  return listeners;
}

const execFileAsync = promisify(execFile);

async function listeners443(): Promise<{ listeners: Listener[]; error?: string }> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP:443", "-sTCP:LISTEN"], { timeout: 10_000 });
    return { listeners: parseListeners443(stdout) };
  } catch (error) {
    // lsof exits 1 with no output when nothing listens.
    const failure = error as { code?: unknown; stdout?: unknown };
    if (failure.code === 1 && String(failure.stdout ?? "") === "") return { listeners: [] };
    return { listeners: [], error: `lsof failed: ${(error as Error).message}` };
  }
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
    const exitCode = runPrivileged(plan);
    return { result: { ok: exitCode === 0, action }, exitCode };
  }
  const httpsPort = resolveForwardPort(input);
  const ipv6 = input.ipv6 ?? await isPortAvailable(0, "tcp", "::1");
  const options = { httpsPort, ipv6 };
  if (action === "print") return { result: { ok: true, httpsPort, ipv6, anchor: ANCHOR, rules: renderAnchorRules(options) }, exitCode: 0 };
  const plan = privilegedPlan(renderInstallScript(options));
  if (input.dryRun) return { result: { ok: true, dryRun: true, httpsPort, ipv6, script: plan.script }, exitCode: 0 };
  requireUnprivilegedMacos(false);
  const exitCode = runPrivileged(plan);
  return { result: { ok: exitCode === 0, action, httpsPort, ipv6 }, exitCode };
}
