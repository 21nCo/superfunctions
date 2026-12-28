import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  ADMIN_PORT_ENV,
  checkForward,
  defaultProxySettings,
  defaultStateDir,
  effectiveProxySettings,
  FilePortRegistry,
  FORWARD_TARGET_PORT,
  HTTP_PORT_ENV,
  HTTPS_PORT_ENV,
  installedForwardTarget,
  isAttachLocalNameClaim,
  isProcessId,
  localNamesFile,
  probeForward,
  proxySettingsConflict,
  readLocalNameClaims as readSharedLocalNameClaims,
  requestedProxySettings,
  sameProxySettings,
  withRoutingLock,
  writeLocalNameClaims,
  type ProxySettings,
  type StoredLocalNameClaim,
} from "@devfn/ports";
import { processGroupStatus, processIdentityStatus, startedProcessBirthSignature } from "@devfn/processes";

import { unsupportedProxy } from "./bundled/compat.js";
import { ensureSetup, FORWARD_COMMAND, planSetup, SETUP_COMMAND, type PlainNames, type SetupOptions, type SetupPlan, type SetupStep, type SetupSystem } from "./bundled/consent.js";
import { CaddyProxyController, proxyListenerPortsFor, type ProxyRoute } from "./index.js";
import { waitForRouteHealth } from "./route-health.js";

const SINGLE_LOCAL_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_INTERVAL_MS = 100;
/** The project every attach reserves under in the registry. */
const ATTACH_PROJECT = "attach";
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
  /** Used instead of `process.env`: state directory, ports, forward detection, and what Caddy is found with and runs in. */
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
  /** With `plainNames`: why the URL still has a port, in one line. */
  reason?: string;
  fallback?: false;
  /** Remove the proxy route, name claim and registry invocation (idempotent). */
  release(): Promise<void>;
}

/** What `attach` with `plainNames` returns when the name has no route: the app on its own port, with nothing to release. */
export interface AttachFallback {
  name: string;
  hostname: string;
  /** `http://<name>.localhost:<port>`. */
  url: string;
  urls: string[];
  targetHost: "127.0.0.1" | "::1";
  targetPort: number;
  fallback: true;
  /** Why the app has no plain name, and how to get one, in one line. */
  reason: string;
  release(): Promise<void>;
}

/** Options of `ensurePlainNames`; `app` is the name the app will attach. */
export interface EnsurePlainNamesOptions extends Omit<SetupOptions, "again" | "app"> { app: string }

export { SETUP_COMMAND, type PlainNames, type SetupOptions, type SetupPlan, type SetupStep, type SetupSystem };

/**
 * Whether apps on this computer can open on `https://<app>.localhost` without a port. The first time, and only when
 * the app passes `interactive: true` and runs in a terminal, it names each missing step and asks the user once. Pass
 * the result to `attach` as `plainNames`. Only an invalid `app` throws.
 */
export async function ensurePlainNames(options: EnsurePlainNamesOptions): Promise<PlainNames> {
  return await ensureSetup({ ...options, app: validateAttachName(options.app).name });
}

/** `devfn setup`: ask again, whatever was answered before. */
export async function setUpPlainNames(options: Omit<SetupOptions, "again" | "app"> = {}): Promise<PlainNames> {
  return await ensureSetup({ ...options, again: true });
}

