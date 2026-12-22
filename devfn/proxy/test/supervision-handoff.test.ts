import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { matchesProcessIdentity, processBirthSignature } from "@devfn/processes";
import { CADDY_LOG_MAX_BYTES, ensureProxySupervisor, readSupervisorRecord, type SupervisorController } from "../src/index.js";
import { logSupervisorLineSync, recordSupervisorCrashSync } from "../src/supervision.js";

import { route, stopChild, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

/** Runs once an identity check has its answer, before the caller sees it. */
let afterIdentityCheck: (() => void) | undefined;
vi.mock("@devfn/processes", async (importOriginal) => {
  const original = await importOriginal<typeof import("@devfn/processes")>();
  return {
    ...original,
    processIdentityStatus: async (...args: Parameters<typeof original.processIdentityStatus>) => {
      const status = await original.processIdentityStatus(...args);
      afterIdentityCheck?.();
      return status;
    },
  };
});

/** Runs once, when the supervisor opens the Caddy log to quote its last lines for an exit. */
let onLogRead: (() => void) | undefined;
/** Runs once, right after a rotation copied the log. */
let afterLogCopy: (() => void) | undefined;
function runOnce(hook: "onLogRead" | "afterLogCopy"): void {
  const action = hook === "onLogRead" ? onLogRead : afterLogCopy;
  if (hook === "onLogRead") onLogRead = undefined; else afterLogCopy = undefined;
  action?.();
}
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    // A synchronous copy lets callbacks run as soon as its caller yields.
    copyFileSync: (...args: Parameters<typeof original.copyFileSync>) => { original.copyFileSync(...args); queueMicrotask(() => runOnce("afterLogCopy")); },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    // An asynchronous copy always lets them run before its caller resumes.
    copyFile: async (...args: Parameters<typeof original.copyFile>) => { await original.copyFile(...args); runOnce("afterLogCopy"); },
    open: async (...args: Parameters<typeof original.open>) => { runOnce("onLogRead"); return await original.open(...args); },
  };
});

const { cleanups, stateDirectory, spawnFixture, startSupervisor, fakeController } = supervisionFixture();
const signalReason = "Supervisor received SIGTERM and stopped.";

/** A supervisor in this process whose Caddy restart is in flight until `finish` is called. */
async function supervisorMidRestart(stateDir: string, heartbeatMs?: number) {
  await writeRoutes(stateDir, [route]);
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let restarting = false;
  const { abort, running } = startSupervisor(stateDir, {
    createController: () => ({
      async restartIfStopped() { restarting = true; await finished; return { outcome: "started", pid: 999_999 }; },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    }),
    pollMs: 5, backoffBaseMs: 1, abortReason: () => signalReason, ...(heartbeatMs ? { heartbeatMs } : {}),
  });
  // Teardown awaits the supervisor, so its restart must be able to end first.
  cleanups.push(async () => { finish(); });
  await waitFor(async () => restarting);
  return { abort, running, finish };
}

/** A process recorded as the running Caddy, which no supervisor started. */
async function recordedCaddy(stateDir: string): Promise<ChildProcess> {
  const caddy = spawnFixture();
  const birthSignature = await processBirthSignature(caddy.pid!);
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature, startedAt: new Date().toISOString() }));
  return caddy;
}

/** For supervisors that never get as far as a restart. */
const runningCaddyController = (): SupervisorController => ({
  async restartIfStopped() { throw new Error("no restart expected"); },
  async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
});

/** Activate supervision with a stand-in successor, which is stopped at teardown. */
async function activate(stateDir: string): Promise<number | undefined> {
  const pid = await ensureProxySupervisor(stateDir, { command: process.execPath, args: ["-e", "setTimeout(() => {}, 15000)"] });
  if (pid === undefined || pid === process.pid) return pid;
  const { birthSignature, startedAt } = (await readSupervisorRecord(stateDir))!;
  cleanups.push(async () => {
    if (await matchesProcessIdentity(pid, birthSignature, startedAt)) process.kill(pid, "SIGKILL");
    await waitFor(async () => !await matchesProcessIdentity(pid, birthSignature, startedAt));
  });
  return pid;
}

