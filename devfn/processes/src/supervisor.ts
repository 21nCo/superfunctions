import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, type Stats } from "node:fs";
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveContainedPath } from "@devfn/config";

import { createProcessEnvironment, resolveAdapterCommand } from "./adapters.js";
import { describeOrphanedGroup, stopProcessGroup } from "./group.js";
import { processExists, processGroupStatus, startedProcessBirthSignature } from "./identity.js";
import { waitForReadiness } from "./readiness.js";
import { ProcessError, type ManagedProcess, type OrphanedProcessGroup, type ProcessRunResult, type RunProcessInput, type StartProcessInput } from "./types.js";

/** Let the wrapper run its command and wait until it detached from the channel. */
async function openLaunchGate(child: ChildProcess): Promise<void> {
  if (!child.connected) throw new ProcessError("DEVFN_PROCESS_START_FAILED", "Process wrapper exited before its launch gate opened.");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProcessError("DEVFN_PROCESS_START_FAILED", "Process wrapper did not acknowledge its launch gate.")), 10_000);
    child.once("disconnect", () => { clearTimeout(timer); resolve(); });
    child.send("start", (error) => {
      if (!error) return;
      clearTimeout(timer);
      reject(new ProcessError("DEVFN_PROCESS_START_FAILED", "Unable to open the process launch gate.", { cause: error.message }));
    });
  });
}

const LOG_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
// A log name that keeps gaining other hard links is refused after this many detaches.
const MAX_LOG_DETACHES = 3;
// Preparations of one log (by its canonical directory and case-folded name,
// so aliases meet on case-insensitive filesystems too) in this process run
// one after another, so one never detaches the fresh log another just
// created in its place. Across processes, callers hold the lock that owns
// the runtime and name.
const logPreparations = new Map<string, Promise<void>>();

async function presentEntry(file: string): Promise<Stats | undefined> {
  return await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/** The opened unshared log, or the stat of the multiply-linked inode the name led to. */
async function openUnsharedLog(logPath: string, resetSensitiveHistory: boolean): Promise<{ logFd: number; logOffset: number } | Stats> {
  if ((await presentEntry(logPath))?.isSymbolicLink()) throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Refusing symlinked process log ${logPath}.`);
  const logFd = openSync(logPath, LOG_FLAGS, 0o600);
  let kept = false;
  try {
    const opened = fstatSync(logFd);
    if (opened.nlink > 1) return opened;
    if (resetSensitiveHistory) ftruncateSync(logFd, 0);
    fchmodSync(logFd, 0o600);
    kept = true;
    return { logFd, logOffset: resetSensitiveHistory ? 0 : opened.size };
  } finally {
    if (!kept) closeSync(logFd);
  }
}

/** Remove the log name, only while it still names the multiply-linked inode that was opened. */
async function detachLinkedLog(logPath: string, opened: Stats): Promise<void> {
  const current = await presentEntry(logPath);
  if (current?.dev !== opened.dev || current.ino !== opened.ino) return;
  await unlink(logPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
}

async function openProcessLog(logPath: string, resetSensitiveHistory: boolean): Promise<{ logFd: number; logOffset: number }> {
  for (let attempt = 0; attempt <= MAX_LOG_DETACHES; attempt += 1) {
    const result = await openUnsharedLog(logPath, resetSensitiveHistory);
    if ("logFd" in result) return result;
    if (attempt < MAX_LOG_DETACHES) await detachLinkedLog(logPath, result);
  }
  throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Refusing process log ${logPath}, which keeps gaining other hard links.`);
}

/**
 * Open a process log for a new process. A log with another name (a hard
 * link, perhaps to another runtime's log) is never written through: its name
 * here is removed, only while it still names the inode found shared, and a
 * new log begins; the other name keeps everything it holds. A reset
 * truncates the log in place, so the caller owns its runtime and name: no
 * other live process of its own still writes the log (the orchestrator stops
 * a process under its lifecycle lock before starting it again, tasks run
 * under their scope lock, and a tunnel moves its predecessor's log aside
 * before a reset).
 */