/** `devfn setup --dry-run`: the steps still missing, with their scripts. Changes nothing. */
export async function planPlainNames(options: Pick<SetupOptions, "env" | "stateDir" | "system"> = {}): Promise<SetupPlan> {
  return await planSetup(options);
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

export { defaultStateDir as defaultAttachStateDir };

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

function validateRouteOptions(options: Pick<AttachOptions, "tls" | "healthPath" | "healthTimeoutMs" | "healthIntervalMs">) {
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
  return { tlsMode, healthPath, healthTimeoutMs, healthIntervalMs };
}

async function readLocalNameClaims(stateDir: string, ignoreUnreadable = false): Promise<{ claims: StoredLocalNameClaim[]; unreadable: boolean }> {
  try {
    return await readSharedLocalNameClaims(stateDir, { ignoreUnreadable });
  } catch (error) {
    const file = localNamesFile(stateDir);
    throw new AttachError(
      "DEVFN_ATTACH_STATE_INVALID",
      `Local name claims ${file} are unreadable; inspect or remove that file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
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
    if (!isAttachLocalNameClaim(claim)) {
      kept.push(claim);
      continue;
    }
    if (!claim.cleanupPending && await attachHolderMayRun(claim.pid, claim.birthSignature, claim.recordedAt)) {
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

  // Also reclaim any orphaned attach-* routes whose claim is already gone and whose registry owner is verified dead. The
  // recorded attach reservation proves whose they are: any other instance may share the prefix.
  const reservedByAttach = new Set((await registry.read()).invocations.filter((item) => item.projectId === ATTACH_PROJECT).map((item) => item.instanceId));
  const routedIds = await proxy.routedInstanceIds().catch(() => [] as string[]);
  for (const instanceId of routedIds) {
    if (!isAttachInstanceId(instanceId) || !reservedByAttach.has(instanceId) || liveAttachInstances.has(instanceId) || handledInstances.has(instanceId)) continue;
    if (await registry.instanceMayRun(instanceId)) continue;
    const state = await proxy.instanceRouteState(instanceId);
    const routes = [...state.committed, ...(state.pending ?? [])];
    if (routes.some((route) => route.serviceProcess)) { handledInstances.add(instanceId); continue; } // An attach records none, so this is a service's.
    const hostname = routes[0]?.hostname ?? `${instanceId}.localhost`;
    handledInstances.add(instanceId);
    await proxy.removeInstance(instanceId);
    await registry.release({ instanceId });
    reclaimed.push({ name: attachNameFromHostname(hostname), hostname, instanceId });
  }

  // Also reclaim any attach-* registry invocations left by a crash before claim/route writes; skip already-ended states.
  const registryState = await registry.read();
  for (const invocation of registryState.invocations) {
    if (invocation.state === "stopped" || invocation.state === "failed" || invocation.projectId !== ATTACH_PROJECT || !isAttachInstanceId(invocation.instanceId)) continue;
    if (liveAttachInstances.has(invocation.instanceId) || handledInstances.has(invocation.instanceId)) continue;
    if (await registry.instanceMayRun(invocation.instanceId)) continue;
    handledInstances.add(invocation.instanceId);
    await proxy.removeInstance(invocation.instanceId);
    await registry.release({ invocationId: invocation.id });
    const nameMatch = /^attach-(.+)-pid-\d+-[^-]+$/.exec(invocation.instanceId);
    const name = nameMatch ? nameMatch[1] : invocation.instanceId;
    reclaimed.push({ name, hostname: `${name}.localhost`, instanceId: invocation.instanceId });
  }

  if (deadClaims.length > 0 && !unreadable) {
    await writeLocalNameClaims(stateDir, kept);
  }

  return { claims: kept, reclaimed, unreadable };
}

/**
 * Whether any claim, unfinished registry invocation or route belongs to an attach. Read without the routing lock:
 * each file is replaced atomically, and one that cannot be read counts as evidence, so the locked sweep decides.
 */
async function hasAttachState(stateDir: string, registry: FilePortRegistry): Promise<boolean> {
  try {
    if ((await readSharedLocalNameClaims(stateDir)).claims.some(isAttachLocalNameClaim)) return true;
    if ((await registry.read()).invocations.some((item) => item.state !== "stopped" && item.state !== "failed" && isAttachInstanceId(item.instanceId))) return true;
    for (const file of ["proxy-routes.json", "proxy-routes.pending.json"]) {
      const text = await readFile(path.join(stateDir, file), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (/"instanceId"\s*:\s*"attach-/.test(text)) return true;
    }
    return false;
  } catch { return true; }
}

/**
 * Reclaim attach claims and proxy routes whose holder is verified dead (exited
 * or PID reused). Safe to call from `attach`, `up`, `down`, `ports gc`, and `doctor`.
 * Without any attach state it returns at once, so a command never waits for the
 * routing lock here; `signal` ends a wait that is needed.
 */
export async function reclaimDeadAttaches(
  requestedStateDir?: string,
  options: { proxy?: CaddyProxyController; env?: NodeJS.ProcessEnv; ignoreUnreadable?: boolean; signal?: AbortSignal } = {},
): Promise<ReclaimedAttach[]> {
  const env = options.env ?? process.env;
  const stateDir = path.resolve(requestedStateDir ?? defaultStateDir(env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  if (!await hasAttachState(stateDir, registry)) return [];
  return await withRoutingLock(stateDir, async () => {
    if (await unsupportedProxy(stateDir)) return []; // Its own DevFn version reclaims those.
    const { reclaimed } = await reclaimDeadAttachesLocked(stateDir, proxy, registry, options.ignoreUnreadable === true);
    return reclaimed;
  }, options.signal ? { signal: options.signal } : {});
}

/**
 * List currently live attached names in `stateDir`. By default reclaims verified-dead
 * attach holders before returning the live list.
 */
export async function listAttachedNames(
  requestedStateDir?: string,
  options: {
    reclaim?: boolean;
    proxy?: CaddyProxyController;
    env?: NodeJS.ProcessEnv;
    ignoreUnreadable?: boolean;
    checkForward443?: (hostname: string) => Promise<{ ok: boolean; problems: string[] }>;
  } = {},
): Promise<AttachedName[]> {
  const env = options.env ?? process.env;
  const stateDir = path.resolve(requestedStateDir ?? defaultStateDir(env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const claims = options.reclaim !== false && !await unsupportedProxy(stateDir)
    ? await withRoutingLock(stateDir, async () => (await reclaimDeadAttachesLocked(stateDir, proxy, registry, options.ignoreUnreadable === true)).claims)
    : await (async () => {
      const { claims: raw } = await readLocalNameClaims(stateDir, options.ignoreUnreadable === true);
      const live: StoredLocalNameClaim[] = [];
      for (const claim of raw) {
        if (isAttachLocalNameClaim(claim) && !claim.cleanupPending && await attachHolderMayRun(claim.pid, claim.birthSignature, claim.recordedAt)) live.push(claim);
      }
      return live;
    })();

  const attached: AttachedName[] = [];
  const attachClaims = claims.filter(isAttachLocalNameClaim).filter((claim) => !claim.cleanupPending);
  if (!attachClaims.length) return attached;
  // Listing never fails on settings only a start would use.
  const settings = (await effectiveProxySettings(stateDir, env).catch(() => ({ settings: defaultProxySettings() }))).settings;
  const installedTarget = installedForwardTarget({ env });
  const forwardInstalled = installedTarget !== undefined && (installedTarget === settings.httpsPort || installedTarget === FORWARD_TARGET_PORT);
  const legacyForwardToMain = installedTarget === settings.httpsPort && settings.httpsPort !== 443;
  for (const claim of attachClaims) {
    // A name is reserved before its route is active; only an active one has a URL that answers.
    const state = await proxy.instanceRouteState(claim.instanceId).catch((error: unknown) => {
      if (options.ignoreUnreadable) return undefined;
      throw error;
    });
    if (!state?.committed.length) continue;
    const tlsMode: AttachTlsMode = claim.tls ?? "internal";
    const directUrl = formatDirectUrl(claim.hostname, tlsMode, settings);
    const portlessUrl = `https://${claim.hostname}`;
    let url = directUrl;
    let urls = [directUrl];
    if (tlsMode === "internal" && settings.httpsPort !== 443 && forwardInstalled) {
      const forwardActive = options.checkForward443
        ? (await options.checkForward443(claim.hostname).catch(() => ({ ok: false, problems: [] }))).ok
        : claim.url === portlessUrl;
      if (forwardActive) {
        url = portlessUrl;
        // On macOS a legacy forward targeting settings.httpsPort causes direct connections to that port to hang.
        urls = legacyForwardToMain ? [portlessUrl] : [portlessUrl, directUrl];
      }
    }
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

interface AttachTeardown { instanceId: string; invocationId: string; route: boolean; reserved: boolean; errorCode?: string; ignoreUnreadable: boolean }

/**
 * End an attach: its route, then its reservation, then its claim. The claim is marked for cleanup first, so recovery
 * finishes whichever step fails even while the holder still runs.
 */
async function endAttach(stateDir: string, proxy: CaddyProxyController, teardown: AttachTeardown): Promise<void> {
  const { instanceId, invocationId } = teardown;
  const own = (claim: StoredLocalNameClaim) => claim.instanceId === instanceId && claim.invocationId === invocationId;
  await withRoutingLock(stateDir, async () => {
    // A release that cannot mark its claim ends nothing and stays retryable; a rollback ends what it can.
    const marked = await readLocalNameClaims(stateDir, teardown.ignoreUnreadable);
    if (!marked.unreadable && marked.claims.some(own)) {
      const write = writeLocalNameClaims(stateDir, marked.claims.map((claim) => own(claim) ? { ...claim, cleanupPending: true as const } : claim));
      await (teardown.ignoreUnreadable ? write.catch(() => undefined) : write);
    }
    if (teardown.route) await proxy.removeInstance(instanceId);
    if (teardown.reserved) {
      await new FilePortRegistry(path.join(stateDir, "registry.json")).release({ invocationId, ...(teardown.errorCode ? { errorCode: teardown.errorCode } : {}) });
    }
    const { claims, unreadable } = await readLocalNameClaims(stateDir, teardown.ignoreUnreadable);
    if (!unreadable && claims.some(own)) await writeLocalNameClaims(stateDir, claims.filter((claim) => !own(claim)));
  });
}

const activeReleaseHandlers = new Set<() => Promise<void>>();
let exitHandlersInstalled = false;
const processSignalHandlers = new Map<NodeJS.Signals, () => void>();

function uninstallProcessExitHandlers(): void {
  if (!exitHandlersInstalled) return;
  exitHandlersInstalled = false;
  process.removeListener("beforeExit", onProcessBeforeExit);
  for (const [signal, handler] of processSignalHandlers) process.removeListener(signal, handler);
  processSignalHandlers.clear();
}

function drainActiveReleaseHandlers(): Array<() => Promise<void>> {
  const releases = [...activeReleaseHandlers];
  activeReleaseHandlers.clear();
  uninstallProcessExitHandlers();
  return releases;
}

function onProcessBeforeExit(): void {
  const releases = drainActiveReleaseHandlers();
  if (releases.length) void Promise.allSettled(releases.map((fn) => fn()));
}

function installProcessExitHandlers(): void {
  if (exitHandlersInstalled) return;
  exitHandlersInstalled = true;
  process.on("beforeExit", onProcessBeforeExit);
  for (const signal of ATTACH_SIGNALS) {
    const handler = () => {
      // Because this handler is prepended, host `process.once` listeners are still registered here.
      const hasHostListeners = process.listeners(signal).some((fn) => fn !== handler);
      const releases = drainActiveReleaseHandlers();
      void Promise.allSettled(releases.map((fn) => fn())).finally(() => {
        if (!hasHostListeners && process.listenerCount(signal) === 0) {
          try { process.kill(process.pid, signal); } catch { /* exiting */ }
        }
      });
    };
    processSignalHandlers.set(signal, handler);
    process.prependListener(signal, handler);
  }
}

function registerProcessExitRelease(release: () => Promise<void>): () => void {
  activeReleaseHandlers.add(release);
  installProcessExitHandlers();
  return () => {
    activeReleaseHandlers.delete(release);
    if (activeReleaseHandlers.size === 0) uninstallProcessExitHandlers();
  };
}

/** The environment of an attach that shares a running proxy: its ports, for each one this shell does not name. */
async function sharedProxyEnv(stateDir: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const { running, settings } = await effectiveProxySettings(stateDir, env);
  if (!running) return env;
  return {
    ...env,
    [ADMIN_PORT_ENV]: env[ADMIN_PORT_ENV] || String(settings.adminPort),
    [HTTP_PORT_ENV]: env[HTTP_PORT_ENV] || String(settings.httpPort),
    [HTTPS_PORT_ENV]: env[HTTPS_PORT_ENV] || String(settings.httpsPort),
  };
}

/**
 * Claim `<name>.localhost` for a loopback port, install its route in DevFn's
 * supervised Caddy, wait for route health, and return the URL and `release()`.
 *
 * With `plainNames` (from `ensurePlainNames`) it never keeps the app from starting: without the setup, or when the
 * route fails, it returns `http://<name>.localhost:<port>` and the reason. Invalid options and a cancelled attach
 * still throw.
 */
export async function attach(options: AttachOptions & { plainNames: PlainNames }): Promise<AttachHandle | AttachFallback>;
export async function attach(options: AttachOptions): Promise<AttachHandle>;
export async function attach(options: AttachOptions & { plainNames?: PlainNames }): Promise<AttachHandle | AttachFallback> {
  const { plainNames, ...rest } = options;
  if (!plainNames) return await attachRoute(rest);
  const { name, hostname } = validateAttachName(rest.name);
  const { targetHost, targetPort } = validateAttachTarget(rest.host, rest.port);
  validateRouteOptions(rest); // Also when the fallback would not use them, so a mistake shows on every machine.
  if (rest.signal?.aborted) throw new AttachError("DEVFN_ROUTE_UNHEALTHY", `Attach for ${hostname} was cancelled before starting.`, { hostname });
  const url = `http://${hostname}:${targetPort}`;
  const fallback = (reason: string): AttachFallback => ({ name, hostname, url, urls: [url], targetHost, targetPort, fallback: true, reason, release: () => Promise.resolve() });
  if (!plainNames.ready) return fallback(plainNames.reason);
  const env = rest.env ?? process.env;
  try {
    const handle = await attachRoute({ ...rest, env: await sharedProxyEnv(path.resolve(rest.stateDir ?? defaultStateDir(env)), env) });
    if (handle.tls === "none" || handle.url === `https://${hostname}`) return handle;
    return { ...handle, reason: `Port 443 does not reach DevFn's proxy${handle.forward443.problems.length ? `: ${handle.forward443.problems[0]!.replace(/\.$/, "")}` : ""}. To set the forward up again, run: ${process.platform === "darwin" ? FORWARD_COMMAND : SETUP_COMMAND}` };
  } catch (error) {
    // An option this call got wrong; a refusal with details is about the machine's state instead.
    if (rest.signal?.aborted || (error instanceof AttachError && error.code === "DEVFN_ATTACH_INVALID" && !error.details)) throw error;
    return fallback(`${hostname} is not available: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!}`);
  }
}

async function attachRoute(options: AttachOptions): Promise<AttachHandle> {
  // Refuse invalid names, non-loopback targets and bad options before touching any state.
  const { name, hostname } = validateAttachName(options.name);
  const { targetHost, targetPort } = validateAttachTarget(options.host, options.port);
  const { tlsMode, healthPath, healthTimeoutMs, healthIntervalMs } = validateRouteOptions(options);

  const env = options.env ?? process.env;
  const stateDir = path.resolve(options.stateDir ?? defaultStateDir(env));
  const proxy = options.proxy ?? new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env });
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));

  const checkNotAborted = (phase: string) => {
    if (options.signal?.aborted) {
      throw new AttachError("DEVFN_ROUTE_UNHEALTHY", `Attach for ${hostname} was cancelled ${phase}.`, { hostname });
    }
  };
  checkNotAborted("before starting");

  const pid = options.holder?.pid ?? process.pid;
  if (!isProcessId(pid)) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Attach holder PID ${String(pid)} is invalid.`);
  }
  const birthSignature = options.holder?.birthSignature ?? await startedProcessBirthSignature(pid);
  if (!birthSignature) {
    throw new AttachError("DEVFN_ATTACH_INVALID", `Could not read process start identity for PID ${pid}.`, { pid });
  }
  const recordedAt = options.holder?.recordedAt ?? new Date().toISOString();
  if (typeof birthSignature !== "string" || typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt))) {
    throw new AttachError("DEVFN_ATTACH_INVALID", "The attach holder needs a birth signature and a valid recordedAt time.");
  }
  const shortId = randomUUID().slice(0, 8);
  const instanceId = `attach-${name}-pid-${pid}-${shortId}`;
  const invocationId = randomUUID();
  const routeTls: ProxyRoute["tls"] = tlsMode === "none" ? "off" : "internal";

  const checkHolderRuns = async () => {
    if (options.holder && !await attachHolderMayRun(pid, birthSignature, recordedAt)) {
      throw new AttachError("DEVFN_ATTACH_INVALID", `Attach holder PID ${pid} is not running with the given birth signature.`);
    }
  };

  let settings!: ProxySettings;
  let directUrl!: string;
  let claimPersisted = false;
  let upsertAttempted = false;
  let registryReserved = false;

  const rollback = async (): Promise<string | undefined> => {
    if (!upsertAttempted && !claimPersisted && !registryReserved) return undefined;
    try {
      await endAttach(stateDir, proxy, { instanceId, invocationId, route: upsertAttempted, reserved: registryReserved, errorCode: "DEVFN_ATTACH_FAILED", ignoreUnreadable: true });
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  try {
    await withRoutingLock(stateDir, async () => {
      checkNotAborted("while acquiring routing lock");
      await checkHolderRuns();

      // Another DevFn version's state is not read further, let alone changed.
      await proxy.assertProxyShareable();

      // 1. Reclaim any dead or cleanup-pending attach claims/routes first.
      const { claims } = await reclaimDeadAttachesLocked(stateDir, proxy, registry, false);

      // 2. Check existing claims in local-names.json (both attach and devfn up --name).
      const registryState = await registry.read();
      const keptClaims: StoredLocalNameClaim[] = [];
      let claimsPruned = false;
      for (const existing of claims) {
        if (isAttachLocalNameClaim(existing)) {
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
        if (isAttachLocalNameClaim(conflictingClaim)) {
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
        // A route without any registry record belongs to a caller of the proxy itself: nothing says it has ended.
        const recorded = registryState.invocations.some((item) => item.instanceId === held.instanceId);
        if (!recorded || await registry.instanceMayRun(held.instanceId)) {
          const where = held.holder
            ? `the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}`
            : `DevFn instance ${held.instanceId}${recorded ? "" : ", which has no lifecycle record; run devfn ports gc if it has ended"}`;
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

      // 3b. Refuse targeting a TCP port leased (planned while starting, or active) by a running DevFn lifecycle so `devfn restart` is never blocked by an attach route.
      for (const allocation of registryState.allocations) {
        if ((allocation.state !== "active" && allocation.state !== "planned") || allocation.protocol !== "tcp" || allocation.port !== targetPort || allocation.instanceId === instanceId) continue;
        if (await registry.instanceMayRun(allocation.instanceId)) {
          throw new AttachError(
            "DEVFN_ATTACH_INVALID",
            `Port ${targetPort} is leased by running DevFn lifecycle ${allocation.instanceId} (service ${allocation.service}); use devfn restart --name <name> in its checkout instead of devfn attach.`,
            { targetPort, holderInstanceId: allocation.instanceId, service: allocation.service },
          );
        }
      }

      checkNotAborted("before reserving");
      await checkHolderRuns(); // The reclaim above can take a while.

      // 4. Resolve proxy settings and reserve a ready registry invocation recording holder identity atomically.
      const effective = await effectiveProxySettings(stateDir, env);
      // effectiveProxySettings swallows invalid DEVFN_PROXY_* env vars while a Caddy owner is running; validate explicitly so bad overrides fail loudly.
      if (effective.running && effective.requested === undefined) {
        const validated = requestedProxySettings(env);
        if (!sameProxySettings(effective.settings, validated)) {
          throw proxySettingsConflict(effective.settings, validated, effective.owner?.pid);
        }
      }
      if (effective.running && effective.requested && !sameProxySettings(effective.settings, effective.requested)) {
        throw proxySettingsConflict(effective.settings, effective.requested, effective.owner?.pid);
      }
      settings = effective.settings;
      directUrl = formatDirectUrl(hostname, tlsMode, settings);

      const listenerPorts = proxyListenerPortsFor([{ tls: routeTls }], settings);
      await registry.reserve({
        projectId: ATTACH_PROJECT,
        instanceId,
        invocationId,
        profile: "attach",
        requests: [],
        proxyListenerPorts: listenerPorts,
        owners: [{ node: "attach", process: { pid, birthSignature, recordedAt } }],
        initialState: "ready",
      });
      registryReserved = true;

      checkNotAborted("before writing claim");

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

      checkNotAborted("before activating route");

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
    }, { signal: options.signal });

    checkNotAborted("after activating route");

    // 7. Wait for route health through the proxy listener (outside routing.lock).
    const installedTarget = installedForwardTarget({ env });
    const legacyForwardToMain = tlsMode === "internal" && installedTarget === settings.httpsPort && settings.httpsPort !== 443;
    if (options.waitForHealth !== false) {
      const health = await waitForRouteHealth(
        {
          hostname,
          tls: routeTls,
          path: healthPath,
          ...(options.healthExpectedStatus !== undefined ? { expectedStatus: options.healthExpectedStatus } : {}),
          rejectUnauthorized: false,
          timeoutMs: healthTimeoutMs,
          httpPort: settings.httpPort,
          httpsPort: legacyForwardToMain ? 443 : settings.httpsPort,
        },
        {
          intervalMs: healthIntervalMs,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(legacyForwardToMain ? { fallbackHttpsPort: settings.httpsPort } : {}),
        },
      );
      if (!health.ok) {
        throw new AttachError("DEVFN_ROUTE_UNHEALTHY", `Attached route ${hostname} failed health check: ${health.message}`, { hostname, probe: health });
      }
    }

    checkNotAborted("during health check");

    // 8. Determine whether forward-443 is installed and passing (without ever requesting privileges).
    const forwardInstalled = installedTarget !== undefined && (installedTarget === settings.httpsPort || installedTarget === FORWARD_TARGET_PORT);
    let forward443: Forward443Status = { installed: forwardInstalled, active: false, problems: [] };
    let url = directUrl;
    let urls = [directUrl];

    if (tlsMode === "internal" && settings.httpsPort !== 443 && forwardInstalled) {
      // Nothing may listen on the port yet when the caller does not wait for health, so only the proxy's own handshake can answer.
      const check = await (options.checkForward443 ?? ((host) => checkForward(host, (address, name) =>
        probeForward(address, name, { handshakeOnly: options.waitForHealth === false, ...(options.signal ? { signal: options.signal } : {}) }))))(hostname);
      forward443 = { installed: true, active: check.ok, problems: check.problems };
      if (check.ok) {
        url = `https://${hostname}`;
        // On macOS a legacy forward targeting settings.httpsPort makes direct connections to that port hang.
        urls = legacyForwardToMain ? [url] : [url, directUrl];
        // Update stored URL so status/url commands report the active port-less URL without re-probing.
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

    checkNotAborted("before returning");

    let unregisterExitHandlers: () => void = () => undefined;
    let released = false;
    let inFlightRelease: Promise<void> | undefined;
    const release = (): Promise<void> => {
      if (released) return Promise.resolve();
      if (inFlightRelease) return inFlightRelease;
      const run = (async () => {
        try {
          await endAttach(stateDir, proxy, { instanceId, invocationId, route: true, reserved: true, ignoreUnreadable: false });
          released = true;
          unregisterExitHandlers();
        } finally {
          inFlightRelease = undefined;
        }
      })();
      inFlightRelease = run;
      return run;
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
    const rollbackError = await rollback();
    if (rollbackError !== undefined) {
      if (error instanceof AttachError) {
        throw new AttachError(
          error.code,
          `${error.message} (rollback failed: ${rollbackError}; cleanup marked pending)`,
          { ...(error.details ?? {}), rollbackError, cleanupPending: true },
        );
      }
      throw new AttachError(
        "DEVFN_ATTACH_STATE_INVALID",
        `${error instanceof Error ? error.message : String(error)} (rollback failed: ${rollbackError}; cleanup marked pending)`,
        { hostname, rollbackError, cleanupPending: true },
      );
    }
    if (options.signal?.aborted && !(error instanceof AttachError)) {
      throw new AttachError("DEVFN_ROUTE_UNHEALTHY", `Attach for ${hostname} was cancelled.`, { hostname });
    }
    throw error;
  }
}
