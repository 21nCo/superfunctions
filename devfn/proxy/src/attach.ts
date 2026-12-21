import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

import {
  effectiveProxySettings,
  FilePortRegistry,
  FORWARD_TARGET_PORT,
  installedForwardTarget,
  isProcessId,
  proxySettingsConflict,
  requestedProxySettings,
  sameProxySettings,
  withRoutingLock,
  type ProxySettings,
} from "@devfn/ports";
import { processGroupStatus, processIdentityStatus, startedProcessBirthSignature } from "@devfn/processes";

import { CaddyProxyController, proxyListenerPortsFor, type ProxyRoute } from "./index.js";

const execFileAsync = promisify(execFile);

const SINGLE_LOCAL_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_INTERVAL_MS = 100;
const FORWARD_PROBE_TIMEOUT_MS = 3_000;
const ATTACH_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type AttachTlsMode = "internal" | "none";

export type AttachErrorCode =
  | "DEVFN_ATTACH_INVALID"
  | "DEVFN_LOCAL_NAME_HELD"
  | "DEVFN_ROUTE_UNHEALTHY"
  | "DEVFN_ATTACH_STATE_INVALID";

export class AttachError extends Error {
  public constructor(
    public readonly code: AttachErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AttachError";
  }
}

export interface Forward443Status {
  installed: boolean;
  active: boolean;
  problems: string[];
}

export interface AttachHolderIdentity {
  pid: number;
  birthSignature: string;
  recordedAt?: string;
}

export interface AttachOptions {
  /** Single lowercase DNS label under `.localhost` (e.g. `diffpanel` or `diffpanel.localhost`). */
  name: string;
  /** Loopback TCP port the app listens on (1-65535). */
  port: number;
  /** Target loopback host (`127.0.0.1` or `::1`; defaults to `127.0.0.1`). */
  host?: string;
  /** TLS mode for the proxy route: `"internal"` (default) or `"none"` (plain HTTP). */
  tls?: AttachTlsMode;
  /** Override DevFn machine state directory. */
  stateDir?: string;
  /** Override environment variables for state directory and forward detection. */
  env?: NodeJS.ProcessEnv;
  /** Wait for the proxy route to answer before returning (defaults to `true`). */
  waitForHealth?: boolean;
  /** Request path for the route health probe (defaults to `"/"`). */
  healthPath?: string;
  /** Optional exact HTTP status required by the route health probe. */
  healthExpectedStatus?: number;
  /** Timeout in ms for route health wait (defaults to 10_000). */
  healthTimeoutMs?: number;
  /** Poll interval in ms for route health wait (defaults to 100). */
  healthIntervalMs?: number;
  /** Abort signal cancelling the attach health wait. */
  signal?: AbortSignal;
  /** Register process exit/signal handlers to release automatically (defaults to `true`). */
  registerExitHandlers?: boolean;
  /** Optional proxy controller override (for tests/fixtures). */
  proxy?: CaddyProxyController;
  /** Optional holder process identity override (defaults to current process). */
  holder?: AttachHolderIdentity;
  /** Optional unprivileged forward-443 verification override (for tests). */
  checkForward443?: (hostname: string) => Promise<{ ok: boolean; problems: string[] }>;
  /** Optional hook called right after the claim is written and before the proxy route is activated. */
  onClaimWritten?: () => Promise<void> | void;
}

export interface AttachHandle {
  name: string;
  hostname: string;
  /** Primary URL to print (`https://<name>.localhost` only when port 443 is active, else with port). */
  url: string;
  /** All reachable URLs for this attached route (primary first). */
  urls: string[];
  targetHost: "127.0.0.1" | "::1";
  targetPort: number;
  tls: AttachTlsMode;
  pid: number;
  instanceId: string;
  invocationId: string;
  forward443: Forward443Status;
  /** Remove the proxy route, name claim and registry invocation (idempotent). */
  release(): Promise<void>;
}

export interface AttachedName {
  name: string;
  hostname: string;
  url: string;
  urls: string[];
  targetHost: "127.0.0.1" | "::1";
  targetPort: number;
  tls: AttachTlsMode;
  pid: number;
  instanceId: string;
  invocationId: string;
  recordedAt: string;
}

export interface ReclaimedAttach {
  name: string;
  hostname: string;
  instanceId: string;
  pid?: number;
}

