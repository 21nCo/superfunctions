import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@devfn/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/proxy")>();
  return {
    ...actual,
    CaddyProxyController: class extends actual.CaddyProxyController {
      // The command stub stands in for a Caddy that holds its listeners; the test's own listener answers requests.
      constructor(stateDir: string) { super(stateDir, undefined, undefined, async () => true, async () => true); }
      override async assertActivationReady(): Promise<void> {}
    },
  };
});

import { validateDevFnConfig } from "@devfn/config";
import { allocateEphemeralPort } from "@devfn/ports";
import { CaddyProxyController } from "@devfn/proxy";
import { DevFnOrchestrator, withLocalNames } from "../src/index.js";
import { SERVER, stubbedProxy } from "./proxy-fixture.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

const config = (hostnames: Record<string, Record<string, unknown>> = { app: { target: "app" } }) => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
  processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 20_000 } } },
  profiles: { default: { processes: ["app"], proxy: true } }, hostnames });

/** A stubbed proxy state directory with DevFn's listener ports pointed at a local server, and a second checkout beside the first. */
async function fixture(prefix: string) {
  const server = http.createServer((_request, response) => { response.writeHead(404); response.end(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const ports = { adminPort: await allocateEphemeralPort(), httpPort: (server.address() as net.AddressInfo).port, httpsPort: await allocateEphemeralPort() };
  const original = { admin: process.env.DEVFN_PROXY_ADMIN_PORT, http: process.env.DEVFN_PROXY_HTTP_PORT, https: process.env.DEVFN_PROXY_HTTPS_PORT };
  Object.assign(process.env, { DEVFN_PROXY_ADMIN_PORT: String(ports.adminPort), DEVFN_PROXY_HTTP_PORT: String(ports.httpPort), DEVFN_PROXY_HTTPS_PORT: String(ports.httpsPort) });
  closers.push(async () => {
    for (const [key, value] of [["DEVFN_PROXY_ADMIN_PORT", original.admin], ["DEVFN_PROXY_HTTP_PORT", original.http], ["DEVFN_PROXY_HTTPS_PORT", original.https]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const stub = await stubbedProxy(prefix, ports);
  closers.push(async () => { stub.restore(); await rm(stub.root, { recursive: true, force: true }); });
  const other = await mkdtemp(path.join(tmpdir(), `${prefix}other-`));
  closers.push(async () => { await rm(other, { recursive: true, force: true }); });
  await writeFile(path.join(other, "server.mjs"), SERVER);
  return { ...stub, other };
}

it("serves an exact name for one start, refuses it to another checkout naming the holder, and frees it on down", async () => {
  const { root, stateDir, other } = await fixture("devfn-exact-name-");
  const orchestrator = new DevFnOrchestrator();
  const base = config();
  closers.push(async () => { await orchestrator.down({ config: base, root, stateDir }).catch(() => undefined); });
  closers.push(async () => { await orchestrator.down({ config: base, root: other, stateDir }).catch(() => undefined); });

  const first = await orchestrator.up({ config: base, root, stateDir, localNames: { "": "rhombus" } });
  expect(first.state).toBe("ready");
  expect(first.localNames).toEqual({ app: "rhombus" });
  expect(first.routes).toMatchObject([{ hostname: "rhombus.localhost", holder: path.resolve(root) }]);
  expect(new URL(first.urls.app!).hostname).toBe("rhombus.localhost");
  // Status judges the lifecycle by the names it started with, and reports them.
  expect(await orchestrator.status({ config: base, root, probeRoutes: false })).toMatchObject({ ok: true, state: "ready", names: { app: "rhombus.localhost" } });

  const refused = orchestrator.up({ config: base, root: other, stateDir, localNames: { app: "rhombus.localhost" } });
  await expect(refused).rejects.toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD", details: { hostname: "rhombus.localhost", holder: path.resolve(root) } });
  await expect(refused).rejects.toThrow(`rhombus.localhost is held by the DevFn lifecycle in ${path.resolve(root)}. Free it by running devfn down in ${path.resolve(root)}`);
  expect(await orchestrator.status({ config: base, root: other, probeRoutes: false })).toMatchObject({ state: "stopped" });

  // Without a name the other checkout still gets its unique worktree name.
  const unnamed = await orchestrator.up({ config: base, root: other, stateDir });
  expect(unnamed.routes[0]!.hostname).not.toBe("rhombus.localhost");
  expect(unnamed.routes[0]!.hostname).toMatch(/^app-.+\.localhost$/);
  expect(unnamed.routes[0]!.holder).toBeUndefined();
  expect(unnamed.localNames).toBeUndefined();

  await orchestrator.down({ config: base, root, stateDir });
  // Once the holder stopped, the name can be taken; the start replaces the unnamed lifecycle.
  const second = await orchestrator.up({ config: base, root: other, stateDir, localNames: { "": "rhombus" } });
  expect(second.routes).toMatchObject([{ hostname: "rhombus.localhost", holder: path.resolve(other) }]);
  // A start without the name returns the route to the worktree name.
  const back = await orchestrator.up({ config: base, root: other, stateDir });
  expect(back.routes[0]!.hostname).toBe(unnamed.routes[0]!.hostname);
  expect(back.invocationId).not.toBe(second.invocationId);
}, 90_000);

it("reclaims an exact name whose holder can no longer run", async () => {
  const { root, stateDir } = await fixture("devfn-exact-name-stale-");
  const orchestrator = new DevFnOrchestrator();
  const named = config({ app: { target: "app", name: "rhombus" } });
  closers.push(async () => { await orchestrator.down({ config: named, root, stateDir }).catch(() => undefined); });
  // A route left by a lifecycle with no live registry record, as after a crash or a deleted worktree.
  await new CaddyProxyController(stateDir).upsert([{ id: "gone:app", instanceId: "gone", hostname: "rhombus.localhost", targetHost: "127.0.0.1",
    targetPort: await allocateEphemeralPort(), tls: "off", holder: path.join(tmpdir(), "devfn-exact-name-deleted-worktree") }], "gone");
  const receipt = await orchestrator.up({ config: named, root, stateDir });
  expect(receipt.state).toBe("ready");
  expect(receipt.routes).toMatchObject([{ hostname: "rhombus.localhost", holder: path.resolve(root) }]);
  // A manifest name is not a command-line name.
  expect(receipt.localNames).toBeUndefined();
  expect(await new CaddyProxyController(stateDir).routedInstanceIds()).toEqual([receipt.instanceId]);
}, 60_000);

it("applies command-line names only to local routes of the profile", () => {
  const two = config({ app: { target: "app", hostname: "app-{instance}.localhost" }, api: { target: "app", path: "/api" }, site: { target: "app", domain: "dev.example.test" } });
  expect(withLocalNames(two, "default", { api: "api.rhombus.localhost" }, true).names).toEqual({ api: "api.rhombus" });
  expect(() => withLocalNames(two, "default", { api: "Api" }, true)).toThrow(/lowercase DNS labels/);
  const applied = withLocalNames(two, "default", { app: "rhombus", api: "rhombus" }, true);
  expect(applied.names).toEqual({ app: "rhombus", api: "rhombus" });
  expect(applied.config.hostnames?.app).toEqual({ target: "app", tls: "off", name: "rhombus" });
  expect(applied.config.hostnames?.site).toBe(two.hostnames?.site);
  expect(() => withLocalNames(two, "default", { "": "rhombus" }, true)).toThrow(/one local route; profile default has app, api/);
  expect(() => withLocalNames(two, "default", { site: "rhombus" }, true)).toThrow(/site is not a local route/);
  expect(() => withLocalNames(two, "default", { missing: "rhombus" }, true)).toThrow(/missing is not a local route/);
  // Reading a recorded start skips what the manifest no longer has.
  expect(withLocalNames(two, "default", { missing: "rhombus", app: "rhombus" }, false).names).toEqual({ app: "rhombus" });
  expect(withLocalNames(two, "default", undefined, true).config).toBe(two);
  expect(withLocalNames(config(), "default", { "": "rhombus.localhost" }, true).names).toEqual({ app: "rhombus" });
});
