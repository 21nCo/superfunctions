import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { copyFile, open, readFile, rename, stat, truncate, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseProxyOwner, proxyOwnerStatus, type ProxyOwner } from "@devfn/ports";
import { processBirthSignature, processIdentityStatus } from "@devfn/processes";

/** Caddy's stdout and stderr, and the supervisor's own lines, appended in the state directory. */
export const CADDY_LOG_FILE = "caddy.log";
/** The supervisor's record: its process, state and the most recent Caddy exits it saw. */
export const PROXY_SUPERVISOR_FILE = "proxy-supervisor.json";
/** Opt-out for supervision; tests that drive Caddy fixtures set it to "off". */
export const PROXY_SUPERVISOR_ENV = "DEVFN_PROXY_SUPERVISOR";

/** The log is rotated to caddy.log.1 once it passes this size, so it never holds more than about twice this. */
export const CADDY_LOG_MAX_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 20;
/** At most this many restarts within RESTART_WINDOW_MS; one more exit stops supervision so a crash loop stays visible. */
export const RESTART_LIMIT = 5;
const RESTART_WINDOW_MS = 10 * 60_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

export interface ProxyExitEvent {
  /** When the supervisor saw Caddy gone. */
  at: string;
  /** The Caddy process that exited, when one was recorded. */
  pid?: number;
  /** Exit code and signal; both null when the exiting Caddy was not the supervisor's own child, which only its parent can read. */
  code: number | null;
  signal: string | null;
  /** How the exit was observed, or why its status is unknown. */
  detail: string;
  /** The last lines Caddy logged before it exited. */
  lastLog?: string[];
  /** The Caddy started in its place, when the restart succeeded. */
  restartedPid?: number;
  /** Why the restart failed, when it did. */
  error?: string;
}

export interface ProxySupervisorRecord {
  pid: number;
  birthSignature?: string;
  startedAt: string;
  /** watching: Caddy runs; restarting: waiting out a backoff; gave-up: restart limit reached or restart impossible; stopped: no routes left to serve. */
  state: "watching" | "restarting" | "gave-up" | "stopped";
  reason?: string;
  updatedAt: string;
  /** Newest last, at most 20. */
  events: ProxyExitEvent[];
}

export interface ProxySupervisionStatus {
  /** The recorded DevFn Caddy: running, down (exited or its PID reused), unverified, or none recorded. */
  caddy: "running" | "down" | "unverified" | "none";
  pid?: number;
  /** The supervisor process, or its last recorded state when it no longer runs. */
  supervisor: "watching" | "restarting" | "gave-up" | "stopped" | "not-running";
  supervisorPid?: number;
  reason?: string;
  /** Restarts the supervisor made in the last hour. */
  recentRestarts: number;
  /** The most recent Caddy exits, newest last (at most 5). */
  exits: ProxyExitEvent[];
  logPath: string;
}

export function caddyLogPath(stateDir: string): string { return path.join(stateDir, CADDY_LOG_FILE); }
function recordPath(stateDir: string): string { return path.join(stateDir, PROXY_SUPERVISOR_FILE); }

export function supervisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["off", "0", "false"].includes((env[PROXY_SUPERVISOR_ENV] ?? "").trim().toLowerCase());
}

/** Rotate the log to caddy.log.1 when it is over the cap: renamed when nothing holds it, else copied and truncated in place. */
async function rotateLog(stateDir: string, inUse: boolean): Promise<void> {
  const file = caddyLogPath(stateDir);
  const size = await stat(file).then((item) => item.size, () => 0);
  if (size <= CADDY_LOG_MAX_BYTES) return;
  if (!inUse) { await rename(file, `${file}.1`); return; }
  // Caddy holds the log in append mode, so after truncation its writes continue at the new end.
  await copyFile(file, `${file}.1`);
  await truncate(file, 0);
}

/**
 * A descriptor for Caddy's stdout and stderr, appending to the state
 * directory's log, rotated first when over the cap. The caller closes it
 * once the child holds its own copy.
 */
