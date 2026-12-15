import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function darwinStartTime(pid: number, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { env });
  return stdout.trim() || undefined;
}

// ps renders the start time in the caller's time zone and locale; pin both
// so every DevFn invocation reads the same process the same way.
const PINNED_PS_ENVIRONMENT = { TZ: "UTC0", LC_ALL: "C" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The start second, in epoch milliseconds, of a ps lstart reading taken in the pinned environment. */
function parsePinnedStartTime(text: string): number | undefined {
  const match = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text);
  const month = match ? MONTHS.indexOf(match[1]) : -1;
  if (!match || month < 0) return undefined;
  const [, , day, hours, minutes, seconds, year] = match.map(Number);
  return Date.UTC(year, month, day, hours, minutes, seconds);
}

export async function processBirthSignature(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "linux") {
      const startTime = linuxStatFields(await readFile(`/proc/${pid}/stat`, "utf8"))[19];
      return startTime ? `linux:${startTime}` : undefined;
    }
    if (process.platform === "darwin") {
      const startTime = await darwinStartTime(pid, { ...process.env, ...PINNED_PS_ENVIRONMENT });
      return startTime ? `darwin-utc:${startTime}` : undefined;
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('O')`]);
      const startTime = stdout.trim();
      return startTime ? `win32:${startTime}` : undefined;
    }
  } catch { return undefined; }
  return undefined;
}

/**
 * The birth signature of a process just started, read up to ten times 20 ms
 * apart: a single ps or /proc read may miss it transiently. Undefined only
 * when every read failed.
 */
export async function startedProcessBirthSignature(pid: number): Promise<string | undefined> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    const signature = await processBirthSignature(pid);
    if (signature) return signature;
  }
  return undefined;
}

/** The /proc/<pid>/stat fields after the command name: state, ppid, pgrp, ... */
function linuxStatFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
}

// A zombie has exited but keeps its PID and group ID until its parent reaps
// it, which a container PID 1 that does not reap never does. It runs nothing,
// and neither ID can be reused meanwhile, so it counts as exited.
const EXITED_STATE = /^[ZX]/;

/** Whether the PID is a live process; a zombie is not one. */
export function processExists(pid: number): boolean {
  let signalled = true;
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
    signalled = false;
  }
  if (process.platform !== "linux") return true;
  try { return !EXITED_STATE.test(linuxStatFields(readFileSync(`/proc/${pid}/stat`, "utf8"))[0] ?? ""); }
  catch (error) {
    if (!signalled || (error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    // Reaped meanwhile, unless /proc hides a process we may signal (hidepid).
    try { process.kill(pid, 0); return true; }
    catch (signalError) { return (signalError as NodeJS.ErrnoException).code !== "ESRCH"; }
  }
}

/** Whether a PID signal 0 reaches is a darwin zombie; elsewhere processExists judges. */
async function darwinZombie(pid: number): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const { stdout } = await execFileAsync("ps", ["-o", "stat=", "-p", String(pid)]).catch(() => ({ stdout: "" }));
  return EXITED_STATE.test(stdout.trim());
}

/** Whether /proc hides processes of other users (hidepid), so a scan may miss group members. */
async function procHidesProcesses(): Promise<boolean> {
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  return mounts.split("\n").some((line) => {
    const [mount, filesystem] = line.split(" - ");
    if (mount?.split(" ")[4] !== "/proc" || !filesystem) return false;
    return (filesystem.split(" ")[2] ?? "").split(",").some((option) => option.startsWith("hidepid=") && !["hidepid=0", "hidepid=off"].includes(option));
  });
}

/**
 * States of every member of a process group, or undefined when they cannot
 * all be listed: an entry that cannot be read or parsed, or a /proc that
 * hides processes, may be a live member.
 */
async function processGroupMemberStates(pgid: number): Promise<string[] | undefined> {
  try {
    if (process.platform === "linux") {
      if (await procHidesProcesses()) return undefined;
      const states: string[] = [];
      for (const entry of await readdir("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch((error: NodeJS.ErrnoException) => {
          // Only a process that ended meanwhile may be skipped.
          if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
          throw error;
        });
        if (stat === undefined) continue;
        const [state, , group] = linuxStatFields(stat);
        if (!stat.includes(")") || !/^[A-Za-z]$/.test(state ?? "") || !/^\d+$/.test(group ?? "")) return undefined;
        if (Number(group) === pgid) states.push(state);
      }
      return states;
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-A", "-o", "pgid=,stat="]);
      const rows = stdout.split("\n").filter((line) => line.trim()).map((line) => /^\s*(\d+)\s+(\S+)\s*$/.exec(line));
      if (rows.some((row) => !row)) return undefined;
      return rows.filter((row) => Number(row![1]) === pgid).map((row) => row![2]);
    }
  } catch { return undefined; }
  return undefined;
}

export type ProcessIdentityStatus = "running" | "exited" | "identity-mismatch" | "unverified";

/**
 * Only an absent PID or a readable birth signature that differs proves a
 * recorded process is gone. A live PID whose recorded or current signature
 * is unknown may still be that process.
 */
export function classifyProcessIdentity(exists: boolean, recorded?: string, current?: string): ProcessIdentityStatus {
  if (!exists) return "exited";
  if (!recorded || !current) return "unverified";
  if (current === recorded) return "running";
  // Signatures read in different formats cannot be compared.
  return signatureFormat(current) === signatureFormat(recorded) ? "identity-mismatch" : "unverified";
}

function signatureFormat(signature: string): string {
  return signature.includes(":") ? signature.slice(0, signature.indexOf(":")) : "";
}

/** Allowance for wall-clock adjustment between a process start and its record. */
const RECORD_CLOCK_TOLERANCE_MS = 2_000;

/**
 * Judge a live PID against a legacy darwin: signature. Earlier releases
 * rendered its start time in the recording caller's time zone and locale,
 * so neither an equal nor a different reading proves anything here. The
 * record's own UTC time decides instead: DevFn writes it only after reading
 * the signature of a live owner, so a process that started after it is a
 * different process reusing the PID, and one that started no later was
 * alive under that PID when the record was written and so is its owner.
 * Without a record time, or within the clock tolerance, nothing is proven.
 */
export function classifyLegacyDarwinIdentity(pinnedStartTime: string | undefined, recordedAt: string | undefined): ProcessIdentityStatus {
  const start = pinnedStartTime === undefined ? undefined : parsePinnedStartTime(pinnedStartTime);
  const recorded = typeof recordedAt === "string" ? Date.parse(recordedAt) : Number.NaN;
  if (start === undefined || !Number.isFinite(recorded)) return "unverified";
  if (start > recorded + RECORD_CLOCK_TOLERANCE_MS) return "identity-mismatch";
  return start <= recorded ? "running" : "unverified";
}

/**
 * recordedAt is the UTC time the identity was recorded, after it was read
 * from the live process; it decides only legacy darwin: signatures.
 */
export async function processIdentityStatus(pid: number, signature?: string, recordedAt?: string): Promise<ProcessIdentityStatus> {
  if (!processExists(pid) || await darwinZombie(pid)) return "exited";
  if (signature && process.platform === "darwin" && signatureFormat(signature) === "darwin") {
    const start = await darwinStartTime(pid, { ...process.env, ...PINNED_PS_ENVIRONMENT }).catch(() => undefined);
    return processExists(pid) ? classifyLegacyDarwinIdentity(start, recordedAt) : "exited";
  }
  const current = signature ? await processBirthSignature(pid) : undefined;
  // A signature that cannot be read from a process that exited meanwhile is
  // not an unverified owner.
  if (signature && current === undefined && !processExists(pid)) return "exited";
  return classifyProcessIdentity(true, signature, current);
}

export type ProcessGroupStatus = "running" | "unverified" | "exited" | "identity-mismatch";

/**
 * Whether anything a recorded process group leader ran may still run. On
 * POSIX the leader's PID is its group ID, and a PID is not reused while a
 * group with that ID exists, so:
 * - a reused PID ("identity-mismatch") proves the original group gone;
 * - an exited leader whose group still has members is "unverified": those
 *   members are what it started, unless the group was emptied and a later
 *   process reusing the PID started another, which DevFn cannot tell apart;
 * - only "exited" (leader and group gone, or only zombies left) and
 *   "identity-mismatch" are death evidence. Windows has no process groups;
 *   only the leader is judged.
 */
export async function processGroupStatus(pid: number, signature?: string, recordedAt?: string): Promise<ProcessGroupStatus> {
  const leader = await processIdentityStatus(pid, signature, recordedAt);
  if (leader !== "exited" || process.platform === "win32") return leader;
  try { process.kill(-pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "exited";
    // macOS refuses to signal a group of only zombies; elsewhere a refusal
    // means a member DevFn may not signal, which may be live.
    if (code !== "EPERM" || process.platform !== "darwin") return "unverified";
  }
  // Signal 0 also reaches zombies. The group is gone only when members are
  // listed and every one has exited; one that cannot be listed may be live.
  // Members reaped after the signal leave none to list, and so are gone too.
  const states = await processGroupMemberStates(pid);
  return states && states.every((state) => EXITED_STATE.test(state)) ? "exited" : "unverified";
}

/** Whether the PID is verifiably the recorded process, as required before signalling it. */
export async function matchesProcessIdentity(pid: number, signature?: string, recordedAt?: string): Promise<boolean> {
  return await processIdentityStatus(pid, signature, recordedAt) === "running";
}
