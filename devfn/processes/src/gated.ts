import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { stopProcessGroup } from "./group.js";
import { processBirthSignature, processGroupStatus } from "./identity.js";
import { ProcessError, type ProcessOwnerIdentity } from "./types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A process the command left behind may hold its output open after it exits;
// these bound the wait for that output so the leftover can still be stopped.
const WRAPPER_DRAIN_MS = 1_000;
const OUTPUT_DRAIN_MS = 2_000;

export interface GatedCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  /** Aborting stops the running command and its launcher like a timeout does. */
  signal?: AbortSignal;
  maxBuffer?: number;
  /** Environment keys whose values are redacted from the command's output. */
  redactKeys?: readonly string[];
  /** Record the launcher identity; the command runs only after this resolves. */
  onLaunched: (launcher: ProcessOwnerIdentity) => Promise<void>;
}

export type GatedCommandRunner = (file: string, args: string[], options: GatedCommandOptions) => Promise<{ stdout: string; stderr: string }>;

/**
 * Whether anything a gated launcher ran may still run, by the process group
 * rule: the launcher leads its own group on POSIX, so a member left after it
 * died is something it started, while a reused launcher PID proves its group
 * gone. "gone" is the only conclusive answer.
 */
export async function gatedLauncherStatus(launcher: ProcessOwnerIdentity): Promise<"running" | "unverified" | "gone"> {
  const status = await processGroupStatus(launcher.pid, launcher.birthSignature);
  return status === "exited" || status === "identity-mismatch" ? "gone" : status;
}

/**
 * Stop a gated launcher and everything in its process group, signalling only
 * a verified launcher identity. Resolves only once nothing it ran remains.
 */
export async function stopGatedLauncher(launcher: ProcessOwnerIdentity, timeoutMs = 10_000): Promise<void> {
  await stopProcessGroup(launcher, "The launcher", timeoutMs);
}

/**
 * Run a command that may create resources outside DevFn through a launcher
 * whose identity is recorded before the command can start. If the recording
 * fails or DevFn dies first, the launcher's gate closes and the command never
 * runs, so an unrecorded launcher proves the command never ran.
 */