interface StoredLocalNameClaim {
  hostname: string;
  instanceId: string;
  invocationId: string;
  holder: string;
  holderRuntime?: string;
  kind?: "attach";
  pid?: number;
  birthSignature?: string;
  recordedAt?: string;
  targetHost?: "127.0.0.1" | "::1";
  targetPort?: number;
  tls?: AttachTlsMode;
  url?: string;
  urls?: string[];
}

export function defaultAttachStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, "devfn") : path.join(os.homedir(), ".local", "state", "devfn");
}

/**
 * Validate a plain `.localhost` attach name: one lowercase DNS label (1-63 chars,
 * `[a-z0-9-]`, no leading/trailing hyphen, no dots, no uppercase, never `localhost`).
 * A single lowercase `.localhost` suffix is accepted and stripped.
 */
export function validateAttachName(raw: unknown): { name: string; hostname: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new AttachError("DEVFN_ATTACH_INVALID", "Attach name must be a non-empty lowercase DNS label under .localhost.");
  }
  if (raw !== raw.toLowerCase()) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Attach name "${raw}" must be lowercase.`);
  }
  const hasSuffix = raw.endsWith(".localhost");
  const label = hasSuffix ? raw.slice(0, -".localhost".length) : raw;
  if (label.includes(".")) {
    const reason = hasSuffix
      ? `Attach name "${raw}" must be a single DNS label under .localhost without extra dots.`
      : `Attach name "${raw}" must be a single DNS label under .localhost (dots and non-.localhost domains are refused).`;
    throw new AttachError("DEVFN_ATTACH_INVALID", reason);
  }
  if (label === "localhost" || label.length === 0 || label.length > 63 || !SINGLE_LOCAL_LABEL.test(label)) {
    throw new AttachError(
      "DEVFN_ATTACH_INVALID",
      `Attach name "${raw}" must be a single lowercase DNS label (1-63 characters, letters, digits, hyphens, not starting or ending with a hyphen) under .localhost.`,
    );
  }
  return { name: label, hostname: `${label}.localhost` };
}

/**
 * Validate the upstream loopback target before any state is read or written.
 * Only literal `127.0.0.1` and `::1` (or `[::1]`) loopback addresses are permitted.
 */
export function validateAttachTarget(host: unknown, port: unknown): { targetHost: "127.0.0.1" | "::1"; targetPort: number } {
  const normalizedHost = host === undefined ? "127.0.0.1" : host === "[::1]" ? "::1" : host;
  if (normalizedHost !== "127.0.0.1" && normalizedHost !== "::1") {
    throw new AttachError(
      "DEVFN_ATTACH_INVALID",
      `Attach target host ${JSON.stringify(host)} must be a literal loopback address (127.0.0.1 or ::1); public exposure is refused.`,
    );
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AttachError(
      "DEVFN_ATTACH_INVALID",
      `Attach target port ${String(port)} must be an integer between 1 and 65535.`,
    );
  }
  return { targetHost: normalizedHost, targetPort: port };
}

function validateTls(tlsMode: unknown): AttachTlsMode {
  const mode = tlsMode === undefined ? "internal" : tlsMode;
  if (mode !== "internal" && mode !== "none") {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Attach tls mode ${JSON.stringify(tlsMode)} must be "internal" or "none".`);
  }
  return mode;
}

