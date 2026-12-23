import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, constants as fsConstants, copyFileSync, fstatSync, openSync, readFileSync, readSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseProxyOwner, PortRegistryError, proxyOwnerStatus, type ProxyOwner, type ProxySettings } from "@devfn/ports";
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
  /** The last time a running supervisor wrote to this record; a supervisor found dead without a stop recorded was last alive then. */
  heartbeatAt?: string;
  /** Who started this supervisor and where it sits, so a later unexplained loss can be traced to its launcher. */
  launcher?: SupervisorLauncher;
  /** Newest last, at most 20. */
  events: ProxyExitEvent[];
}

/** Process ancestry recorded when a supervisor is started; every field is best effort. */
export interface SupervisorLauncher {
  /** The DevFn command process that started the supervisor, its parent and their process groups, sessions and terminals. */
  pid: number;
  ppid?: number;
  pgid?: number;
  sid?: number;
  tty?: string;
  /** The executable name only. */
  command: string;
  cwd?: string;
  /** The parent's executable name only. */
  parentCommand?: string;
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
  // Keep supervisor exit and signal callbacks outside the copy/truncate window.
  // Caddy's append descriptor continues writing to the active file after truncation.
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
}

/**
 * A descriptor for Caddy's stdout and stderr, appending to the state
 * directory's log. Only a start with no DevFn Caddy running passes
 * `rotate`, so a rename never leaves a live Caddy writing to caddy.log.1.
 * The caller closes it once the child holds its own copy.
 */
export async function openCaddyLog(stateDir: string, rotate = true): Promise<number> {
  if (rotate) await rotateLog(stateDir, false).catch(() => undefined);
  return openSync(caddyLogPath(stateDir), fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT, 0o600);
}

/** One supervisor line, synchronously: for a process 'exit' handler, where nothing asynchronous runs. */
export function logSupervisorLineSync(stateDir: string, message: string, fields: Record<string, unknown> = {}): void {
  try { appendFileSync(caddyLogPath(stateDir), `${JSON.stringify({ level: "info", ts: Date.now() / 1000, logger: "devfn.supervisor", msg: message, ...fields })}\n`, { mode: 0o600 }); } catch { /* the log is best effort */ }
}

/** Append one supervisor line to the Caddy log, so the log alone tells the whole story. */
async function logLine(stateDir: string, message: string, fields: Record<string, unknown> = {}): Promise<void> {
  const line = `${JSON.stringify({ level: "info", ts: Date.now() / 1000, logger: "devfn.supervisor", msg: message, ...fields })}\n`;
  await writeFile(caddyLogPath(stateDir), line, { flag: "a", mode: 0o600 }).catch(() => undefined);
}

/** Caddy's own non-empty lines in the last 64 KiB of one log file; synchronous, so a stop published from a signal handler can quote them. */
function caddyLinesOf(file: string): string[] {
  try {
    const descriptor = openSync(file, "r");
    try {
      const { size } = fstatSync(descriptor);
      const length = Math.min(size, 64 * 1024);
      const buffer = Buffer.alloc(length);
      readSync(descriptor, buffer, 0, length, size - length);
      return buffer.toString("utf8").split("\n").filter((line) => line.trim() && !line.includes("\"logger\":\"devfn.supervisor\""));
    } finally { closeSync(descriptor); }
  } catch { return []; }
}

/** The last few lines Caddy itself logged, each cut to 500 characters; a rotation just before the exit is read through caddy.log.1. */
function lastCaddyLines(stateDir: string, count = 5): string[] {
  let lines = caddyLinesOf(caddyLogPath(stateDir));
  if (lines.length < count) lines = [...caddyLinesOf(`${caddyLogPath(stateDir)}.1`), ...lines];
  return lines.slice(-count).map((line) => line.length > 500 ? `${line.slice(0, 500)}…` : line);
}

