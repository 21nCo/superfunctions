import { readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const listeners = vi.hoisted(() => ({ accepting: true }));
vi.mock("@devfn/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/proxy")>();
  return {
    ...actual,
    CaddyProxyController: class extends actual.CaddyProxyController {
      // The command stub stands in for a Caddy that holds its listeners; the test's own listener answers requests.
      constructor(stateDir: string) { super(stateDir, undefined, undefined, async () => listeners.accepting, async () => listeners.accepting); }
      override async assertActivationReady(): Promise<void> {}
    },
  };
});

import { validateDevFnConfig } from "@devfn/config";
import { allocateEphemeralPort } from "@devfn/ports";
import { CaddyProxyController } from "@devfn/proxy";
import { DevFnError, DevFnOrchestrator } from "../src/index.js";
import { stubbedProxy } from "./proxy-fixture.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

type Seen = { host?: string; url?: string };
/** DevFn's proxy listener as the test controls it: `answer` is the status each request gets, or "hang". */
async function fakeProxy(): Promise<{ port: number; seen: Seen[]; answer: { value: number | "hang" }; afterAnswer: { run?: () => void } }> {
  const seen: Seen[] = [];
  const answer: { value: number | "hang" } = { value: 404 };
  const afterAnswer: { run?: () => void } = {};
  const server = http.createServer((request, response) => {
    seen.push({ host: request.headers.host, url: request.url });
    if (answer.value === "hang") return;
    response.writeHead(answer.value); response.end();
    afterAnswer.run?.();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return { port: (server.address() as net.AddressInfo).port, seen, answer, afterAnswer };
}

const config = (health?: Record<string, unknown>) => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
  processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 20_000 } } },
  profiles: { default: { processes: ["app"], proxy: true } }, hostnames: { app: { target: "app", ...(health ? { health } : {}) } } });