function validateHealthPath(healthPath: unknown): string {
  const value = healthPath === undefined ? "/" : healthPath;
  if (typeof value !== "string" || !/^\/[A-Za-z0-9._~!$&'()+,;=:@/?-]*$/.test(value) || value.includes("//") || value.split("?")[0]!.split("/").some((part) => part === "." || part === "..")) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Attach healthPath ${JSON.stringify(healthPath)} must be a normalized path starting with "/".`);
  }
  return value;
}

function localNamesFile(stateDir: string): string {
  return path.join(stateDir, "local-names.json");
}

function isAttachClaim(claim: StoredLocalNameClaim): claim is StoredLocalNameClaim & {
  kind: "attach";
  pid: number;
  birthSignature: string;
  recordedAt: string;
} {
  return claim.kind === "attach";
}

function parseClaimsFile(raw: unknown): StoredLocalNameClaim[] {
  if (!raw || typeof raw !== "object" || (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { claims?: unknown }).claims)) {
    throw new Error("Invalid local name claims.");
  }
  return (raw as { claims: unknown[] }).claims.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid local name claim.");
    const claim = entry as Record<string, unknown>;
    if ([claim.hostname, claim.instanceId, claim.invocationId, claim.holder].some((field) => typeof field !== "string" || !field)) {
      throw new Error("Invalid local name claim.");
    }
    if (claim.holderRuntime !== undefined && (typeof claim.holderRuntime !== "string" || !claim.holderRuntime)) {
      throw new Error("Invalid local name claim.");
    }
    if (claim.kind === "attach") {
      if (!isProcessId(claim.pid) || typeof claim.birthSignature !== "string" || !claim.birthSignature || typeof claim.recordedAt !== "string" || !claim.recordedAt) {
        throw new Error("Invalid attach local name claim.");
      }
      if (claim.targetHost !== undefined && claim.targetHost !== "127.0.0.1" && claim.targetHost !== "::1") {
        throw new Error("Invalid attach target host.");
      }
      if (claim.targetPort !== undefined && (!Number.isInteger(claim.targetPort) || (claim.targetPort as number) < 1 || (claim.targetPort as number) > 65535)) {
        throw new Error("Invalid attach target port.");
      }
      if (claim.tls !== undefined && claim.tls !== "internal" && claim.tls !== "none") {
        throw new Error("Invalid attach tls mode.");
      }
    }
    return claim as unknown as StoredLocalNameClaim;
  });
}