function parseSupervisorRecord(text: string): ProxySupervisorRecord | undefined {
  const value = JSON.parse(text) as ProxySupervisorRecord;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.pid) || !Array.isArray(value.events)) return undefined;
  return value;
}

export async function readSupervisorRecord(stateDir: string): Promise<ProxySupervisorRecord | undefined> {
  try { return parseSupervisorRecord(await readFile(recordPath(stateDir), "utf8")); } catch { return undefined; }
}

function readOwnSupervisorRecord(stateDir: string): ProxySupervisorRecord | undefined {
  try {
    const record = parseSupervisorRecord(readFileSync(recordPath(stateDir), "utf8"));
    return record?.pid === process.pid ? record : undefined;
  } catch { return undefined; }
}

function supervisionEnded(record: ProxySupervisorRecord): boolean {
  return record.state === "stopped" || record.state === "gave-up";
}

function routingLockTimedOut(error: unknown): error is PortRegistryError {
  return error instanceof PortRegistryError && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT";
}

// A heartbeat, state transition or fatal handler in this process must finish its
// read-modify-write before another can run. The rename also keeps external reads atomic.
function writeSupervisorRecord(stateDir: string, record: ProxySupervisorRecord): void {
  const file = recordPath(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...record, events: record.events.slice(-MAX_EVENTS) }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
}

/** Save a crash in the supervisor's own record so status can report the cause. */
export function recordSupervisorCrashSync(stateDir: string, error: string): void {
  try {
    const record = readOwnSupervisorRecord(stateDir);
    // Once stopped, a successor may publish its record at any time. The crash log still names this PID.
    if (!record || supervisionEnded(record)) return;
    writeSupervisorRecord(stateDir, {
      ...record,
      state: "stopped",
      reason: `Supervisor crashed: ${error}. See caddy.log. Run devfn restart.`,
      updatedAt: new Date().toISOString(),
    });
  } catch { /* the crash record is best effort */ }
}

/** A recorded supervisor that still runs; one recorded without a birth signature never counts, so a reused PID cannot pose as it. */
async function supervisorAlive(record: ProxySupervisorRecord | undefined): Promise<boolean> {
  if (!record?.birthSignature) return false;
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

const PS_TIMEOUT_MS = 1_000;
async function ps(fields: string, pid: number, signal?: AbortSignal): Promise<string | undefined> {
  return await new Promise((resolve) => {
    // Aborting kills with SIGKILL by hand: execFile's own abort sends SIGTERM and calls back before the process is gone.
    const child = execFile("ps", ["-o", fields, "-p", String(pid)], { timeout: PS_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true }, (error, stdout) => {
      signal?.removeEventListener("abort", kill);
      resolve(error ? undefined : stdout.trim().split("\n").at(-1)?.trim() || undefined);
    });
    function kill() { child.kill("SIGKILL"); }
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
  });
}
const positive = (value: string | undefined): number | undefined => { const parsed = Number(value); return value !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined; };

/** The executable's name only: any argument, even argv[1], can be a credential passed by an inline wrapper. */
function safeCommand(argv: readonly string[]): string {
  return path.basename(argv[0] ?? "").slice(0, 100);
}

/**
 * The launching DevFn process and its parent: pid, parent, process group, session, terminal and a credential-safe command (executable name only).
 * Gathered before the supervisor starts (while the caller holds the activation locks), in parallel and within one short overall budget, after which only the pid, command and directory are recorded; every field is best effort and this never throws.
 */
export async function describeSupervisorLauncher(budgetMs = 300): Promise<SupervisorLauncher> {
  const minimal = (): SupervisorLauncher => {
    let cwd: string | undefined;
    try { cwd = process.cwd(); } catch { /* the working directory was removed */ }
    return { pid: process.pid, command: safeCommand(process.argv), ...(cwd ? { cwd } : {}) };
  };
  let timer: NodeJS.Timeout | undefined;
  // When the budget runs out the outstanding ps probes are aborted and reaped, so none outlives the call.
  const abort = new AbortController();
  const facts = describeLauncherFacts(abort.signal);
  const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => { abort.abort(); resolve(undefined); }, budgetMs); });
  try {
    const result = await Promise.race([facts, expired]);
    if (result) return result;
    // The probes were aborted; wait for them to be reaped (a killed ps closes at once) before the caller goes on.
    await facts.catch(() => undefined);
    return minimal();
  }
  catch { return minimal(); }
  finally { if (timer) clearTimeout(timer); abort.abort(); }
}

