import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { processBirthSignature } from "@devfn/processes";
import { describeSupervisorLauncher, ensureProxySupervisor, proxySupervisionStatus, readSupervisorRecord, runProxySupervisor, type SupervisorController } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function stateDirectory(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devfn-supervision-record-"));
  cleanups.push(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}
const route = { id: "web", instanceId: "fixture", hostname: "web.localhost", targetHost: "127.0.0.1", targetPort: 1, tls: "off", updatedAt: "test" };

describe("supervisor record of its own end", () => {
  it("logs each Caddy process exit and records the signal that stopped the supervisor", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [route] }));
    const abort = new AbortController();
    const children: ReturnType<typeof spawn>[] = [];
    cleanups.push(async () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const createController = (onStarted: (child: ReturnType<typeof spawn>) => void): SupervisorController => ({
      async restartIfStopped() {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        children.push(child);
        onStarted(child);
        const birthSignature = await processBirthSignature(child.pid!);
        await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: child.pid, ...(birthSignature ? { birthSignature } : {}), startedAt: new Date().toISOString() }));
        return { outcome: "started" as const, pid: child.pid! };
      },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    });
    const running = runProxySupervisor(stateDir, { createController, pollMs: 20, backoffBaseMs: 10, abortReason: () => "Supervisor received SIGTERM and stopped.", signal: abort.signal });
    // Registered at once, so a failed wait still stops the supervisor before the fixtures are killed and the directory removed.
    cleanups.push(async () => { abort.abort(); await running; });
    const waitFor = async (check: () => Promise<boolean>) => { const end = Date.now() + 10_000; while (!await check()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((resolve) => setTimeout(resolve, 20)); } };
    await waitFor(async () => children.length === 1 && (await readSupervisorRecord(stateDir))?.state === "watching");
    children[0]!.kill("SIGKILL");
    await waitFor(async () => (await readFile(path.join(stateDir, "caddy.log"), "utf8").catch(() => "")).includes("Caddy process exited"));
    await waitFor(async () => children.length === 2 && (await readSupervisorRecord(stateDir))?.state === "watching");
    abort.abort();
    await running;
    // A Caddy exit is logged as it happens, so stop the fixtures before the state directory is removed.
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise((resolve) => child.once("exit", resolve)); }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const log = await readFile(path.join(stateDir, "caddy.log"), "utf8");
    expect(log).toMatch(/"msg":"Caddy process exited","pid":\d+,"code":null,"signal":"SIGKILL"/);
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason: "Supervisor received SIGTERM and stopped." });
  });

  it("reports a supervisor that died without recording a stop", async () => {
    const stateDir = await stateDirectory();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise((resolve) => child.once("exit", resolve)); } });
    const birthSignature = await processBirthSignature(child.pid!);
    const startedAt = new Date().toISOString();
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: child.pid, birthSignature, startedAt, state: "watching", updatedAt: startedAt, heartbeatAt: startedAt, events: [] }));
    expect((await proxySupervisionStatus(stateDir)).supervisor).toBe("watching");
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const status = await proxySupervisionStatus(stateDir);
    expect(status.supervisor).toBe("not-running");
    expect(status.reason).toMatch(new RegExp(`pid ${child.pid} is gone and recorded no stop.*SIGKILL`));
  });

  it("records an abort that arrives during the restart backoff", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [route] }));
    const abort = new AbortController();
    const running = runProxySupervisor(stateDir, {
      createController: () => ({ async restartIfStopped() { throw new Error("no Caddy"); }, async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); } }),
      pollMs: 20, backoffBaseMs: 60_000, abortReason: () => "Supervisor received SIGTERM and stopped.", signal: abort.signal,
    });
    const end = Date.now() + 10_000;
    while ((await readSupervisorRecord(stateDir))?.state !== "restarting") { if (Date.now() > end) throw new Error("no restart backoff"); await new Promise((resolve) => setTimeout(resolve, 20)); }
    abort.abort();
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason: "Supervisor received SIGTERM and stopped." });
  });

  it("records the launcher ancestry of a supervisor it starts", async () => {
    const stateDir = await stateDirectory();
    const pid = await ensureProxySupervisor(stateDir, { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
    expect(pid).toBeGreaterThan(0);
    cleanups.push(async () => { try { process.kill(pid!, "SIGKILL"); } catch { /* already gone */ } });
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record).toMatchObject({ pid, state: "watching", launcher: { pid: process.pid, cwd: process.cwd() } });
    // ps may be missing on a minimal image; each fact is recorded only when it was read.
    if (record.launcher!.ppid !== undefined) expect(record.launcher!.ppid).toBe(process.ppid);
    if (record.launcher!.pgid !== undefined) expect(record.launcher!.pgid).not.toBe(pid);
    // Only the executable name is kept, never an argument.
    expect(record.launcher!.command).not.toContain("=");
  });

  it("records only the executable name in the launcher command", async () => {
    const original = process.argv;
    process.argv = ["node", "/path/devfn.js", "up", "--token", "hunter2", "--password=abc", "-psecret", "positional"];
    const wrapper = ["node", "/path/wrapper.js", "hunter2"];
    try {
      const launcher = await describeSupervisorLauncher(0);
      expect(launcher.command).toBe("node");
      process.argv = ["node", "test-secret.js", "up"];
      expect((await describeSupervisorLauncher(0)).command).toBe("node");
      process.argv = wrapper;
      expect((await describeSupervisorLauncher(0)).command).toBe("node");
    } finally { process.argv = original; }
  });

  it("reports a vanished supervisor even when a recorded timestamp is malformed", async () => {
    const stateDir = await stateDirectory();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise((resolve) => child.once("exit", resolve)); } });
    const birthSignature = await processBirthSignature(child.pid!);
    const startedAt = new Date().toISOString();
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: child.pid, birthSignature, startedAt, state: "watching", updatedAt: {}, heartbeatAt: 5, events: [] }));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect((await proxySupervisionStatus(stateDir)).reason).toMatch(/last seen unknown/);
  });

  it("records the signal, not the no-routes reason, when a signal arrives while the restart waits for the locks", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [route] }));
    const abort = new AbortController();
    const running = runProxySupervisor(stateDir, {
      createController: () => ({
        async restartIfStopped(options?: { onNoRoutes?: () => Promise<void> }) { abort.abort(); await options?.onNoRoutes?.(); return { outcome: "no-routes" as const }; },
        async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
      }),
      pollMs: 20, backoffBaseMs: 5, abortReason: () => "Supervisor received SIGTERM and stopped.", signal: abort.signal,
    });
    cleanups.push(async () => { abort.abort(); await running; });
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason: "Supervisor received SIGTERM and stopped." });
  });
});