async function readLocalNameClaims(stateDir: string, ignoreUnreadable = false): Promise<{ claims: StoredLocalNameClaim[]; unreadable: boolean }> {
  const file = localNamesFile(stateDir);
  try {
    return { claims: parseClaimsFile(JSON.parse(await readFile(file, "utf8"))), unreadable: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { claims: [], unreadable: false };
    if (ignoreUnreadable) return { claims: [], unreadable: true };
    throw new AttachError(
      "DEVFN_ATTACH_STATE_INVALID",
      `Local name claims ${file} are unreadable; inspect or remove that file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function writeLocalNameClaims(stateDir: string, claims: readonly StoredLocalNameClaim[]): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const file = localNamesFile(stateDir);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify({ version: 1, claims }, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file).catch(async (error: unknown) => {
    await rm(temp, { force: true });
    throw error;
  });
}

async function attachHolderMayRun(pid: number, birthSignature: string, recordedAt?: string): Promise<boolean> {
  const status = await processIdentityStatus(pid, birthSignature, recordedAt);
  return status === "running" || status === "unverified";
}

function isAttachInstanceId(instanceId: string): boolean {
  return instanceId.startsWith("attach-");
}

function attachNameFromHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".localhost") ? lower.slice(0, -".localhost".length) : lower;
}

function formatDirectUrl(hostname: string, tlsMode: AttachTlsMode, settings: ProxySettings): string {
  if (tlsMode === "none") {
    return `http://${hostname}${settings.httpPort === 80 ? "" : `:${settings.httpPort}`}`;
  }
  return `https://${hostname}${settings.httpsPort === 443 ? "" : `:${settings.httpsPort}`}`;
}

/**
 * Reclaim attach claims, routes and registry invocations whose holding process
 * is verified dead (exited or PID reused with a different start identity).
 * Must be called under `withRoutingLock(stateDir)`.
 */
async function reclaimDeadAttachesLocked(
  stateDir: string,
  proxy: CaddyProxyController,
  registry: FilePortRegistry,
  ignoreUnreadable: boolean,
): Promise<{ claims: StoredLocalNameClaim[]; reclaimed: ReclaimedAttach[]; unreadable: boolean }> {
  const { claims, unreadable } = await readLocalNameClaims(stateDir, ignoreUnreadable);
  const kept: StoredLocalNameClaim[] = [];
  const deadClaims: Array<{ hostname: string; instanceId: string; invocationId: string; pid: number }> = [];
  const liveAttachInstances = new Set<string>();

  for (const claim of claims) {
    if (!isAttachClaim(claim)) {
      kept.push(claim);
      continue;
    }
    if (await attachHolderMayRun(claim.pid, claim.birthSignature, claim.recordedAt)) {
      kept.push(claim);
      liveAttachInstances.add(claim.instanceId);
    } else {
      deadClaims.push({ hostname: claim.hostname, instanceId: claim.instanceId, invocationId: claim.invocationId, pid: claim.pid });
    }
  }

  const reclaimed: ReclaimedAttach[] = [];
  const handledInstances = new Set<string>();

  for (const dead of deadClaims) {
    handledInstances.add(dead.instanceId);
    await proxy.removeInstance(dead.instanceId);
    await registry.release({ invocationId: dead.invocationId });
    reclaimed.push({ name: attachNameFromHostname(dead.hostname), hostname: dead.hostname, instanceId: dead.instanceId, pid: dead.pid });
  }

  // Also reclaim any orphaned attach-* routes whose claim is already gone and whose registry owner is verified dead.
  const routedIds = await proxy.routedInstanceIds().catch(() => [] as string[]);
  for (const instanceId of routedIds) {
    if (!isAttachInstanceId(instanceId) || liveAttachInstances.has(instanceId) || handledInstances.has(instanceId)) continue;
    if (await registry.instanceMayRun(instanceId)) continue;
    const state = await proxy.instanceRouteState(instanceId);
    const hostname = [...state.committed, ...(state.pending ?? [])][0]?.hostname ?? `${instanceId}.localhost`;
    await proxy.removeInstance(instanceId);
    await registry.release({ instanceId });
    reclaimed.push({ name: attachNameFromHostname(hostname), hostname, instanceId });
  }

  if (deadClaims.length > 0 && !unreadable) {
    await writeLocalNameClaims(stateDir, kept);
  }

  return { claims: kept, reclaimed, unreadable };
}

/**
 * Reclaim attach claims and proxy routes whose holder is verified dead (exited
 * or PID reused). Safe to call from `attach`, `up`, `down`, `ports gc`, and `doctor`.
 */
export async function reclaimDeadAttaches(
  requestedStateDir?: string,
  options: { proxy?: CaddyProxyController; env?: NodeJS.ProcessEnv; ignoreUnreadable?: boolean } = {},
): Promise<ReclaimedAttach[]> {
  const stateDir = path.resolve(requestedStateDir ?? defaultAttachStateDir(options.env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir);
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  return await withRoutingLock(stateDir, async () => {
    const { reclaimed } = await reclaimDeadAttachesLocked(stateDir, proxy, registry, options.ignoreUnreadable === true);
    return reclaimed;
  });
}

/**
 * List currently live attached names in `stateDir`. By default reclaims verified-dead
 * attach holders before returning the live list.
 */
export async function listAttachedNames(
  requestedStateDir?: string,
  options: { reclaim?: boolean; proxy?: CaddyProxyController; env?: NodeJS.ProcessEnv; ignoreUnreadable?: boolean } = {},
): Promise<AttachedName[]> {
  const stateDir = path.resolve(requestedStateDir ?? defaultAttachStateDir(options.env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir);
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const settings = (await effectiveProxySettings(stateDir).catch(() => ({ settings: requestedProxySettings() }))).settings;

  const claims = await withRoutingLock(stateDir, async () => {
    if (options.reclaim !== false) {
      return (await reclaimDeadAttachesLocked(stateDir, proxy, registry, options.ignoreUnreadable === true)).claims;
    }
    const { claims: raw } = await readLocalNameClaims(stateDir, options.ignoreUnreadable === true);
    const live: StoredLocalNameClaim[] = [];
    for (const claim of raw) {
      if (isAttachClaim(claim) && await attachHolderMayRun(claim.pid, claim.birthSignature, claim.recordedAt)) live.push(claim);
    }
    return live;
  });

  const attached: AttachedName[] = [];
  for (const claim of claims) {
    if (!isAttachClaim(claim)) continue;
    const tlsMode: AttachTlsMode = claim.tls ?? "internal";
    const directUrl = formatDirectUrl(claim.hostname, tlsMode, settings);
    const url = claim.url ?? directUrl;
    const urls = claim.urls?.length ? claim.urls : url === directUrl ? [url] : [url, directUrl];
    attached.push({
      name: attachNameFromHostname(claim.hostname),
      hostname: claim.hostname,
      url,
      urls,
      targetHost: claim.targetHost ?? "127.0.0.1",
      targetPort: claim.targetPort ?? 0,
      tls: tlsMode,
      pid: claim.pid,
      instanceId: claim.instanceId,
      invocationId: claim.invocationId,
      recordedAt: claim.recordedAt,
    });
  }
  return attached.sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0));
}

async function releaseAttachInternal(stateDir: string, instanceId: string, invocationId: string, proxy: CaddyProxyController): Promise<void> {
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  await withRoutingLock(stateDir, async () => {
    await proxy.removeInstance(instanceId);
    const { claims, unreadable } = await readLocalNameClaims(stateDir, true);
    if (!unreadable) {
      const remaining = claims.filter((claim) => !(claim.instanceId === instanceId && claim.invocationId === invocationId));
      if (remaining.length !== claims.length) await writeLocalNameClaims(stateDir, remaining);
    }
    await registry.release({ invocationId });
  });
}

async function probeAttachRouteOnce(input: {
  hostname: string;
  tls: AttachTlsMode;
  port: number;
  path: string;
  expectedStatus?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status?: number; reason: string }> {
  const secure = input.tls === "internal";
  const defaultPort = secure ? 443 : 80;
  const hostHeader = input.port === defaultPort ? input.hostname : `${input.hostname}:${input.port}`;
  const timeoutMs = Math.max(1, input.timeoutMs);
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; status?: number; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      request.destroy();
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, reason: "Attach route health check was cancelled." });
    const timer = setTimeout(() => finish({ ok: false, reason: `Timed out after ${timeoutMs} ms waiting for ${input.hostname}.` }), timeoutMs);
    const options = {
      host: "127.0.0.1",
      port: input.port,
      method: "GET",
      path: input.path,
      agent: false as const,
      headers: { Host: hostHeader, Accept: "*/*", Connection: "close" },
    };
    const onResponse = (response: http.IncomingMessage) => {
      response.resume();
      const status = response.statusCode ?? 0;
      if (input.expectedStatus !== undefined) {
        finish(status === input.expectedStatus
          ? { ok: true, status, reason: `HTTP ${status}` }
          : { ok: false, status, reason: `Expected HTTP ${input.expectedStatus} through proxy, got ${status}.` });
        return;
      }
      if (status === 502 || status === 503 || status === 504 || status < 100) {
        finish({ ok: false, status, reason: `Proxy returned HTTP ${status} for ${input.hostname}.` });
        return;
      }
      finish({ ok: true, status, reason: `HTTP ${status}` });
    };
    const request = secure
      ? https.request({ ...options, servername: input.hostname, rejectUnauthorized: false }, onResponse)
      : http.request(options, onResponse);
    request.once("error", (error: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: `Could not reach proxy listener 127.0.0.1:${input.port} (${error.code ?? error.message}).` });
    });
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });
    request.end();
  });
}