export async function openCaddyLog(stateDir: string): Promise<number> {
  await rotateLog(stateDir, false).catch(() => undefined);
  return openSync(caddyLogPath(stateDir), fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT, 0o600);
}

/** Append one supervisor line to the Caddy log, so the log alone tells the whole story. */
async function logLine(stateDir: string, message: string, fields: Record<string, unknown> = {}): Promise<void> {
  const line = `${JSON.stringify({ level: "info", ts: Date.now() / 1000, logger: "devfn.supervisor", msg: message, ...fields })}\n`;
  await writeFile(caddyLogPath(stateDir), line, { flag: "a", mode: 0o600 }).catch(() => undefined);
}

/** The last few non-empty lines of the log written by Caddy itself, each cut to 500 characters. */
async function lastCaddyLines(stateDir: string, count = 5): Promise<string[]> {
  try {
    const handle = await open(caddyLogPath(stateDir), "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 64 * 1024);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return buffer.toString("utf8").split("\n").filter((line) => line.trim() && !line.includes("\"logger\":\"devfn.supervisor\""))
        .slice(-count).map((line) => line.length > 500 ? `${line.slice(0, 500)}…` : line);
    } finally { await handle.close(); }
  } catch { return []; }
}

export async function readSupervisorRecord(stateDir: string): Promise<ProxySupervisorRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(recordPath(stateDir), "utf8")) as ProxySupervisorRecord;
    if (!value || typeof value !== "object" || !Number.isSafeInteger(value.pid) || !Array.isArray(value.events)) return undefined;
    return value;
  } catch { return undefined; }
}

async function writeSupervisorRecord(stateDir: string, record: ProxySupervisorRecord): Promise<void> {
  const file = recordPath(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ ...record, events: record.events.slice(-MAX_EVENTS) }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temp, file);
}

async function supervisorAlive(record: ProxySupervisorRecord | undefined): Promise<boolean> {
  if (!record) return false;
  const status = await processIdentityStatus(record.pid, record.birthSignature, record.startedAt);
  return status === "running" || status === "unverified";
}

async function readOwner(stateDir: string): Promise<ProxyOwner | undefined> {
  try { return parseProxyOwner(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")); } catch { return undefined; }
}

/** Whether committed or pending route state names any route, so a running Caddy is needed. */
async function hasRoutes(stateDir: string): Promise<boolean> {
  for (const name of ["proxy-routes.json", "proxy-routes.pending.json"]) {
    try {
      const state = JSON.parse(await readFile(path.join(stateDir, name), "utf8")) as { routes?: unknown };
      if (Array.isArray(state.routes) && state.routes.length) return true;
    } catch { /* absent or unreadable */ }
  }
  return false;
}

/** The supervisor entry point: compiled next to this module. */
export function defaultSupervisorCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [fileURLToPath(new URL("./supervisor-main.js", import.meta.url))] };
}

/**
 * Start the state directory's Caddy supervisor unless one already runs.
 * Callers hold the proxy lock, so two starts cannot race; the record is
 * written here, before the lock is released, and the supervisor only
 * updates its own record afterwards.
 */