export const runGatedCommand: GatedCommandRunner = async (file, args, options) => {
  const wrapperPath = fileURLToPath(new URL("./wrapper.js", import.meta.url));
  // Its output is always kept, whatever the inherited environment asks of the
  // wrapper (in any key casing, as Windows reads it).
  const environment = { ...(options.env ?? process.env) };
  for (const key of Object.keys(environment)) if (key.toUpperCase() === "DEVFN_DISCARD_OUTPUT") delete environment[key];
  const child = spawn(process.execPath, [wrapperPath], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...environment, DEVFN_WRAPPED_COMMAND: JSON.stringify([file, ...args]),
      DEVFN_REDACT_KEYS: JSON.stringify(options.redactKeys ?? []), DEVFN_WRAPPER_DRAIN_MS: String(WRAPPER_DRAIN_MS) },
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  // Output is kept only up to the limit; passing it stops the launcher.
  let overflowed!: () => void;
  const overflow = new Promise<"overflow">((resolve) => { overflowed = () => resolve("overflow"); });
  let exceeded = false;
  const capture = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (chunk: Buffer) => {
      if (exceeded) return;
      if (size + chunk.length > maxBuffer) {
        chunks.push(chunk.subarray(0, maxBuffer - size));
        size = maxBuffer;
        exceeded = true;
        overflowed();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    return () => Buffer.concat(chunks).toString("utf8");
  };
  const stdout = capture(child.stdout!);
  const stderr = capture(child.stderr!);
  // "close" never follows a disconnected IPC channel, so wait for the exit
  // and the end of the output instead.
  const ended = (stream: NodeJS.ReadableStream) => new Promise<void>((resolve) => { stream.once("close", resolve); stream.once("error", () => resolve()); });
  const output = Promise.all([ended(child.stdout!), ended(child.stderr!)]);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })))
    .then(async (result) => { await Promise.race([output, delay(OUTPUT_DRAIN_MS)]); return result; });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  }).catch((error) => { throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Unable to launch ${file}.`, { cause: error instanceof Error ? error.message : String(error) }); });
  const pid = child.pid!;
  let birthSignature: string | undefined;
  for (let attempt = 0; attempt < 10 && !birthSignature; attempt += 1) {
    birthSignature = await processBirthSignature(pid);
    if (!birthSignature) await delay(20);
  }
  const launcher = { pid, ...(birthSignature ? { birthSignature } : {}) };
  // This launcher is this process's child: its PID is not reused before it is
  // reaped, and afterwards its group ID is not reused while a member remains,
  // so what is left in that group is its own and may be stopped.
  const stopOwnLauncher = async () => await stopProcessGroup(launcher, `The launcher for ${file}`, 10_000, { ownGroup: { leaderUnreaped: () => child.exitCode === null && child.signalCode === null } });
  try {
    if (!birthSignature) throw new ProcessError("DEVFN_PROCESS_START_FAILED", `Could not establish a launcher identity for ${file}; refusing to run it unrecorded.`);
    await options.onLaunched(launcher);
    // Recording is asynchronous: a cancel that landed during it must not open the gate.
    if (options.signal?.aborted) throw Object.assign(new Error(`Command ${file} ${args.join(" ")} was aborted.`), { stdout: "", stderr: "", killed: true });
  } catch (error) {
    // Closing the channel before the gate opens makes the launcher exit
    // without running the command.
    if (child.connected) child.disconnect();
    await closed;
    throw error;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProcessError("DEVFN_PROCESS_START_FAILED", `Launcher for ${file} did not acknowledge its launch gate.`)), 10_000);
    child.once("disconnect", () => { clearTimeout(timer); resolve(); });
    child.send("start", (error) => {
      if (!error) return;
      clearTimeout(timer);
      reject(new ProcessError("DEVFN_PROCESS_START_FAILED", `Unable to open the launch gate for ${file}.`, { cause: error.message }));
    });
  }).catch(async (error) => {
    await stopOwnLauncher().catch(() => undefined);
    throw error;
  });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = options.timeout ? new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), options.timeout); }) : undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = options.signal ? new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    if (options.signal!.aborted) onAbort(); else options.signal!.addEventListener("abort", onAbort, { once: true });
  }) : undefined;
  const outcome = await Promise.race([closed, overflow, ...(timedOut ? [timedOut] : []), ...(cancelled ? [cancelled] : [])]);
  clearTimeout(timer);
  if (onAbort) options.signal!.removeEventListener("abort", onAbort);
  // An exited launcher may have left a member that could still act for it.
  // A failed stop never hides the command's own outcome; it is reported with it.
  let stopError: unknown;
  try { await stopOwnLauncher(); } catch (error) { stopError = error; }
  const failed = (message: string, details: Record<string, unknown>) => Object.assign(new Error(stopError === undefined ? message
    : `${message} ${stopError instanceof Error ? stopError.message : String(stopError)}`), { stdout: stdout(), stderr: stderr(), ...details,
    ...(stopError === undefined ? {} : { cleanupError: stopError }) });
  if (outcome === "aborted") throw failed(`Command ${file} ${args.join(" ")} was aborted.`, { killed: true });
  if (outcome === "timeout") throw failed(`Command ${file} ${args.join(" ")} timed out after ${options.timeout}ms.`, { killed: true });
  if (exceeded || outcome === "overflow") throw failed(`Command ${file} output exceeded ${maxBuffer} bytes.`, { killed: true });
  if (outcome.code !== 0) {
    const output = stderr() ? `\n${stderr()}` : "";
    throw failed(`Command failed: ${file} ${args.join(" ")}${output}`, { code: outcome.code, signal: outcome.signal });
  }
  if (stopError !== undefined) throw stopError;
  return { stdout: stdout(), stderr: stderr() };
};
