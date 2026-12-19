import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { classifyLegacyDarwinIdentity, processBirthSignature, processExists, processGroupStatus, processIdentityStatus } from "./identity.js";
import { ProcessError, type OrphanedProcessGroup, type ProcessOwnerIdentity } from "./types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);
const MAX_ORPHAN_MEMBERS = 20;
const ORPHAN_LIST_TIMEOUT_MS = 2_000;
const PROCESS_ROW = /^\s*(?<pid>\d+)\s+(?<group>\d+)\s+(?<state>\S+)(?:\s+(?<details>.*))?$/;
const DARWIN_PROCESS_DETAILS = /^(?<start>[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(?<program>.*))?$/;

/** Only a program name matching the recorded launch may be displayed. */
export async function describeOrphanedGroup(owner: ProcessOwnerIdentity, executable?: string): Promise<OrphanedProcessGroup | undefined> {
  const { pid } = owner;
  if ((process.platform !== "darwin" && process.platform !== "linux") || !Number.isSafeInteger(pid) || pid <= 1) return;
  const darwin = process.platform === "darwin";
  const deadline = performance.now() + ORPHAN_LIST_TIMEOUT_MS;
  const listingFailure: OrphanedProcessGroup = { processGroup: pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED" };
  const ps = async (args: string[]) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw new Error("Process listing timed out");
    return await execFileAsync("/bin/ps", args, { env: { LC_ALL: "C", TZ: "UTC0" }, timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
  };
  if (processExists(pid)) {
    if (!darwin) return; // processExists already recognizes Linux zombies.
    try {
      const { stdout } = await ps(["-p", String(pid), "-o", "stat="]);
      if (!/^[ZX]/.test(stdout.trim()) && processExists(pid)) return;
    } catch (error) {
      if (performance.now() >= deadline || (error instanceof Error && "killed" in error && error.killed === true)) return listingFailure;
      if (processExists(pid)) return;
    }
  }
  const result: OrphanedProcessGroup = { processGroup: pid, members: [], truncated: false };
  const program = executable ? path.basename(executable) : "";
  const showProgram = program && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(program);
  try {
    const columns = darwin ? "pid=,pgid=,stat=,lstart=,ucomm=" : "pid=,pgid=,stat=,comm=";
    const { stdout } = await ps(["-Aww", "-o", columns]);
    for (const line of stdout.trimEnd().split("\n")) {
      const member = PROCESS_ROW.exec(line.trimEnd())?.groups;
      if (!member) throw new Error("Unexpected process listing format");
      const { pid: memberPid, group, state, details = "" } = member;
      const leader = Number(memberPid) === pid;
      if (!leader && Number(group) !== pid) continue;
      const fields = darwin ? DARWIN_PROCESS_DETAILS.exec(details)?.groups : { program: details, start: undefined };
      if (!fields) throw new Error("Missing start time in process listing");
      const { program: observedProgram, start } = fields;
      const exited = /^[ZX]/.test(state);
      if (leader) {
        // A reused PID can already be a zombie while its own group lives on.
        if (!exited) return;
        const birth = darwin ? `darwin-utc:${start}` : await processBirthSignature(pid);
        // Linux can reap the zombie between the ps snapshot and the /proc read.
        if (!birth) return listingFailure;
        const legacyMatch = darwin && owner.birthSignature?.startsWith("darwin:") && classifyLegacyDarwinIdentity(start, owner.startedAt) === "running";
        if (!legacyMatch && birth !== owner.birthSignature) return;
      }
      if (exited) continue;
      if (result.members.length < MAX_ORPHAN_MEMBERS) {
        result.members.push({ pid: Number(memberPid), ...(showProgram && observedProgram === program ? { program } : {}) });
      }
      else result.truncated = true;
    }
    return result.members.length ? result : { ...result, listingError: "DEVFN_PROCESS_GROUP_NOT_VISIBLE" };
  } catch {
    // execFile errors can include raw stdout, so return only a stable code.
    return listingFailure;
  }
}

/** Only an exited leader with an empty group, or a reused leader PID, proves nothing of a group remains. */
export async function processGroupGone(owner: ProcessOwnerIdentity): Promise<boolean> {
  const status = await processGroupStatus(owner.pid, owner.birthSignature, owner.startedAt);
  return status === "exited" || status === "identity-mismatch";
}

/** Signal a group leader and its group (its process tree on Windows). */
export async function signalProcessGroup(pid: number, force: boolean): Promise<void> {
  if (process.platform !== "win32") {
    try { process.kill(-pid, force ? "SIGKILL" : "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    return;
  }
  // The system copy, never one found through PATH.
  const systemRoot = process.env.SystemRoot;
  const taskkill = path.win32.join(systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows", "System32", "taskkill.exe");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(taskkill, ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])], { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || !processExists(pid) ? resolve() : reject(new Error(`taskkill exited with ${code}`)));
  });
}

export async function waitForProcessGroupExit(owner: ProcessOwnerIdentity, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await processGroupGone(owner)) return true;
    await delay(50);
  }
  return await processGroupGone(owner);
}

/**
 * Stop a recorded group leader and everything in its group, resolving only
 * once nothing of it remains. Only a verified leader is signalled. Once it
 * was, its group ID cannot be reused while a member remains, so members that
 * outlive it are forced too; elsewhere only the verified leader is. A caller
 * that spawned the leader during its own run (ownGroup) knows its unreaped
 * child is that leader, and that the members of a leaderless group are what
 * it started.
 */
export async function stopProcessGroup(owner: ProcessOwnerIdentity, label: string, timeoutMs: number, options: { ownGroup?: { leaderUnreaped: () => boolean } } = {}): Promise<void> {
  const status = await processGroupStatus(owner.pid, owner.birthSignature, owner.startedAt);
  if (status === "exited" || status === "identity-mismatch") return;
  const leaderExited = await processIdentityStatus(owner.pid, owner.birthSignature, owner.startedAt) === "exited";
  if (status === "unverified" && !(options.ownGroup && (leaderExited || options.ownGroup.leaderUnreaped()))) {
    throw new ProcessError("DEVFN_PROCESS_IDENTITY_UNVERIFIED", leaderExited
      ? `${label} (PID ${owner.pid}) exited, but processes remain in its process group ${owner.pid}; DevFn cannot verify they are its own and will not signal them.`
      : `PID ${owner.pid} may still be ${label}, but its identity cannot be verified; DevFn will not signal it.`, { pid: owner.pid });
  }
  try {
    // A graceful request can be refused (Windows console processes accept
    // only a forced taskkill); the wait and forced stop below decide.
    try { await signalProcessGroup(owner.pid, false); }
    catch (error) { if (process.platform !== "win32") throw error; }
    if (await waitForProcessGroupExit(owner, timeoutMs)) return;
    // Judge the group again right before forcing it. POSIX cannot signal a
    // group atomically with that check; a group ID is not reused while any
    // member remains, so only a group that empties in between is exposed.
    const remaining = await processGroupStatus(owner.pid, owner.birthSignature, owner.startedAt);
    if (remaining === "exited" || remaining === "identity-mismatch") return;
    if (process.platform !== "win32" || await processIdentityStatus(owner.pid, owner.birthSignature, owner.startedAt) === "running" || options.ownGroup?.leaderUnreaped()) await signalProcessGroup(owner.pid, true);
  } catch (error) {
    throw new ProcessError("DEVFN_PROCESS_STOP_FAILED", `Unable to stop ${label} (PID ${owner.pid}).`, { pid: owner.pid, cause: error instanceof Error ? error.message : String(error) });
  }
  if (!await waitForProcessGroupExit(owner, 5_000)) {
    throw new ProcessError("DEVFN_PROCESS_STOP_FAILED", `${label} (PID ${owner.pid}) or a process in its group did not exit after forced termination.`, { pid: owner.pid });
  }
}
