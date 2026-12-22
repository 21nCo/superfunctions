import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { matchesProcessIdentity, processBirthSignature } from "@devfn/processes";
import { CADDY_LOG_MAX_BYTES, ensureProxySupervisor, readSupervisorRecord } from "../src/index.js";
import { logSupervisorLineSync, recordSupervisorCrashSync } from "../src/supervision.js";

import { route, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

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

const { cleanups, stateDirectory, spawnFixture, startSupervisor } = supervisionFixture();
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

  it("keeps every supervisor line written while the log rotates under a running Caddy", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const caddy = spawnFixture();
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature: await processBirthSignature(caddy.pid!), startedAt: new Date().toISOString() }));
    const logPath = path.join(stateDir, "caddy.log");
    await writeFile(logPath, `${"a".repeat(CADDY_LOG_MAX_BYTES)}\n`);
    // Exit and signal callbacks log from the event loop, so write on every turn of it until the rotation is over.
    let written = 0;
    let writing = true;
    const write = (): void => {
      if (!writing) return;
      logSupervisorLineSync(stateDir, "test line", { line: written++ });
      setImmediate(write);
    };
    write();
    try {
      startSupervisor(stateDir, {
        createController: () => ({ async restartIfStopped() { throw new Error("Caddy is running"); }, async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); } }),
        pollMs: 5,
      });
      await waitFor(async () => (await stat(`${logPath}.1`).catch(() => undefined)) !== undefined && (await stat(logPath)).size < CADDY_LOG_MAX_BYTES);
    } finally { writing = false; }
    const logged = `${await readFile(`${logPath}.1`, "utf8")}${await readFile(logPath, "utf8")}`;
    const lines = [...logged.matchAll(/"msg":"test line","line":(\d+)/g)].map((match) => Number(match[1]));
    expect(lines).toEqual(Array.from({ length: written }, (_, index) => index));
  });
});
