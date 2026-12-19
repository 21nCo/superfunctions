import { closeSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { processBirthSignature } from "@devfn/processes";
import { CaddyProxyController, CADDY_LOG_MAX_BYTES, proxySupervisionStatus, readSupervisorRecord, RESTART_LIMIT, runProxySupervisor } from "../src/index.js";
import { openCaddyLog } from "../src/supervision.js";

import { route, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

const { stateDirectory, spawnFixture, startSupervisor, fakeController } = supervisionFixture();

describe("Caddy supervision", () => {
  it("restarts a Caddy that exits and records its exit signal", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let controller: ReturnType<ReturnType<typeof fakeController>> | undefined;
    const create = fakeController(stateDir);
    startSupervisor(stateDir, { createController: (onStarted) => (controller = create(onStarted)), pollMs: 20, backoffBaseMs: 10 });
    // No Caddy is recorded at first: the supervisor starts one.
    await waitFor(async () => controller!.children.length === 1 && (await readSupervisorRecord(stateDir))?.state === "watching");
    const first = controller!.children[0]!;
    first.kill("SIGKILL");
    await waitFor(async () => {
      const second = controller!.children[1];
      return second !== undefined && (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid === second.pid;
    });
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record.pid).toBe(process.pid);
    expect(record.events[1]).toMatchObject({ pid: first.pid, code: null, signal: "SIGKILL", restartedPid: controller!.children[1]!.pid });
    expect(record.events[1]!.detail).toContain("SIGKILL");
    const status = await proxySupervisionStatus(stateDir);
    expect(status).toMatchObject({ caddy: "running", pid: controller!.children[1]!.pid, supervisor: "watching", supervisorPid: process.pid, recentRestarts: 2 });
    expect(status.logPath).toBe(path.join(stateDir, "caddy.log"));
    expect(await readFile(status.logPath, "utf8")).toContain("Caddy is down; restarting");
  });

  it("stops restarting after the restart limit so a crash loop stays visible", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let controller: ReturnType<ReturnType<typeof fakeController>> | undefined;
    const create = fakeController(stateDir, "process.exit(3)");
    await runProxySupervisor(stateDir, { createController: (onStarted) => (controller = create(onStarted)), pollMs: 20, backoffBaseMs: 5 });
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record.state).toBe("gave-up");
    expect(record.reason).toContain("crash loop");
    expect(controller!.children).toHaveLength(RESTART_LIMIT);
    // The first event is the missing Caddy; every later one is a fixture exit with its code.
    expect(record.events.slice(1).every((event) => event.code === 3 && event.signal === null)).toBe(true);
    expect(record.events).toHaveLength(RESTART_LIMIT + 1);
    expect(await proxySupervisionStatus(stateDir)).toMatchObject({ caddy: "down", supervisor: "gave-up" });
  });

  it("stops when no routes are left to serve", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, []);
    await runProxySupervisor(stateDir, { createController: fakeController(stateDir, "setInterval(() => {}, 1000)"), pollMs: 20 });
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped" });
    expect(await proxySupervisionStatus(stateDir)).toMatchObject({ caddy: "none", supervisor: "stopped", recentRestarts: 0, exits: [] });
  });

  it("stops without a restart when every route's service has exited", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let calls = 0;
    await runProxySupervisor(stateDir, { createController: () => ({
      async restartIfStopped(options?: { onNoRoutes?: () => Promise<void> }) { calls += 1; await options?.onNoRoutes?.(); return { outcome: "no-routes" as const }; },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    }), pollMs: 20, backoffBaseMs: 5 });
    expect(calls).toBe(1);
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record.state).toBe("stopped");
    expect(record.events).toHaveLength(1);
    expect(record.events[0]!.restartedPid).toBeUndefined();
    expect(await proxySupervisionStatus(stateDir)).toMatchObject({ supervisor: "stopped", recentRestarts: 0 });
  });

  it("does not count a Caddy another command started toward the restart limit", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const abort = new AbortController();
    let calls = 0;
    const running = runProxySupervisor(stateDir, { createController: () => ({
      // Each check finds a Caddy that is already gone again, as if another command started one that exited.
      async restartIfStopped() { calls += 1; if (calls > RESTART_LIMIT + 2) abort.abort(); return { outcome: "running" as const, pid: 999_999 }; },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    }), pollMs: 5, backoffBaseMs: 1, signal: abort.signal });
    await running;
    expect(calls).toBeGreaterThan(RESTART_LIMIT);
    expect((await readSupervisorRecord(stateDir))?.state).not.toBe("gave-up");
  });

  it("records one exit per outage while restarts keep failing", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let calls = 0;
    await runProxySupervisor(stateDir, { createController: () => ({
      async restartIfStopped() { calls += 1; throw new Error("admin port held"); },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    }), pollMs: 5, backoffBaseMs: 1 });
    const record = (await readSupervisorRecord(stateDir))!;
    expect(calls).toBe(RESTART_LIMIT);
    expect(record.state).toBe("gave-up");
    expect(record.events).toHaveLength(1);
    expect(record.events[0]!.error).toContain("admin port held");
  });

  it("records a routing lock it cannot take and keeps supervising", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, []);
    let attempts = 0;
    await runProxySupervisor(stateDir, { createController: () => ({
      async restartIfStopped() { return { outcome: "no-routes" as const }; },
      async whileRoutingLocked<T>(action: () => Promise<T>) {
        if (await readSupervisorRecord(stateDir) && ++attempts === 1) throw new Error("lock timed out");
        return await action();
      },
    }), pollMs: 5 });
    expect(attempts).toBe(2);
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped" });
    expect(await readFile(path.join(stateDir, "caddy.log"), "utf8")).toContain("routing lock unavailable");
  });

  it("returns the record to watching when another command starts Caddy during an outage", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const caddy = spawnFixture();
    let calls = 0;
    startSupervisor(stateDir, { createController: () => ({
      async restartIfStopped() {
        calls += 1;
        // The attempt fails, and meanwhile a foreground command records a live Caddy.
        const birthSignature = await processBirthSignature(caddy.pid!);
        await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature, startedAt: new Date().toISOString() }));
        throw new Error("admin port held");
      },
      async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
    }), pollMs: 10, backoffBaseMs: 1 });
    await waitFor(async () => calls === 1 && (await readSupervisorRecord(stateDir))?.state === "watching");
    const record = (await readSupervisorRecord(stateDir))!;
    expect(record.reason).toBeUndefined();
    expect(record.events.at(-1)?.error).toContain("admin port held");
  });

  it("leaves supervision to a supervisor that already runs", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const other = spawnFixture();
    const birthSignature = await processBirthSignature(other.pid!);
    const startedAt = new Date().toISOString();
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: other.pid, birthSignature, startedAt, state: "watching", updatedAt: startedAt, events: [] }));
    let created = false;
    await runProxySupervisor(stateDir, { createController: (onStarted) => { created = true; return fakeController(stateDir, "")(onStarted); }, pollMs: 20 });
    expect(created).toBe(true);
    expect((await readSupervisorRecord(stateDir))?.pid).toBe(other.pid);
  });

  it("rotates the Caddy log once it passes the size cap", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "caddy.log"), Buffer.alloc(CADDY_LOG_MAX_BYTES + 1, 0x61));
    closeSync(await openCaddyLog(stateDir));
    expect((await stat(path.join(stateDir, "caddy.log.1"))).size).toBe(CADDY_LOG_MAX_BYTES + 1);
    expect((await stat(path.join(stateDir, "caddy.log"))).size).toBe(0);
  });
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function get(port: number, host: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const call = http.request({ hostname: "127.0.0.1", port, path: "/", headers: { Host: host } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    call.on("error", reject);
    call.end();
  });
}