async function waitForAttachHealth(input: {
  hostname: string;
  tls: AttachTlsMode;
  port: number;
  path: string;
  expectedStatus?: number;
  timeoutMs: number;
  intervalMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  const deadline = Date.now() + Math.max(1, input.timeoutMs);
  let lastReason = `Route ${input.hostname} did not become healthy.`;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || input.signal?.aborted) {
      throw new AttachError("DEVFN_ROUTE_UNHEALTHY", `Attached route ${input.hostname} failed health check: ${lastReason}`, { hostname: input.hostname });
    }
    const result = await probeAttachRouteOnce({ ...input, timeoutMs: remaining });
    if (result.ok) return;
    lastReason = result.reason;
    const waitMs = Math.min(input.intervalMs, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
}

/**
 * Unprivileged check equivalent to `devfn forward-443 check`: verifies that
 * `127.0.0.1:443` completes TLS+HTTP for `hostname` and that no process listens
 * directly on port 443 (a pf redirect creates no listener). Never uses sudo or
 * changes system settings.
 */
async function defaultCheckForward443(hostname: string): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = [];
  const handshake = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
    const socket = tls.connect({ host: "127.0.0.1", port: 443, servername: hostname, rejectUnauthorized: false, timeout: FORWARD_PROBE_TIMEOUT_MS }, () => {
      socket.end();
      resolve({ ok: true });
    });
    socket.once("error", (error) => resolve({ ok: false, error: error.message }));
    socket.once("timeout", () => { socket.destroy(); resolve({ ok: false, error: "timed out" }); });
  });
  if (!handshake.ok) {
    problems.push(`https://${hostname} did not complete TLS through 127.0.0.1:443 (${handshake.error}).`);
  } else {
    const responseOk = await new Promise<string | undefined>((resolve) => {
      const req = https.request(
        { host: "127.0.0.1", port: 443, servername: hostname, headers: { Host: hostname }, path: "/", method: "HEAD", rejectUnauthorized: false, timeout: FORWARD_PROBE_TIMEOUT_MS },
        (response) => { response.resume(); resolve(undefined); },
      );
      req.once("error", (error) => resolve(error.message));
      req.once("timeout", () => { req.destroy(); resolve("timed out"); });
      req.end();
    });
    if (responseOk) problems.push(`https://${hostname} did not answer through 127.0.0.1:443 (${responseOk}).`);
  }

  try {
    const { stdout, stderr } = await execFileAsync("netstat", ["-an", "-p", "tcp"], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
    if (stderr.trim() !== "" || !/^Proto\s/m.test(stdout)) {
      problems.push("Could not verify port 443 listeners with netstat.");
    } else {
      for (const line of stdout.split("\n")) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 6 || !fields[0].startsWith("tcp") || fields[fields.length - 1] !== "LISTEN") continue;
        const match = /^(.*)[.:]443$/.exec(fields[3]);
        if (match) problems.push(`A process listens directly on ${match[1]}:443 instead of the pf forward.`);
      }
    }
  } catch (error) {
    problems.push(`Could not list port 443 listeners with netstat: ${error instanceof Error ? error.message : String(error)}`);
  }

  return { ok: problems.length === 0, problems };
}