export async function prepareProcessLog(logPath: string, resetSensitiveHistory: boolean): Promise<{ logFd: number; logOffset: number }> {
  const canonical = await realpath(path.dirname(logPath)).then((dir) => path.join(dir, path.basename(logPath)), () => logPath);
  const key = canonical.normalize("NFC").toLowerCase();
  const previous = logPreparations.get(key) ?? Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const turn = previous.then(() => done);
  logPreparations.set(key, turn);
  await previous;
  try {
    return await openProcessLog(logPath, resetSensitiveHistory);
  } catch (error) {
    if (error instanceof ProcessError) throw error;
    throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Unable to open process log ${logPath} safely.`, { cause: error instanceof Error ? error.message : String(error) });
  } finally {
    release();
    if (logPreparations.get(key) === turn) logPreparations.delete(key);
  }
}

/**
 * The logs directory of a process, which stays inside its runtime directory:
 * one linked out of it (to another runtime's logs) is refused. Callers that
 * move a log aside check it here first.
 */
export async function processLogsDirectory(runtimeDir: string, name: string): Promise<string> {
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  return await resolveContainedPath(runtimeDir, "logs", `processes.${name}.logs`).catch((error) => {
    throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Process logs directory of ${name} leaves its runtime directory ${runtimeDir}.`, { cause: error instanceof Error ? error.message : String(error) });
  });
}

// A process a finite command left behind can hold its output open after the
// command exits; the wrapper stops waiting for that output after this long,
// so the run ends with the command and the leftover is stopped with its group.
const RUN_DRAIN_MS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;