// Real Caddy on its own ports (no fixed admin port), so it runs beside a live DevFn Caddy.
it.skipIf(process.env.DEVFN_REAL_PROXY !== "1")("brings routes back after Caddy is killed, without another devfn up", async () => {
  const stateDir = await stateDirectory();
  const ports = new Set<number>();
  while (ports.size < 3) ports.add(await freePort());
  const [adminPort, httpPort, httpsPort] = [...ports];
  const saved = { admin: process.env.DEVFN_PROXY_ADMIN_PORT, http: process.env.DEVFN_PROXY_HTTP_PORT, https: process.env.DEVFN_PROXY_HTTPS_PORT, poll: process.env.DEVFN_PROXY_SUPERVISOR_POLL_MS };
  Object.assign(process.env, { DEVFN_PROXY_ADMIN_PORT: String(adminPort), DEVFN_PROXY_HTTP_PORT: String(httpPort), DEVFN_PROXY_HTTPS_PORT: String(httpsPort), DEVFN_PROXY_SUPERVISOR_POLL_MS: "100" });
  const target = http.createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = (target.address() as net.AddressInfo).port;
  const main = fileURLToPath(new URL("../src/supervisor-main.ts", import.meta.url));
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { supervise: true, supervisorCommand: { command: process.execPath, args: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href, main] } });
  const ownerPid = async () => (JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")) as { pid: number }).pid;
  try {
    const routes = await proxy.upsert([{ id: "web", instanceId: "fixture", hostname: "web.localhost", targetHost: "127.0.0.1", targetPort, tls: "off" }]);
    expect(await get(httpPort!, "web.localhost")).toBe(200);
    await waitFor(async () => (await proxySupervisionStatus(stateDir)).supervisor === "watching" && (await proxySupervisionStatus(stateDir)).supervisorPid !== undefined);
    expect((await readSupervisorRecord(stateDir))?.launcher).toMatchObject({ pid: process.pid });
    const first = await ownerPid();
    process.kill(-first, "SIGKILL");
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.some((event) => event.restartedPid !== undefined) === true, 30_000);
    expect(await proxy.instanceRoutesLive("fixture", routes)).toBe(true);
    expect(await get(httpPort!, "web.localhost")).toBe(200);
    const status = await proxySupervisionStatus(stateDir);
    expect(status).toMatchObject({ caddy: "running", supervisor: "watching", recentRestarts: 1 });
    expect(status.exits.at(-1)).toMatchObject({ pid: first, restartedPid: await ownerPid() });
  } finally {
    const record = await readSupervisorRecord(stateDir);
    if (record) try { process.kill(record.pid, "SIGTERM"); } catch { /* stopped */ }
    if (record) await waitFor(async () => { try { process.kill(record.pid, 0); return false; } catch { return true; } }).catch(() => undefined);
    try { process.kill(-await ownerPid(), "SIGTERM"); } catch { /* stopped */ }
    await waitFor(async () => await new Promise<boolean>((resolve) => { const socket = net.connect(adminPort!, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve(false); }); socket.once("error", () => resolve(true)); })).catch(() => undefined);
    await new Promise<void>((resolve) => target.close(() => resolve()));
    for (const [key, value] of [["DEVFN_PROXY_ADMIN_PORT", saved.admin], ["DEVFN_PROXY_HTTP_PORT", saved.http], ["DEVFN_PROXY_HTTPS_PORT", saved.https], ["DEVFN_PROXY_SUPERVISOR_POLL_MS", saved.poll]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}, 60_000);