function registerProcessExitRelease(release: () => Promise<void>): () => void {
  let active = true;
  const onBeforeExit = () => {
    if (!active) return;
    unregister();
    void release();
  };
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  const unregister = () => {
    if (!active) return;
    active = false;
    process.removeListener("beforeExit", onBeforeExit);
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    signalHandlers.clear();
  };
  process.on("beforeExit", onBeforeExit);
  for (const signal of ATTACH_SIGNALS) {
    const handler = () => {
      unregister();
      void release().finally(() => {
        if (process.listenerCount(signal) === 0) {
          try { process.kill(process.pid, signal); } catch { /* exiting */ }
        }
      });
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  return unregister;
}

/**
 * Claim `<name>.localhost` for a loopback port, install its route in DevFn's
 * supervised Caddy, wait for route health, and return the URL and `release()`.
 */
export async function attach(options: AttachOptions): Promise<AttachHandle> {
  // Refuse invalid names, non-loopback targets and bad options before touching any state.
  const { name, hostname } = validateAttachName(options.name);
  const { targetHost, targetPort } = validateAttachTarget(options.host, options.port);
  const tlsMode = validateTls(options.tls);
  const healthPath = validateHealthPath(options.healthPath);
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthIntervalMs = options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  if (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs < 1) {
    throw new AttachError("DEVFN_ATTACH_INVALID", "healthTimeoutMs must be a positive number.");
  }
  if (!Number.isFinite(healthIntervalMs) || healthIntervalMs < 1) {
    throw new AttachError("DEVFN_ATTACH_INVALID", "healthIntervalMs must be a positive number.");
  }

  const stateDir = path.resolve(options.stateDir ?? defaultAttachStateDir(options.env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir);
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));

  const pid = options.holder?.pid ?? process.pid;
  if (!isProcessId(pid)) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Attach holder PID ${String(pid)} is invalid.`);
  }
  const birthSignature = options.holder?.birthSignature ?? await startedProcessBirthSignature(pid);
  if (!birthSignature) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Could not read process start identity for PID ${pid}.`);
  }
  const recordedAt = options.holder?.recordedAt ?? new Date().toISOString();
  const shortId = randomUUID().slice(0, 8);
  const instanceId = `attach-${name}-pid-${pid}-${shortId}`;
  const invocationId = randomUUID();
  const routeTls: ProxyRoute["tls"] = tlsMode === "none" ? "off" : "internal";

  let settings!: ProxySettings;
  let directUrl!: string;
  let claimPersisted = false;
  let upsertAttempted = false;

  const rollback = async () => {
    try {
      await withRoutingLock(stateDir, async () => {
        if (upsertAttempted) await proxy.removeInstance(instanceId).catch(() => undefined);
        if (claimPersisted) {
          const { claims, unreadable } = await readLocalNameClaims(stateDir, true);
          if (!unreadable) {
            const remaining = claims.filter((claim) => !(claim.instanceId === instanceId && claim.invocationId === invocationId));
            if (remaining.length !== claims.length) await writeLocalNameClaims(stateDir, remaining);
          }
        }
        await registry.release({ invocationId, errorCode: "DEVFN_ATTACH_FAILED" }).catch(() => undefined);
      });
    } catch { /* best-effort rollback */ }
  };

  try {
    await withRoutingLock(stateDir, async () => {
      // 1. Reclaim any dead attach claims/routes first.
      const { claims } = await reclaimDeadAttachesLocked(stateDir, proxy, registry, false);

      // 2. Check existing claims in local-names.json (both attach and devfn up --name).
      const registryState = await registry.read();
      const keptClaims: StoredLocalNameClaim[] = [];
      let claimsPruned = false;
      for (const existing of claims) {
        if (isAttachClaim(existing)) {
          keptClaims.push(existing);
          continue;
        }
        const invocation = registryState.invocations.find((item) => item.id === existing.invocationId && item.instanceId === existing.instanceId);
        if (!invocation || invocation.state === "stopped" || invocation.state === "failed") {
          claimsPruned = true;
          continue;
        }
        if (await registry.instanceMayRun(existing.instanceId)) {
          keptClaims.push(existing);
        } else {
          claimsPruned = true;
          // Reclaim dead lifecycle's local route if it has no public tunnel routes.
          const state = await proxy.instanceRouteState(existing.instanceId);
          const allRoutes = [...state.committed, ...(state.pending ?? [])];
          if (allRoutes.length > 0 && allRoutes.every((route) => route.exposure !== "public")) {
            await proxy.removeInstance(existing.instanceId);
          }
        }
      }

      const conflictingClaim = keptClaims.find((claim) => claim.hostname.toLowerCase() === hostname);
      if (conflictingClaim) {
        if (claimsPruned) await writeLocalNameClaims(stateDir, keptClaims);
        if (isAttachClaim(conflictingClaim)) {
          throw new AttachError(
            "DEVFN_LOCAL_NAME_HELD",
            `${hostname} is held by attach process pid ${conflictingClaim.pid}.`,
            { hostname, holderInstanceId: conflictingClaim.instanceId, holder: conflictingClaim.holder, holderKind: "attach", holderPid: conflictingClaim.pid },
          );
        }
        const runtimeNote = conflictingClaim.holderRuntime ? ` (runtime ${conflictingClaim.holderRuntime})` : "";
        throw new AttachError(
          "DEVFN_LOCAL_NAME_HELD",
          `${hostname} is held by the DevFn lifecycle in ${conflictingClaim.holder}${runtimeNote}.`,
          { hostname, holderInstanceId: conflictingClaim.instanceId, holder: conflictingClaim.holder, holderKind: "lifecycle", ...(conflictingClaim.holderRuntime ? { holderRuntime: conflictingClaim.holderRuntime } : {}) },
        );
      }

      // 3. Check proxy-routes.json (and pending) for any holder of this hostname not already in local-names.json.
      const routeHolders = await proxy.hostnameHolders([hostname], instanceId);
      for (const held of routeHolders) {
        if (held.serviceProcess !== undefined) {
          const status = await processGroupStatus(held.serviceProcess.pid, held.serviceProcess.birthSignature);
          if (status === "running" || status === "unverified") {
            throw new AttachError(
              "DEVFN_LOCAL_NAME_HELD",
              `${hostname} is held by service process pid ${held.serviceProcess.pid} (${held.instanceId}).`,
              { hostname, holderInstanceId: held.instanceId, holderPid: held.serviceProcess.pid, holderKind: "service" },
            );
          }
          continue;
        }
        if (await registry.instanceMayRun(held.instanceId)) {
          const where = held.holder
            ? `the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}`
            : `DevFn instance ${held.instanceId}`;
          throw new AttachError(
            "DEVFN_LOCAL_NAME_HELD",
            `${hostname} is held by ${where}.`,
            { hostname, holderInstanceId: held.instanceId, ...(held.holder ? { holder: held.holder } : {}), ...(held.holderRuntime ? { holderRuntime: held.holderRuntime } : {}), holderKind: "lifecycle" },
          );
        }
        const heldState = await proxy.instanceRouteState(held.instanceId);
        const allRoutes = [...heldState.committed, ...(heldState.pending ?? [])];
        if (allRoutes.every((route) => route.exposure !== "public")) {
          await proxy.removeInstance(held.instanceId);
        } else {
          throw new AttachError(
            "DEVFN_LOCAL_NAME_HELD",
            `${hostname} is held by DevFn instance ${held.instanceId} with public routes; run devfn ports gc first.`,
            { hostname, holderInstanceId: held.instanceId, holderKind: "lifecycle" },
          );
        }
      }

      // 4. Resolve proxy settings and reserve a ready registry invocation recording holder identity.
      const effective = await effectiveProxySettings(stateDir);
      if (effective.running && effective.requested === undefined) requestedProxySettings();
      if (effective.running && effective.requested && !sameProxySettings(effective.settings, effective.requested)) {
        throw proxySettingsConflict(effective.settings, effective.requested, effective.owner?.pid);
      }
      settings = effective.settings;
      directUrl = formatDirectUrl(hostname, tlsMode, settings);

      const listenerPorts = proxyListenerPortsFor([{ tls: routeTls }], settings);
      await registry.reserve({
        projectId: "attach",
        instanceId,
        invocationId,
        profile: "attach",
        requests: [],
        proxyListenerPorts: listenerPorts,
      });
      await registry.recordOwners(invocationId, "attach", [{ process: { pid, birthSignature, recordedAt } }]);
      await registry.markActive(invocationId);

      // 5. Persist claim in local-names.json before activating the route.
      const claim: StoredLocalNameClaim = {
        hostname,
        instanceId,
        invocationId,
        holder: `attach (pid ${pid})`,
        kind: "attach",
        pid,
        birthSignature,
        recordedAt,
        targetHost,
        targetPort,
        tls: tlsMode,
        url: directUrl,
        urls: [directUrl],
      };
      await writeLocalNameClaims(stateDir, [...keptClaims, claim]);
      claimPersisted = true;

      if (options.onClaimWritten) await options.onClaimWritten();

      // 6. Activate route in supervised Caddy.
      upsertAttempted = true;
      await proxy.upsert([{
        id: `${instanceId}:${name}`,
        instanceId,
        hostname,
        targetHost,
        targetPort,
        tls: routeTls,
      }], instanceId);
    });

    // 7. Wait for route health through the proxy listener (outside routing.lock).
    const installedTarget = installedForwardTarget({ env: options.env ?? process.env });
    if (options.waitForHealth !== false) {
      const probePort = tlsMode === "none"
        ? settings.httpPort
        : installedTarget === settings.httpsPort ? 443 : settings.httpsPort;
      await waitForAttachHealth({
        hostname,
        tls: tlsMode,
        port: probePort,
        path: healthPath,
        expectedStatus: options.healthExpectedStatus,
        timeoutMs: healthTimeoutMs,
        intervalMs: healthIntervalMs,
        signal: options.signal,
      });
    }

    // 8. Determine whether forward-443 is installed and passing (without ever requesting privileges).
    const forwardInstalled = installedTarget !== undefined && (installedTarget === settings.httpsPort || installedTarget === FORWARD_TARGET_PORT);
    let forward443: Forward443Status = { installed: forwardInstalled, active: false, problems: [] };
    let url = directUrl;
    let urls = [directUrl];

    if (tlsMode === "internal" && settings.httpsPort !== 443 && forwardInstalled) {
      const check = await (options.checkForward443 ?? defaultCheckForward443)(hostname);
      forward443 = { installed: true, active: check.ok, problems: check.problems };
      if (check.ok) {
        url = `https://${hostname}`;
        urls = [url, directUrl];
        // Update stored URL so status/url commands report the active port-less URL.
        await withRoutingLock(stateDir, async () => {
          const { claims, unreadable } = await readLocalNameClaims(stateDir, true);
          if (unreadable) return;
          let updated = false;
          const next = claims.map((claim) => {
            if (claim.instanceId === instanceId && claim.invocationId === invocationId) {
              updated = true;
              return { ...claim, url, urls };
            }
            return claim;
          });
          if (updated) await writeLocalNameClaims(stateDir, next);
        }).catch(() => undefined);
      }
    }

    let unregisterExitHandlers: () => void = () => undefined;
    let releasePromise: Promise<void> | undefined;
    const release = (): Promise<void> => {
      releasePromise ??= (async () => {
        unregisterExitHandlers();
        await releaseAttachInternal(stateDir, instanceId, invocationId, proxy);
      })();
      return releasePromise;
    };

    if (options.registerExitHandlers !== false) {
      unregisterExitHandlers = registerProcessExitRelease(release);
    }

    return {
      name,
      hostname,
      url,
      urls,
      targetHost,
      targetPort,
      tls: tlsMode,
      pid,
      instanceId,
      invocationId,
      forward443,
      release,
    };
  } catch (error) {
    await rollback();
    throw error;
  }
}