async function describeLauncherFacts(signal: AbortSignal): Promise<SupervisorLauncher> {
  // One parent pid for both the command lookup and the record, so a reparenting cannot pair them wrongly.
  const parentPid = process.ppid;
  const [base, sid, sess, parentCommand] = await Promise.all([
    ps("pgid=,tty=", process.pid, signal), ps("sid=", process.pid, signal), ps("sess=", process.pid, signal), parentPid > 1 ? ps("comm=", parentPid, signal) : Promise.resolve(undefined),
  ]).catch(() => [undefined, undefined, undefined, undefined] as const);
  const fields = base?.split(/\s+/) ?? [];
  // macOS ps has no sid keyword (sess reads 0); Linux ps does.
  const session = positive(sid) ?? positive(sess);
  let cwd: string | undefined;
  try { cwd = process.cwd(); } catch { /* the working directory was removed */ }
  return {
    pid: process.pid, ...(parentPid > 0 ? { ppid: parentPid } : {}), ...(positive(fields[0]) ? { pgid: positive(fields[0])! } : {}),
    ...(session ? { sid: session } : {}), ...(fields[1] ? { tty: fields[1] } : {}), command: safeCommand(process.argv), ...(cwd ? { cwd } : {}),
    ...(parentCommand ? { parentCommand: path.basename(parentCommand) } : {}),
  };
}