describe("supervisor handoff and terminal records", () => {
  it("replaces a supervisor that was told to stop while its Caddy restart is still in flight", async () => {
    const stateDir = await stateDirectory();
    const { abort, running, finish } = await supervisorMidRestart(stateDir);
    abort.abort();
    // Published before the signal's handler returns, not when the supervisor gets round to exiting.
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ pid: process.pid, state: "stopped", reason: signalReason });
    const successor = await activate(stateDir);
    expect(successor).toBeGreaterThan(0);
    expect(successor).not.toBe(process.pid);
    finish();
    await running;
    // The outgoing supervisor leaves its successor's record alone.
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record).toMatchObject({ pid: successor, state: "watching" });
    expect(await matchesProcessIdentity(record.pid, record.birthSignature, record.startedAt)).toBe(true);
  });

  it("replaces a supervisor that stops during the activation's identity check", async () => {
    const stateDir = await stateDirectory();
    const { abort } = await supervisorMidRestart(stateDir);
    afterIdentityCheck = () => { afterIdentityCheck = undefined; abort.abort(); };
    const successor = await activate(stateDir);
    expect(abort.signal.aborted).toBe(true);
    expect(successor).toBeGreaterThan(0);
    expect(successor).not.toBe(process.pid);
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ pid: successor, state: "watching" });
  });

  it("reuses a supervisor that keeps watching", async () => {
    const stateDir = await stateDirectory();
    await supervisorMidRestart(stateDir);
    expect(await activate(stateDir)).toBe(process.pid);
  });

  it("reuses a verified supervisor when its record cannot be read again", async () => {
    const stateDir = await stateDirectory();
    await supervisorMidRestart(stateDir);
    afterIdentityCheck = () => { afterIdentityCheck = undefined; writeFileSync(path.join(stateDir, "proxy-supervisor.json"), "{"); };
    expect(await activate(stateDir)).toBe(process.pid);
    expect(afterIdentityCheck).toBeUndefined();
  });

  it("keeps a recorded crash when heartbeats and a restart are still in flight", async () => {
    const stateDir = await stateDirectory();
    const { abort, running, finish } = await supervisorMidRestart(stateDir, 1);
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.heartbeatAt !== undefined);
    recordSupervisorCrashSync(stateDir, "test crash");
    const crashed = await readSupervisorRecord(stateDir);
    expect(crashed).toMatchObject({ state: "stopped", reason: expect.stringContaining("Supervisor crashed: test crash") });
    // Many heartbeat intervals, then the restart's own state write.
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    await waitFor(async () => (await readFile(path.join(stateDir, "caddy.log"), "utf8")).includes("Caddy restarted"));
    abort.abort();
    await running;
    expect(await readSupervisorRecord(stateDir)).toEqual(crashed);
  });

  it("records an exit it was still examining when a signal stops it", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const caddy = await recordedCaddy(stateDir);
    await stopChild(caddy);
    const { abort, running } = startSupervisor(stateDir, { createController: runningCaddyController, pollMs: 5, abortReason: () => signalReason });
    onLogRead = () => abort.abort();
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason: signalReason, events: [{ pid: caddy.pid, code: null, signal: null }] });
    expect((await readSupervisorRecord(stateDir))!.events).toHaveLength(1);
    expect(await readFile(path.join(stateDir, "caddy.log"), "utf8")).toMatch(new RegExp(`"msg":"supervision stopped".*"exit":\\{.*"pid":${caddy.pid}`));
  });

  it("records the exit of its own Caddy when a signal follows at once", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let controller: ReturnType<ReturnType<typeof fakeController>> | undefined;
    const create = fakeController(stateDir);
    const { abort, running } = startSupervisor(stateDir, { createController: (onStarted) => (controller = create(onStarted)), pollMs: 5, backoffBaseMs: 1, abortReason: () => signalReason });
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid !== undefined);
    const caddy = controller!.children[0]!;
    // Runs right after the supervisor's own exit listener, before any poll can look at the exit.
    caddy.once("exit", () => abort.abort());
    await stopChild(caddy);
    await running;
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record).toMatchObject({ state: "stopped", reason: signalReason });
    expect(record.events).toHaveLength(2);
    expect(record.events[1]).toMatchObject({ pid: caddy.pid, code: null, signal: "SIGKILL", detail: "Caddy was stopped by SIGKILL." });
  });

  it("keeps a supervisor line written during a rotation under a running Caddy", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    await recordedCaddy(stateDir);
    const logPath = path.join(stateDir, "caddy.log");
    await writeFile(logPath, `${"a".repeat(CADDY_LOG_MAX_BYTES)}\n`);
    // An exit or signal callback that logs at the first chance after the copy: were the truncation not part of the same step, it would erase this line.
    let written = false;
    afterLogCopy = () => { logSupervisorLineSync(stateDir, "line during rotation"); written = true; };
    const { abort, running } = startSupervisor(stateDir, { createController: runningCaddyController, pollMs: 5 });
    await waitFor(async () => written && (await stat(logPath)).size < CADDY_LOG_MAX_BYTES);
    abort.abort();
    await running;
    const logged = `${await readFile(`${logPath}.1`, "utf8")}${await readFile(logPath, "utf8")}`;
    expect(logged.match(/"msg":"line during rotation"/g)).toHaveLength(1);
  });
});