async function fixture(prefix: string) {
  const adminPort = await allocateEphemeralPort();
  const proxy = await fakeProxy();
  const ports = { adminPort, httpPort: proxy.port, httpsPort: await allocateEphemeralPort() };
  // A running Caddy's recorded ports must equal what the environment requests.
  const original = { admin: process.env.DEVFN_PROXY_ADMIN_PORT, http: process.env.DEVFN_PROXY_HTTP_PORT, https: process.env.DEVFN_PROXY_HTTPS_PORT };
  Object.assign(process.env, { DEVFN_PROXY_ADMIN_PORT: String(ports.adminPort), DEVFN_PROXY_HTTP_PORT: String(ports.httpPort), DEVFN_PROXY_HTTPS_PORT: String(ports.httpsPort) });
  closers.push(async () => {
    for (const [key, value] of [["DEVFN_PROXY_ADMIN_PORT", original.admin], ["DEVFN_PROXY_HTTP_PORT", original.http], ["DEVFN_PROXY_HTTPS_PORT", original.https]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const stub = await stubbedProxy(prefix, ports);
  closers.push(async () => { stub.restore(); await rm(stub.root, { recursive: true, force: true }); });
  return { ...stub, proxy };
}

it("waits for the route check through the proxy before ready, even though the upstream is healthy", async () => {
  const { root, stateDir, proxy } = await fixture("devfn-route-health-ready-");
  const orchestrator = new DevFnOrchestrator();
  const checked = config({ path: "/ready", timeoutMs: 15_000 });
  closers.push(async () => { await orchestrator.down({ config: checked, root, stateDir }).catch(() => undefined); });
  // The route is installed once the first probe was answered with a failure.
  proxy.answer.value = 503;
  proxy.afterAnswer.run = () => { proxy.answer.value = 200; proxy.afterAnswer.run = undefined; };
  const receipt = await orchestrator.up({ config: checked, root, stateDir });
  // The process answered its own health check at once; only the proxy's answer ended the wait.
  expect(proxy.answer.value).toBe(200);
  expect(proxy.seen.length).toBeGreaterThan(1);
  expect(new Set(proxy.seen.map((item) => item.url))).toEqual(new Set(["/ready"]));
  expect(proxy.seen[0]?.host).toBe(`${new URL(Object.values(receipt.urls)[0]!).hostname}:${proxy.port}`);
  const status = await orchestrator.status({ config: checked, root });
  expect(status).toMatchObject({ ok: true, state: "ready", routes: [{ name: "app", health: "healthy", hostname: new URL(Object.values(receipt.urls)[0]!).hostname }] });
}, 60_000);

it("fails startup with the failed route named, rolls this attempt back and keeps unrelated routes", async () => {
  const { root, stateDir, proxy } = await fixture("devfn-route-health-timeout-");
  const orchestrator = new DevFnOrchestrator();
  const checked = config({ timeoutMs: 1_000 });
  closers.push(async () => { await orchestrator.down({ config: checked, root, stateDir }).catch(() => undefined); });
  // Another instance's route that must survive the failed attempt.
  await new CaddyProxyController(stateDir).upsert([{ id: "other:app", instanceId: "other", hostname: "other-fixture.localhost", targetHost: "127.0.0.1", targetPort: await allocateEphemeralPort(), tls: "off" }], "other");
  proxy.answer.value = 404;
  const failure = await orchestrator.up({ config: checked, root, stateDir }).then(() => undefined, (error: unknown) => error as DevFnError);
  expect(failure).toBeInstanceOf(DevFnError);
  expect(failure).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_ROUTE_UNHEALTHY" } });
  expect(failure?.message).toMatch(/Route app \(.+\.localhost\) did not become healthy: Expected HTTP 200 but the route answered 404/);
  const committed = JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8")) as { routes: Array<{ instanceId: string }> };
  expect(committed.routes.map((route) => route.instanceId)).toEqual(["other"]);
  expect(await orchestrator.status({ config: checked, root })).toMatchObject({ ok: false, state: "failed" });
}, 60_000);

it("shows a route that degrades after startup as unhealthy while its process keeps running, and reports unchecked routes as such", async () => {
  const { root, stateDir, proxy } = await fixture("devfn-route-health-status-");
  const orchestrator = new DevFnOrchestrator();
  const checked = config({ timeoutMs: 5_000 });
  const unchecked = config();
  closers.push(async () => { await orchestrator.down({ config: checked, root, stateDir }).catch(() => undefined); });
  proxy.answer.value = 200;
  await orchestrator.up({ config: unchecked, root, stateDir });
  expect(await orchestrator.status({ config: unchecked, root })).toMatchObject({ ok: true, state: "ready", routes: [{ name: "app", health: "not-configured", message: "No route check is configured." }] });
  await orchestrator.up({ config: checked, root, stateDir, replace: true });
  proxy.answer.value = 500;
  const degraded = await orchestrator.status({ config: checked, root });
  expect(degraded).toMatchObject({ ok: false, state: "degraded", processes: [{ name: "app", state: "running" }],
    routes: [{ name: "app", health: "unhealthy", state: "unexpected-status", status: 500 }] });
  expect(Object.keys((degraded as { urls: object }).urls)).toEqual(["app"]);
  // A running lifecycle whose checked route fails is replaced by up, not reported as already running.
  // The route recovers once the failing probe was answered, so the replacement is what becomes ready.
  const before = (await orchestrator.status({ config: checked, root, probeRoutes: false }) as { instanceId: string }).instanceId;
  proxy.afterAnswer.run = () => { proxy.answer.value = 200; proxy.afterAnswer.run = undefined; };
  const replacement = await orchestrator.up({ config: checked, root, stateDir, replace: true });
  expect(replacement).toMatchObject({ state: "ready", instanceId: before });
  expect(proxy.answer.value).toBe(200);
  proxy.answer.value = "hang";
  expect(await orchestrator.status({ config: checked, root })).toMatchObject({ routes: [{ health: "unhealthy", state: "timeout" }] });
}, 90_000);