/** The caller holds the routing and proxy locks until the new supervisor's record is published. */
export async function ensureProxySupervisor(stateDir: string, command = defaultSupervisorCommand(), env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> {
  const directory = path.resolve(stateDir);
  let previous = await readSupervisorRecord(directory);
  if (previous && !supervisionEnded(previous)) {
    const alive = await supervisorAlive(previous);
    // A signal can end this supervisor during the identity check; one that recorded its stop is replaced, not reused.
    const current = await readSupervisorRecord(directory);
    // A record that cannot be read shows no stop, and a successor started without one could race the supervisor's own writes.
    if (alive && (!current || (current.pid === previous.pid && !supervisionEnded(current)))) return previous.pid;
    // The successor carries on from the latest record, with the exits its predecessor saved while stopping.
    previous = current ?? previous;
  }
  const launcher = await describeSupervisorLauncher();
  // A Caddy runs and holds the log, so it is not renamed here.
  const log = await openCaddyLog(directory, false);
  let child: ChildProcess;
  try {
    child = spawn(command.command, [...command.args, directory], { cwd: directory, detached: process.platform !== "win32", stdio: ["ignore", log, log], windowsHide: true, env });
  } finally { closeSync(log); }
  child.once("error", () => undefined);
  if (!child.pid) return undefined;
  child.unref();
  const startedAt = new Date().toISOString();
  let birthSignature: string | undefined;
  for (let attempt = 0; attempt < 10 && !birthSignature && child.exitCode === null && child.signalCode === null; attempt += 1) {
    birthSignature = await processBirthSignature(child.pid);
    if (!birthSignature) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!birthSignature) {
    try { child.kill("SIGTERM"); } catch { /* already exited */ }
    return undefined;
  }
  writeSupervisorRecord(directory, { pid: child.pid, birthSignature, startedAt, state: "watching", updatedAt: startedAt, launcher, events: previous?.events ?? [] });
  return child.pid;
}

/** The later of the record's heartbeat and update times, ignoring any that is not a valid timestamp. */
function lastSeen(record: ProxySupervisorRecord): string {
  const valid = [record.heartbeatAt, record.updatedAt].filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
  return valid.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? "unknown";
}

export async function proxySupervisionStatus(stateDir: string): Promise<ProxySupervisionStatus> {
  const [owner, record] = await Promise.all([readOwner(stateDir), readSupervisorRecord(stateDir)]);
  const ownerStatus = owner ? await proxyOwnerStatus(owner) : undefined;
  const caddy = ownerStatus === undefined ? "none" : ownerStatus === "active" ? "running" : ownerStatus === "unverified" ? "unverified" : "down";
  const alive = await supervisorAlive(record);
  const hourAgo = Date.now() - 60 * 60_000;
  // A supervisor that left no stop in its record was killed by a signal it cannot catch (SIGKILL), or its machine or session went down.
  const vanished = record && !alive && (record.state === "watching" || record.state === "restarting")
    ? `Supervisor pid ${record.pid} is gone and recorded no stop (last seen ${lastSeen(record)}). It was most likely killed by SIGKILL, which no process can catch, or the machine went down; a crash entry with pid ${record.pid} in caddy.log would name the cause. Run devfn restart.` : undefined;
  return {
    caddy, ...(owner ? { pid: owner.pid } : {}),
    // A supervisor that died without recording why reads as not running, never as still watching.
    supervisor: record && (alive || record.state === "gave-up" || record.state === "stopped") ? record.state : "not-running",
    ...(record && alive ? { supervisorPid: record.pid } : {}),
    ...(vanished ? { reason: vanished } : record?.reason ? { reason: record.reason } : {}),
    recentRestarts: record?.events.filter((event) => event.restartedPid !== undefined && Date.parse(event.at) >= hourAgo).length ?? 0,
    exits: record?.events.slice(-5) ?? [],
    logPath: caddyLogPath(stateDir),
  };
}

/**
 * started: this call started Caddy; running: a live DevFn Caddy is recorded
 * (another command started it); no-routes: every route belongs to a service
 * that has exited; cancelled: `proceed` declined under the locks.
 */
export type ProxyRestartOutcome = { outcome: "started"; pid: number } | { outcome: "running"; pid: number } | { outcome: "no-routes" } | { outcome: "cancelled" };

export interface SupervisorController {
  /**
   * Under the routing and proxy locks, start Caddy from the committed routes
   * when no live DevFn Caddy is recorded, on the stopped Caddy's recorded
   * ports, else `ports`. `proceed` is asked under the locks, just before a
   * start, so a supervisor told to stop never starts one.
   */
  restartIfStopped(options?: { ports?: ProxySettings; proceed?: () => Promise<boolean>; onNoRoutes?: () => Promise<void> }): Promise<ProxyRestartOutcome>;
  /** Run an action under the routing and proxy locks every route change takes. */
  whileRoutingLocked<T>(action: () => Promise<T>): Promise<T>;
}

export interface SupervisorOptions {
  /** A controller that reports every Caddy it spawns through onSpawned, so the supervisor is their parent and reads their exit status. */
  createController: (onSpawned: (child: ChildProcess) => void) => SupervisorController;
  pollMs?: number;
  backoffBaseMs?: number;
  signal?: AbortSignal;
  /** Why the signal aborted, such as the signal received; recorded and logged when the supervisor stops because of it. */
  abortReason?: () => string | undefined;
  /** Milliseconds between heartbeat writes to the record. */
  heartbeatMs?: number;
}

function exitDetail(code: number | null, signal: string | null): string {
  return signal ? `Caddy was stopped by ${signal}.` : `Caddy exited with code ${code}.`;
}

/** How a Caddy that a restart attempt started ended, for the error of the outage's event. */
const attemptDetail = (pid: number, { code, signal }: { code: number | null; signal: string | null }): string =>
  `The Caddy it started (pid ${pid}) ${signal ? `was stopped by ${signal}` : `exited with code ${code}`}.`;

/** Polls between full identity checks of a running Caddy; the polls in between only probe its PID. */
const IDENTITY_RECHECK_POLLS = 30;

/**
 * Watch the state directory's DevFn Caddy and restart it from the committed
 * routes when it exits. Each exit is recorded with its code or signal (known
 * for Caddy processes this supervisor started), the time and Caddy's last
 * log lines. Restarts back off exponentially; more than RESTART_LIMIT within
 * ten minutes stops supervision with state gave-up, so a crash loop shows in
 * devfn status instead of being hidden. Only restarts this supervisor made
 * count toward that limit. The supervisor exits when another supervisor
 * replaced its record, the state directory is gone, or no live route is left
 * (decided under the routing locks, so a concurrent devfn up either sees the
 * stop and starts a new supervisor or finds its routes seen here).
 */
export async function runProxySupervisor(stateDir: string, options: SupervisorOptions): Promise<void> {
  stateDir = path.resolve(stateDir);
  const pollMs = options.pollMs ?? 1_000;
  const backoffBase = options.backoffBaseMs ?? BACKOFF_BASE_MS;
  const exits = new Map<number, { code: number | null; signal: string | null }>();
  const exitListeners = new Map<ChildProcess, (code: number | null, signal: NodeJS.Signals | null) => void>();
  let heartbeat: NodeJS.Timeout | undefined;
  let supervising = true;
  let lastSpawned: number | undefined;
  let wake: (() => void) | undefined;
  // One outage, from a Caddy exit until a Caddy runs again, is one event: failed retries update it rather than add exits.
  let outage = false;
  // An exit seen but not yet in the record, so a signal that arrives meanwhile records it together with the stop.
  // Not set within an outage, whose first exit the record already holds; endOutage stages one that came after it.
  let pendingExit: ProxyExitEvent | undefined;
  // How the restart attempt in flight ended, until its outcome is recorded in the outage's event.
  let failedAttempt: string | undefined;
  const seenExit = (pid: number, exit: { code: number | null; signal: string | null }): ProxyExitEvent =>
    ({ at: new Date().toISOString(), pid, ...exit, detail: exitDetail(exit.code, exit.signal) });
  // The Caddy that ends an outage may itself have exited by now; the next poll examines that exit.
  const endOutage = (pid: number): void => {
    outage = false;
    failedAttempt = undefined;
    const exit = exits.get(pid);
    if (exit) pendingExit ??= seenExit(pid, exit);
  };
  const onSpawned = (child: ChildProcess): void => {
    if (!supervising || !child.pid) return;
    const pid = child.pid;
    lastSpawned = pid;
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      exitListeners.delete(child);
      exits.set(pid, { code, signal });
      if (!outage) pendingExit = seenExit(pid, { code, signal });
      // A late exit of the Caddy that began the outage is no restart attempt's.
      else if (pid === lastSpawned) failedAttempt = attemptDetail(pid, { code, signal });
      logSupervisorLineSync(stateDir, "Caddy process exited", { pid, code, signal });
      wake?.();
    };
    if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
    else {
      exitListeners.set(child, onExit);
      child.once("exit", onExit);
    }
  };
  const sleep = async (ms: number) => await new Promise<void>((resolve) => {
    if (options.signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); wake = undefined; options.signal?.removeEventListener("abort", done); resolve(); }
    wake = done;
    options.signal?.addEventListener("abort", done, { once: true });
  });
  const own = async (): Promise<ProxySupervisorRecord | undefined> => {
    const record = await readSupervisorRecord(stateDir);
    return record?.pid === process.pid ? record : undefined;
  };
  const update = (change: Partial<ProxySupervisorRecord>, event?: ProxyExitEvent): boolean => {
    const record = readOwnSupervisorRecord(stateDir);
    // A stop is final: work still in flight cannot return the record to watching, and a successor may be replacing it.
    if (!record || supervisionEnded(record)) return false;
    const events = !event ? record.events : outage && record.events.length ? [...record.events.slice(0, -1), event] : [...record.events, event];
    writeSupervisorRecord(stateDir, { ...record, ...change, updatedAt: new Date().toISOString(), events });
    if (event) pendingExit = failedAttempt = undefined;
    return true;
  };
  const stopFor = async (reason: string, event?: ProxyExitEvent): Promise<void> => {
    if (update({ state: "stopped", reason }, event)) await logLine(stateDir, "supervision stopped", { reason });
  };
  // Synchronous, so the stop is published before the signal's handler returns: an activation never reuses a supervisor that is
  // stopping, however long its pending lock wait or restart takes. A stop already recorded keeps its cause.
  const stopForAbort = (): void => {
    const reason = options.abortReason?.() ?? "Supervision was aborted.";
    // Within an outage the stop updates its event, which keeps the exit that started it.
    const event = outage && failedAttempt ? readOwnSupervisorRecord(stateDir)?.events.at(-1) : undefined;
    const exit = event ? { ...event, error: failedAttempt } : pendingExit && { ...pendingExit, lastLog: lastCaddyLines(stateDir) };
    if (update({ state: "stopped", reason }, exit)) logSupervisorLineSync(stateDir, "supervision stopped", { reason, ...(exit ? { exit } : {}) });
  };
  const onAbort = (): void => {
    try { stopForAbort(); } catch { /* recorded again when supervision ends */ }
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const controller = options.createController(onSpawned);
    // A detached supervisor may start before its launcher publishes the record.
    // Take the same locks before creating a fallback, and recheck after a timeout.
    while (!await own()) {
      try {
        const initialized = await controller.whileRoutingLocked(async () => {
          const previous = await readSupervisorRecord(stateDir);
          if (previous?.pid === process.pid) return true;
          if (previous && !supervisionEnded(previous) && await supervisorAlive(previous)) return false;
          const birthSignature = await processBirthSignature(process.pid).catch(() => undefined);
          if (!birthSignature) return false;
          const now = new Date().toISOString();
          writeSupervisorRecord(stateDir, { pid: process.pid, birthSignature, startedAt: now, state: "watching", updatedAt: now, events: previous?.events ?? [] });
          return true;
        });
        if (!initialized) return;
        break;
      } catch (error) {
        if (!routingLockTimedOut(error)) throw error;
        if (await own()) break;
        if (options.signal?.aborted) return;
        await logLine(stateDir, "routing lock unavailable during startup; retrying", { error: error.message });
        await sleep(Math.max(pollMs, 1_000));
      }
    }
    if (options.signal?.aborted) return;
    await logLine(stateDir, "supervising Caddy", { pid: process.pid });
    const restarts: number[] = [];
    heartbeat = setInterval(() => {
      try {
        const record = readOwnSupervisorRecord(stateDir);
        if (!record || supervisionEnded(record)) return;
        const now = new Date().toISOString();
        writeSupervisorRecord(stateDir, { ...record, heartbeatAt: now, updatedAt: now });
      } catch { /* heartbeats are best effort */ }
    }, options.heartbeatMs ?? 30_000);
    heartbeat.unref();
    let lastPid = (await readOwner(stateDir))?.pid;
    let lastPorts: ProxySettings | undefined;
    // The Caddy whose identity was last verified, and the polls since.
    let verified: { pid: number; birthSignature?: string; polls: number } | undefined;
    const ownerAlive = async (owner: ProxyOwner | undefined): Promise<{ alive: boolean; status?: string }> => {
      if (!owner || exits.has(owner.pid)) return { alive: false, ...(owner ? { status: "dead" } : {}) };
      if (verified?.pid === owner.pid && verified.birthSignature === owner.birthSignature && verified.polls < IDENTITY_RECHECK_POLLS) {
        try { process.kill(owner.pid, 0); verified.polls += 1; return { alive: true }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { verified.polls += 1; return { alive: true }; } }
      }
      const status = await proxyOwnerStatus(owner);
      if (status === "active" || status === "unverified") {
        verified = { pid: owner.pid, ...(owner.birthSignature ? { birthSignature: owner.birthSignature } : {}), polls: 0 };
        return { alive: true, status };
      }
      verified = undefined;
      return { alive: false, status };
    };
    // A lock that cannot be taken (a DevFn command holding it past the timeout) is recorded and retried, never fatal.
    const locked = async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      try { return await controller.whileRoutingLocked(action); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        update({ reason: `Waiting for the DevFn routing lock: ${message}` });
        await logLine(stateDir, "routing lock unavailable; retrying", { error: message });
        await sleep(Math.max(pollMs, 1_000));
        return undefined;
      }
    };
    while (!options.signal?.aborted) {
      if (!await stat(stateDir).then(() => true, () => false) || !await own()) return;
      if (!await hasRoutes(stateDir)) {
        const stopped = await locked(async () => {
          if (!await own()) return true;
          if (await hasRoutes(stateDir)) return false;
          if (options.signal?.aborted) stopForAbort();
          else await stopFor("No routes are left to serve.");
          return true;
        });
        if (stopped) return;
        continue;
      }
      const owner = await readOwner(stateDir);
      const { alive, status } = await ownerAlive(owner);
      // The stopped Caddy's own ports come first for its restart, even if it was never seen running.
      if (owner?.ports) lastPorts = owner.ports;
      if (owner && alive) {
        endOutage(owner.pid);
        // An exit during the check above is examined on the next poll.
        if (!exits.has(owner.pid)) pendingExit = undefined;
        lastPid = owner.pid;
        // A Caddy another command started during an outage ends it in the record too.
        const record = await own();
        if (record && (record.state !== "watching" || record.reason !== undefined)) update({ state: "watching", reason: undefined });
        await rotateLog(stateDir, true).catch(() => undefined);
        await sleep(pollMs);
        continue;
      }
      // Caddy is gone. Its exit status is known only when this supervisor started it.
      const goneDetected = new Date().toISOString();
      const goneAt = Date.now();
      const pid = owner?.pid ?? lastPid;
      const describeExit = (exit = pid !== undefined ? exits.get(pid) : undefined): ProxyExitEvent => ({
        at: goneDetected, ...(pid !== undefined ? { pid } : {}), code: exit?.code ?? null, signal: exit?.signal ?? null,
        detail: exit ? exitDetail(exit.code, exit.signal)
          : !owner ? "No live DevFn Caddy is recorded."
            : status === "identity-mismatch" ? "Caddy exited; its PID now belongs to another process. Its exit status was not observable: it was not started by this supervisor."
              : "Caddy exited. Its exit status was not observable: it was not started by this supervisor.",
      });
      if (!outage) pendingExit = describeExit();
      if (pid !== undefined && !exits.has(pid) && owner && status === "dead") await sleep(Math.min(pollMs, 200));
      const event = { ...describeExit(), lastLog: lastCaddyLines(stateDir) };
      if (pid !== undefined) exits.delete(pid);
      // A retry within the same outage keeps the exit that started it and only refreshes the outcome.
      if (outage) {
        const previous = (await own())?.events.at(-1);
        if (previous) Object.assign(event, { at: previous.at, pid: previous.pid, code: previous.code, signal: previous.signal, detail: previous.detail, ...(previous.lastLog ? { lastLog: previous.lastLog } : {}), ...(previous.error ? { error: previous.error } : {}) });
      }
      while (restarts.length && restarts[0]! < goneAt - RESTART_WINDOW_MS) restarts.shift();
      if (restarts.length >= RESTART_LIMIT) {
        const reason = `Caddy could not be kept running: ${restarts.length} restarts within ${RESTART_WINDOW_MS / 60_000} minutes; supervision stopped so the crash loop stays visible. Read ${caddyLogPath(stateDir)}, then run devfn restart.`;
        // Decided under the locks activation takes, so a Caddy a foreground command just started keeps its supervisor.
        let bySignal = false;
        const gaveUp = await locked(async () => {
          const current = await readOwner(stateDir);
          if (current && (await ownerAlive(current)).alive) return false;
          // A signal that arrived while waiting for the locks is recorded instead of the limit, and logged as such below.
          bySignal = options.signal?.aborted === true;
          if (bySignal) stopForAbort();
          else update({ state: "gave-up", reason }, event);
          return true;
        });
        if (!gaveUp) continue;
        await logLine(stateDir, bySignal ? "supervision stopped by a signal at the restart limit" : "restart limit reached; supervision stopped", { exit: event });
        return;
      }
      const delay = Math.min(BACKOFF_MAX_MS, backoffBase * 2 ** restarts.length);
      if (!update({ state: "restarting", reason: `Restarting Caddy in ${Math.round(delay / 100) / 10}s.` }, event)) return;
      outage = true;
      lastSpawned = undefined;
      await logLine(stateDir, "Caddy is down; restarting", { exit: event, delayMs: delay });
      await sleep(delay);
      if (options.signal?.aborted) return;
      if (!await own()) return;
      try {
        // The no-routes stop is recorded under the same locks, so a devfn up that follows sees it and starts a new supervisor.
        const result = await controller.restartIfStopped({ ...(lastPorts ? { ports: lastPorts } : {}), proceed: async () => !options.signal?.aborted && await own() !== undefined,
          // A signal that arrived while waiting for the locks is the reason the supervisor stops, so it is the one recorded.
          onNoRoutes: async () => options.signal?.aborted ? stopForAbort()
            : await stopFor("Every route belongs to a service that has exited; the next devfn up starts Caddy again.",
              { ...event, detail: `${event.detail} Every route belongs to a service that has exited, so Caddy was not started.` }) });
        if (result.outcome === "cancelled" || result.outcome === "no-routes") return;
        lastPid = result.pid;
        if (result.outcome === "started") {
          restarts.push(Date.now());
          update({ state: "watching", reason: undefined }, { ...event, restartedPid: result.pid });
          endOutage(result.pid);
          await logLine(stateDir, "Caddy restarted", { pid: result.pid });
        } else {
          update({ state: "watching", reason: undefined }, { ...event, detail: `${event.detail} Another DevFn command started Caddy again (pid ${result.pid}).` });
          endOutage(result.pid);
        }
      } catch (error) {
        restarts.push(Date.now());
        const message = error instanceof Error ? error.message : String(error);
        // A Caddy this attempt spawned that exited during its start leaves its own exit status.
        const failed = lastSpawned !== undefined ? exits.get(lastSpawned) : undefined;
        if (lastSpawned !== undefined) exits.delete(lastSpawned);
        const attempt = failed ? ` ${attemptDetail(lastSpawned!, failed)}` : "";
        update({ state: "restarting", reason: `Restarting Caddy failed: ${message}${attempt}` }, { ...event, error: `${message}${attempt}` });
        outage = true;
        const attempted = lastSpawned;
        // The attempt's outcome is recorded: a later exit of its Caddy is logged and does not replace it.
        lastSpawned = undefined;
        await logLine(stateDir, "restarting Caddy failed", { error: message, ...(failed ? { attempt: { pid: attempted, ...failed } } : {}) });
      }
    }
  } finally {
    supervising = false;
    clearInterval(heartbeat);
    options.signal?.removeEventListener("abort", onAbort);
    // Caddy keeps running, but an exit after supervision ends must not write to the state directory.
    for (const [child, listener] of exitListeners) child.off("exit", listener);
    exitListeners.clear();
    if (options.signal?.aborted) stopForAbort();
  }
}