type ExitStatus = { code: number | null; signal: NodeJS.Signals | null };
type RunLimit = "timed-out" | "cancelled";
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The first of a run's timeout and its abort signal, once either is reached. */
function runLimit(timeoutMs: number, signal?: AbortSignal) {
  let current: RunLimit | undefined;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const reached = new Promise<RunLimit>((resolve) => {
    const reach = (limit: RunLimit) => { current ??= limit; resolve(current); };
    timer = setTimeout(() => reach("timed-out"), timeoutMs);
    onAbort = () => reach("cancelled");
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  return { reached, current: () => current, dispose: () => { clearTimeout(timer); if (onAbort) signal?.removeEventListener("abort", onAbort); } };
}

/** Why a run must never start its command once a limit was reached. */
function notStarted(input: RunProcessInput, reached: RunLimit | undefined): { reason: unknown } | undefined {
  if (reached === undefined) return undefined;
  const why = reached === "timed-out" ? `timed out after ${input.timeoutMs} ms` : "was cancelled";
  return { reason: new ProcessError("DEVFN_PROCESS_START_FAILED", `Task ${input.name} ${why} before it started.`) };
}

function runResult(managed: ManagedProcess, ended: ExitStatus | RunLimit, stopError: string | undefined, error: string | undefined): ProcessRunResult {
  let outcome: ProcessRunResult["outcome"];
  if (typeof ended === "string") outcome = ended;
  else outcome = ended.code === 0 ? "succeeded" : "failed";
  const status = typeof ended === "string" ? { code: null, signal: null } : ended;
  return { outcome, exitCode: status.code, signal: status.signal, process: managed, ...(error ? { error } : {}), ...(stopError ? { stopError } : {}) };
}

export class ProcessSupervisor {
  public async start(input: StartProcessInput): Promise<ManagedProcess> {
    const command = resolveAdapterCommand(input.spec);
    const { child, managed, logOffset, cwd, environment, exited } = await this.launch({ name: input.name, command, root: input.root, cwd: input.spec.cwd,
      runtimeDir: input.runtimeDir, environment: createProcessEnvironment(input.spec, input.environment), redactKeys: input.spec.secretEnv ?? [],
      ...(input.spec.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: input.spec.shutdownTimeoutMs }) });
    try {
      try {
        await input.onStarted?.(managed);
        // An abort while its identity was being recorded ends the start before the command runs.
        if (input.signal?.aborted) throw new ProcessError("DEVFN_PROCESS_NOT_READY", "Process start was aborted before its command ran.");
        await openLaunchGate(child);
      } finally {
        if (child.connected) child.disconnect();
      }
      await waitForReadiness({ ...(input.signal ? { signal: input.signal } : {}), health: input.spec.health, ports: input.ports ?? {}, logPath: managed.logPath, logOffset, cwd, environment, isAlive: () => !exited() && processExists(managed.pid) });
      managed.readyAt = new Date().toISOString();
      return managed;
    } catch (error) {
      await stopProcessGroup(managed, managed.name, input.spec.shutdownTimeoutMs ?? 10_000, { ownGroup: { leaderUnreaped: () => !exited() } }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Run a finite command to completion through the same gated wrapper: it
   * starts only after onStarted recorded its identity (a failed recording
   * means it never ran), and a timeout or abort stops its whole process
   * group. Whatever it left in its group is stopped once it exits. Only exit
   * code 0 succeeds; nothing the command changed is undone. Both limits bound
   * the recording too: a run that throws never ran its command.
   */
  public async run(input: RunProcessInput): Promise<ProcessRunResult> {
    // A timer clamps anything else to 1 ms, which would end every run at once.
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_TIMER_MS) {
      throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Task ${input.name} has an invalid timeout of ${input.timeoutMs} ms.`);
    }
    const { child, managed, exited } = await this.launch({ ...input,
      wrapperEnvironment: { DEVFN_WRAPPER_DRAIN_MS: String(RUN_DRAIN_MS), ...(input.discardOutput ? { DEVFN_DISCARD_OUTPUT: "1" } : {}) } });
    let settle!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { settle = resolve; });
    if (exited()) settle({ code: child.exitCode, signal: child.signalCode });
    else child.once("exit", (code, signal) => settle({ code, signal }));
    // Once stopped, or past stopping, the wrapper no longer holds the caller's event loop open.
    // A stop failure never hides the command's own outcome; the caller reports both.
    const stop = async (): Promise<string | undefined> => {
      try { await stopProcessGroup(managed, managed.name, input.shutdownTimeoutMs ?? 10_000, { ownGroup: { leaderUnreaped: () => !exited() } }); return undefined; }
      catch (error) { return errorMessage(error); }
      finally { child.unref(); }
    };
    child.ref();
    // The timeout and abort bound the whole run: the identity recording and the gate too.
    const limit = runLimit(input.timeoutMs, input.signal);
    try {
      // Decided in the turn that sends start, so a limit reached any time before the send keeps the gate closed.
      const unstarted = await this.recordIdentity(input, managed, limit) ?? notStarted(input, limit.current());
      if (unstarted) {
        // Closing the channel before the gate opens makes the wrapper exit without running the command.
        if (child.connected) child.disconnect();
        const stopError = await stop();
        throw stopError ? new ProcessError("DEVFN_PROCESS_START_FAILED", errorMessage(unstarted.reason), { stopError }) : unstarted.reason;
      }
      const gate = openLaunchGate(child);
      gate.catch(() => undefined);
      let ended: ExitStatus | RunLimit;
      let error: string | undefined;
      try { ended = await Promise.race([gate.then(() => exit), limit.reached]); }
      catch (error_) {
        // The wrapper may have received the gate and started the command, so it ends as a failed run.
        ended = { code: null, signal: null };
        error = errorMessage(error_);
      }
      if (child.connected) child.disconnect();
      return runResult(managed, ended, await stop(), error);
    } finally {
      limit.dispose();
    }
  }

  /**
   * Await onStarted until it settles or a run limit is reached. Returns why
   * the recording failed; the caller checks the limits as it opens the gate,
   * so a recording that settles after the run gave up never opens it.
   */
  private async recordIdentity(input: RunProcessInput, managed: ManagedProcess, limit: ReturnType<typeof runLimit>): Promise<{ reason: unknown } | undefined> {
    const recorded = Promise.resolve().then(async () => { await input.onStarted?.(managed); });
    recorded.catch(() => undefined);
    try { await Promise.race([recorded, limit.reached]); return undefined; }
    catch (error) { return { reason: error }; }
  }

  /** Spawn the gated wrapper for a command, its identity read and its output going to a private log. */
  private async launch(input: { name: string; command: string[]; root: string; cwd?: string; runtimeDir: string; environment: NodeJS.ProcessEnv; redactKeys?: readonly string[]; shutdownTimeoutMs?: number;
    discardOutput?: boolean; wrapperEnvironment?: Record<string, string> }) {
    const { command } = input;
    if (command.length === 0) throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Process ${input.name} has no command.`);
    const cwd = await resolveContainedPath(input.root, input.cwd ?? ".", `processes.${input.name}.cwd`).catch((error) => {
      throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Process cwd escapes repository: ${input.cwd ?? "."}`, { cause: error instanceof Error ? error.message : String(error) });
    });
    const logsDir = await processLogsDirectory(input.runtimeDir, input.name);
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    if (!/^[A-Za-z0-9_.-]+$/.test(input.name) || input.name !== input.name.trim()) throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Invalid process name ${input.name}.`);
    const logPath = path.join(logsDir, `${input.name}.log`);
    mkdirSync(path.dirname(logPath), { recursive: true });
    // Only discardOutput may ask the wrapper to discard output, never the
    // given environment (in any key casing, as Windows reads it).
    const environment = { ...input.environment };
    for (const key of Object.keys(environment)) if (key.toUpperCase() === "DEVFN_DISCARD_OUTPUT") delete environment[key];
    const { logFd, logOffset } = await prepareProcessLog(logPath, Boolean(input.redactKeys?.length) || input.discardOutput === true);
    const wrapperPath = fileURLToPath(new URL("./wrapper.js", import.meta.url));
    const child = spawn(process.execPath, [wrapperPath], {
      cwd,
      env: { ...environment, DEVFN_WRAPPED_COMMAND: JSON.stringify(command), DEVFN_REDACT_KEYS: JSON.stringify(input.redactKeys ?? []), ...input.wrapperEnvironment },
      detached: process.platform !== "win32",
      windowsHide: true,
      // The IPC channel gates the command until its identity is recorded.
      stdio: ["ignore", logFd, logFd, "ipc"],
    });
    let exited = false;
    child.once("exit", () => { exited = true; });
    closeSync(logFd);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 50);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("spawn", () => { clearTimeout(timer); resolve(); });
    }).catch((error) => { throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Unable to start ${input.name}.`, { cause: error instanceof Error ? error.message : String(error) }); });
    if (!child.pid) throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Process ${input.name} did not receive a PID.`);
    child.unref();
    const birthSignature = await startedProcessBirthSignature(child.pid);
    if (!birthSignature) {
      if (child.connected) child.disconnect();
      try { if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM"); else child.kill(); } catch { /* process may already have exited */ }
      throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Could not establish a birth identity for ${input.name}; refusing unmanaged supervision.`);
    }
    const managed: ManagedProcess = {
      name: input.name,
      pid: child.pid,
      birthSignature,
      command,
      cwd,
      logPath,
      startedAt: new Date().toISOString(),
      ...(input.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: input.shutdownTimeoutMs }),
    };
    return { child, managed, logOffset, cwd, environment, exited: () => exited };
  }

  /**
   * Stop a process and everything its wrapper's group still runs. A reused
   * PID is reported as a mismatch; an unreadable identity, or a wrapper that
   * exited while its group lives on, is never signalled and never reported
   * gone.
   */
  public async stop(managed: ManagedProcess, timeoutMs = managed.shutdownTimeoutMs ?? 10_000): Promise<void> {
    if (await processGroupStatus(managed.pid, managed.birthSignature, managed.startedAt) === "identity-mismatch") {
      throw new ProcessError("DEVFN_PROCESS_OWNERSHIP_MISMATCH", `PID ${managed.pid} no longer matches the DevFn process identity.`, { name: managed.name, pid: managed.pid });
    }
    await stopProcessGroup(managed, managed.name, timeoutMs);
  }

  /**
   * "stopped" and "identity-mismatch" prove nothing the process ran remains;
   * "unverified" is a live PID whose identity cannot be read, or a wrapper
   * that exited while processes remain in its group, either of which may
   * still be it and must never be treated as stopped.
   */
  public async status(managed: ManagedProcess): Promise<"running" | "stopped" | "identity-mismatch" | "unverified"> {
    const status = await processGroupStatus(managed.pid, managed.birthSignature, managed.startedAt);
    return status === "exited" ? "stopped" : status;
  }

  public async describeOrphan(managed: ManagedProcess, display: (command: string) => string): Promise<OrphanedProcessGroup | undefined> {
    return await describeOrphanedGroup(managed, display);
  }
}