export async function ensureProxySupervisor(stateDir: string, command = defaultSupervisorCommand()): Promise<number | undefined> {
  const previous = await readSupervisorRecord(stateDir);
  if (await supervisorAlive(previous)) return previous!.pid;
  const log = await openCaddyLog(stateDir);
  let child: ChildProcess;
  try {
    child = spawn(command.command, [...command.args, stateDir], { cwd: stateDir, detached: process.platform !== "win32", stdio: ["ignore", log, log], windowsHide: true, env: process.env });
  } finally { closeSync(log); }
  child.once("error", () => undefined);
  if (!child.pid) return undefined;
  child.unref();
  const startedAt = new Date().toISOString();
  let birthSignature: string | undefined;
  for (let attempt = 0; attempt < 10 && !birthSignature; attempt += 1) {
    birthSignature = await processBirthSignature(child.pid);
    if (!birthSignature) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await writeSupervisorRecord(stateDir, { pid: child.pid, ...(birthSignature ? { birthSignature } : {}), startedAt, state: "watching", updatedAt: startedAt, events: previous?.events ?? [] });
  return child.pid;
}

export async function proxySupervisionStatus(stateDir: string): Promise<ProxySupervisionStatus> {
  const [owner, record] = await Promise.all([readOwner(stateDir), readSupervisorRecord(stateDir)]);
  const ownerStatus = owner ? await proxyOwnerStatus(owner) : undefined;
  const caddy = ownerStatus === undefined ? "none" : ownerStatus === "active" ? "running" : ownerStatus === "unverified" ? "unverified" : "down";
  const alive = await supervisorAlive(record);
  const hourAgo = Date.now() - 60 * 60_000;
  return {
    caddy, ...(owner ? { pid: owner.pid } : {}),
    // A supervisor that died without recording why reads as not running, never as still watching.
    supervisor: record && (alive || record.state === "gave-up" || record.state === "stopped") ? record.state : "not-running",
    ...(record && alive ? { supervisorPid: record.pid } : {}),
    ...(record?.reason ? { reason: record.reason } : {}),
    recentRestarts: record?.events.filter((event) => event.restartedPid !== undefined && Date.parse(event.at) >= hourAgo).length ?? 0,
    exits: record?.events.slice(-5) ?? [],
    logPath: caddyLogPath(stateDir),
  };
}

export interface SupervisorController {
  /** Restart Caddy from the committed routes when no live DevFn Caddy is recorded; returns the new Caddy's PID, or undefined when none was needed. */
  restartIfStopped(): Promise<number | undefined>;
}

export interface SupervisorOptions {
  /** A controller whose Caddy starts are reported through onStarted, so the supervisor is their parent and reads their exit status. */
  createController: (onStarted: (child: ChildProcess) => void) => SupervisorController;
  pollMs?: number;
  backoffBaseMs?: number;
  signal?: AbortSignal;
}

/**
 * Watch the state directory's DevFn Caddy and restart it from the committed
 * routes when it exits. Each exit is recorded with its code or signal (known
 * for Caddy processes this supervisor started), the time and Caddy's last
 * log lines. Restarts back off exponentially; more than RESTART_LIMIT within
 * ten minutes stops supervision with state gave-up, so a crash loop shows in
 * devfn status instead of being hidden. The supervisor exits when another
 * supervisor replaced its record, the state directory is gone, or no routes
 * remain.
 */
export async function runProxySupervisor(stateDir: string, options: SupervisorOptions): Promise<void> {
  const pollMs = options.pollMs ?? 1_000;
  const backoffBase = options.backoffBaseMs ?? BACKOFF_BASE_MS;
  const exits = new Map<number, { code: number | null; signal: string | null }>();
  let wake: (() => void) | undefined;
  const controller = options.createController((child) => {
    if (!child.pid) return;
    const pid = child.pid;
    if (child.exitCode !== null || child.signalCode !== null) { exits.set(pid, { code: child.exitCode, signal: child.signalCode }); return; }
    child.once("exit", (code, signal) => { exits.set(pid, { code, signal }); wake?.(); });
  });
  const sleep = async (ms: number) => await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); wake = undefined; options.signal?.removeEventListener("abort", done); resolve(); }
    wake = done;
    options.signal?.addEventListener("abort", done, { once: true });
  });
  const own = async (): Promise<ProxySupervisorRecord | undefined> => {
    const record = await readSupervisorRecord(stateDir);
    return record?.pid === process.pid ? record : undefined;
  };
  const update = async (change: Partial<ProxySupervisorRecord>, event?: ProxyExitEvent): Promise<boolean> => {
    const record = await own();
    if (!record) return false;
    await writeSupervisorRecord(stateDir, { ...record, ...change, updatedAt: new Date().toISOString(), events: event ? [...record.events, event] : record.events });
    return true;
  };
  // A record written by an older start keeps its history; the spawner wrote it for this PID.
  if (!await own()) {
    const previous = await readSupervisorRecord(stateDir);
    if (await supervisorAlive(previous)) return;
    const now = new Date().toISOString();
    await writeSupervisorRecord(stateDir, { pid: process.pid, ...(await processBirthSignature(process.pid).then((signature) => signature ? { birthSignature: signature } : {}, () => ({}))), startedAt: now, state: "watching", updatedAt: now, events: previous?.events ?? [] });
  }
  await logLine(stateDir, "supervising Caddy", { pid: process.pid });
  const restarts: number[] = [];
  let lastPid = (await readOwner(stateDir))?.pid;
  while (!options.signal?.aborted) {
    if (!await stat(stateDir).then(() => true, () => false) || !await own()) return;
    await rotateLog(stateDir, true).catch(() => undefined);
    if (!await hasRoutes(stateDir)) {
      await update({ state: "stopped", reason: "No routes are left to serve." });
      await logLine(stateDir, "no routes left; supervision stopped");
      return;
    }
    const owner = await readOwner(stateDir);
    const status = owner ? await proxyOwnerStatus(owner) : undefined;
    if (owner && (status === "active" || status === "unverified")) {
      lastPid = owner.pid;
      await sleep(pollMs);
      continue;
    }
    // Caddy is gone. Its exit status is known only when this supervisor started it.
    const goneDetected = new Date().toISOString();
    const goneAt = Date.now();
    const pid = owner?.pid ?? lastPid;
    if (pid !== undefined && !exits.has(pid) && owner && status === "dead") await sleep(Math.min(pollMs, 200));
    const exit = pid !== undefined ? exits.get(pid) : undefined;
    const event: ProxyExitEvent = {
      at: goneDetected, ...(pid !== undefined ? { pid } : {}), code: exit?.code ?? null, signal: exit?.signal ?? null,
      detail: exit ? (exit.signal ? `Caddy was stopped by ${exit.signal}.` : `Caddy exited with code ${exit.code}.`)
        : !owner ? "No live DevFn Caddy is recorded."
          : status === "identity-mismatch" ? "Caddy exited; its PID now belongs to another process. Its exit status was not observable: it was not started by this supervisor."
            : "Caddy exited. Its exit status was not observable: it was not started by this supervisor.",
      lastLog: await lastCaddyLines(stateDir),
    };
    if (pid !== undefined) exits.delete(pid);
    while (restarts.length && restarts[0]! < goneAt - RESTART_WINDOW_MS) restarts.shift();
    if (restarts.length >= RESTART_LIMIT) {
      const reason = `Caddy exited ${restarts.length + 1} times within ${RESTART_WINDOW_MS / 60_000} minutes; supervision stopped so the crash loop stays visible. Read ${caddyLogPath(stateDir)}, then run devfn up.`;
      await update({ state: "gave-up", reason }, event);
      await logLine(stateDir, "restart limit reached; supervision stopped", { exit: event });
      return;
    }
    const delay = Math.min(BACKOFF_MAX_MS, backoffBase * 2 ** restarts.length);
    if (!await update({ state: "restarting", reason: `Restarting Caddy in ${Math.round(delay / 100) / 10}s.` })) return;
    await logLine(stateDir, "Caddy is down; restarting", { exit: event, delayMs: delay });
    await sleep(delay);
    if (options.signal?.aborted || !await own()) return;
    restarts.push(Date.now());
    try {
      const restartedPid = await controller.restartIfStopped();
      if (restartedPid !== undefined) lastPid = restartedPid;
      // undefined: another DevFn command started Caddy, or the routes went away, meanwhile.
      await update({ state: "watching", reason: undefined }, { ...event, ...(restartedPid !== undefined ? { restartedPid } : { detail: `${event.detail} Caddy was started again by another DevFn command or is no longer needed.` }) });
      await logLine(stateDir, "Caddy restarted", { pid: restartedPid });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await update({ state: "restarting", reason: `Restarting Caddy failed: ${message}` }, { ...event, error: message });
      await logLine(stateDir, "restarting Caddy failed", { error: message });
    }
  }
}
