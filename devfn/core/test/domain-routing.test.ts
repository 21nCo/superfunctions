import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

import { ProcessSupervisor, processBirthSignature } from "@devfn/processes";
import { CaddyProxyController, proxyListenerPorts, registerDomain } from "@devfn/proxy";
import { validateDevFnConfig } from "@devfn/config";
import { requestedProxySettings, allocateEphemeralPort, bindProbe, connectionRefused, FilePortRegistry, isPortAvailable, withFileLock, withRoutingLock } from "@devfn/ports";
import { DevFnOrchestrator, domainAliases, readReceipt, resolveAllocationUrls, resolveInstanceIdentity, resolveLocalHostname } from "../src/index.js";
import { caddyAdminLockPath } from "../../test-support/shared-locks.mjs";

const execFileAsync = promisify(execFile);

const { adminPort } = requestedProxySettings();
const withCaddyAdminPort = async <T>(action: () => Promise<T>): Promise<T> =>
  await withFileLock(caddyAdminLockPath(), action, { timeoutMs: 120_000 });

// These fixtures stand in for DevFn's Caddy on its fixed listener ports. A
// host process already listening there makes them inapplicable on that host;
// they are reported skipped, never passed.
const foreignProxyListenerNote = async (): Promise<string | undefined> => {
  for (const port of Object.values(proxyListenerPorts())) {
    if (!await connectionRefused(port)) return `Another process already listens on DevFn Caddy port ${port}.`;
  }
  return undefined;
};

// Linux CI has no Caddy and cannot bind 80/443 unprivileged. Fixtures whose
// contract is not the physical listener preflight replace it; the proxy
// suites and the replacement fixtures below cover that preflight itself.
const withoutPhysicalProxyPreflight = async <T>(action: () => Promise<T>): Promise<T> => {
  const preflight = vi.spyOn(CaddyProxyController.prototype, "assertActivationReady").mockResolvedValue(undefined);
  const available = vi.spyOn(CaddyProxyController.prototype, "available").mockResolvedValue(false);
  try { return await action(); } finally { preflight.mockRestore(); available.mockRestore(); }
};

// Fixture scripts name their files relative to themselves rather than
// embedding paths or bodies in generated source.
const serverScript = "import { readFileSync } from 'node:fs'; import { createServer } from 'node:http'; const body = readFileSync(new URL('body.txt', import.meta.url), 'utf8'); createServer((_request, response) => response.end(body)).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n";

/** A one-process manifest whose server answers body over HTTP; the caller removes root. */
async function processFixture(prefix: string, options: { body?: string; script?: string; timeoutMs?: number; proxy?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"],
      health: { type: "http", port: "app", timeoutMs: options.timeoutMs ?? 5000 } } },
    profiles: { default: { processes: ["app"], ...(options.proxy === undefined ? {} : { proxy: options.proxy }) } } });
  await writeFile(path.join(root, "body.txt"), options.body ?? "ready");
  await writeFile(path.join(root, "server.mjs"), options.script ?? serverScript);
  return { root, stateDir: path.join(root, "state"), config, orchestrator: new DevFnOrchestrator() };
}

/** Poll for a file a fixture process writes, failing after a bounded wait. */
async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await access(file).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${file} was not written.`);
}

// A sibling operation that waits on a lock held across slow work would stall
// until that work is released, so this bound is never reached by a correct
// run, however loaded the host.
const SIBLING_BOUND_MS = 20_000;
const settledWithin = async (operation: Promise<unknown>): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([operation.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), SIBLING_BOUND_MS); })]); }
  finally { clearTimeout(timer); }
};

it("protects Caddy listener ports for selected proxy routes while preserving no-proxy v0.1 ports", async () => await withCaddyAdminPort(async () => await withoutPhysicalProxyPreflight(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-listener-reservation-"));
  const { httpPort, httpsPort } = proxyListenerPorts();
  const freePreferred = await allocateEphemeralPort();
  try {
    for (const [name, preferred, exact, protocol, proxy] of ([
      ["exact", httpsPort, true, "tcp", true],
      ["preferred", httpPort, false, "tcp", true],
      ["no-proxy-exact", httpsPort, true, "udp", false],
      ["no-proxy-preferred", freePreferred, false, "tcp", false],
    ] as const).filter((item) => item[4] || process.platform === "darwin")) {
      const stateDir = path.join(root, name);
      const started = path.join(root, `${name}.started`);
      const config = validateDevFnConfig({ version: 1, project: { id: name },
        ports: { app: { preferred, exact, protocol } },
        processes: { app: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], 'started'); process.exit(7)", started], ports: ["app"] } },
        profiles: { default: { processes: ["app"], proxy } },
        ...(proxy ? { hostnames: { app: { target: "app" } } } : {}) });
      await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toMatchObject({
        code: proxy && exact ? "DEVFN_PORT_CONFLICT" : "DEVFN_START_FAILED",
        ...(proxy && exact ? { message: expect.stringContaining("change the service's exact port") } : {}),
      });
      if (proxy && exact) {
        await expect(access(started)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(access(path.join(stateDir, "registry.json"))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const registry = JSON.parse(await readFile(path.join(stateDir, "registry.json"), "utf8")) as {
          allocations: Array<{ port: number; protocol: string }>; invocations: Array<{ state: string; proxyListenerPorts?: number[] }> };
        expect(registry.allocations).toHaveLength(1);
        expect(registry.allocations[0].port === preferred).toBe(!proxy);
        expect(registry.allocations[0].protocol).toBe(protocol);
        if (proxy) {
          expect(registry.invocations[0]).toMatchObject({ state: "failed", proxyListenerPorts: [httpPort, httpsPort] });
          const laterSibling = new FilePortRegistry(path.join(stateDir, "registry.json"), undefined, async () => true).reserve({ projectId: name, instanceId: "later-sibling", invocationId: "later-sibling", profile: "default",
            requests: [{ name: "listener", spec: { preferred: httpPort, exact: true } }] });
          // The failed start's claim ends only when no listener provably
          // remains on its ports: a host process already listening there, or
          // a privileged UDP bind this user is denied (Linux 80/443), keeps it.
          const absenceUnprovable = Boolean(await foreignProxyListenerNote()) || !await isPortAvailable(adminPort, "tcp", "127.0.0.1") ||
            (await Promise.all([httpPort, httpsPort].map((port) => bindProbe(port, "udp", "127.0.0.1")))).some((probe) => probe === "denied");
          if (absenceUnprovable) {
            await expect(laterSibling).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
          } else expect((await laterSibling)[0].port).toBe(httpPort);
        }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
})), 150_000);

it("retires a proven abandoned proxy claim before first-start exact-port preflight", async ({ skip }) => await withCaddyAdminPort(async () => {
  // The fixture serves the live owner's admin configuration on the fixture's admin port.
  if (!await isPortAvailable(adminPort, "tcp", "127.0.0.1")) skip(`127.0.0.1:${adminPort} is in use, so the owner's admin configuration cannot be served on this host.`);
  const root = await mkdtemp(path.join(tmpdir(), "devfn-preflight-abandoned-"));
  const stateDir = path.join(root, "state");
  const port = await allocateEphemeralPort();
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const started = path.join(root, "started");
  // The live owner's admin configuration is the evidence that it no longer
  // listens on the claimed port.
  const admin = http.createServer((_request, response) => response.end(JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` } })));
  try {
    await new Promise<void>((resolve, reject) => admin.once("error", reject).listen(adminPort, "127.0.0.1", resolve));
    await registry.reserve({ projectId: "old", instanceId: "abandoned", invocationId: "old", profile: "default", requests: [], proxyListenerPorts: [port] });
    const state = await registry.read();
    state.invocations[0].updatedAt = "2020-01-01T00:00:00.000Z";
    await writeFile(registry.filePath, JSON.stringify(state));
    const birthSignature = await processBirthSignature(process.pid);
    expect(birthSignature).toBeTruthy();
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() }));
    const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: { preferred: port, exact: true } },
      processes: { app: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], 'started'); process.exit(7)", started], ports: ["app"] } },
      profiles: { default: { processes: ["app"], proxy: false } } });
    await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED" });
    await expect(access(started)).resolves.toBeUndefined();
    expect((await registry.read()).invocations[0]).toMatchObject({ state: "failed", errorCode: "DEVFN_INTERRUPTED" });
  } finally {
    if (admin.listening) await new Promise<void>((resolve) => admin.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}), 150_000);

it("keeps a ready process and its lease when a changed exact port is externally bound", async () => {
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-preflight-bound-", { proxy: false });
  const external = net.createServer();
  try {
    const first = await orchestrator.up({ config: original, root, stateDir });
    await new Promise<void>((resolve, reject) => external.once("error", reject).listen(0, "127.0.0.1", resolve));
    const port = (external.address() as net.AddressInfo).port;
    const replacement = validateDevFnConfig({ ...original, ports: { app: { preferred: port, exact: true } } });
    const registryBefore = (await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations;
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
    expect((await readReceipt(original, root, first.instanceId))?.state).toBe("ready");
    expect((await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations).toEqual(registryBefore);
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    await new Promise<void>((resolve) => external.close(() => resolve()));
    const assertAvailable = FilePortRegistry.prototype.assertReplacementAvailable;
    FilePortRegistry.prototype.assertReplacementAvailable = async function (ports, exceptInstanceId, requests, checkRoutes) {
      await assertAvailable.call(this, ports, exceptInstanceId, requests, checkRoutes);
      await new Promise<void>((resolve, reject) => external.once("error", reject).listen(port, "127.0.0.1", resolve));
    };
    try {
      // An unrelated process wins the port after the read-only preflight.
      // Reservation still happens before the old ready process is stopped.
      await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
      expect((await readReceipt(original, root, first.instanceId))?.state).toBe("ready");
      expect((await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations).toEqual(registryBefore);
      expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    } finally { FilePortRegistry.prototype.assertReplacementAvailable = assertAvailable; }
  } finally {
    if (external.listening) await new Promise<void>((resolve) => external.close(() => resolve()));
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("serializes sibling lease and route ownership checks with a replacement decision", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-routing-coordination-"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const proxy = new CaddyProxyController(stateDir);
  const port = await allocateEphemeralPort();
  let release!: () => void;
  let entered!: () => void;
  const enteredLock = new Promise<void>((resolve) => { entered = resolve; });
  const releaseLock = new Promise<void>((resolve) => { release = resolve; });
  const held = withRoutingLock(stateDir, async () => { entered(); await releaseLock; });
  try {
    await enteredLock;
    let reserved = false;
    let published = false;
    const lease = registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [{ name: "api", spec: { preferred: port, exact: true } }] }).then(() => { reserved = true; });
    const route = proxy.assertRouteOwnershipAvailable([{ id: "sibling", instanceId: "sibling", hostname: "sibling.localhost",
      targetHost: "127.0.0.1", targetPort: port, tls: "off" }], "sibling").then(() => { published = true; });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(reserved).toBe(false);
    expect(published).toBe(false);
    release();
    await Promise.all([held, lease, route]);
    expect(reserved).toBe(true);
    expect(published).toBe(true);
  } finally { release(); await held; await rm(stateDir, { recursive: true, force: true }); }
});

it("keeps a ready v0.1 process and sibling routes when proxy replacement selects its exact listener port", async () => {
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-preteardown-listener-", { proxy: false });
  try {
    const first = await orchestrator.up({ config: original, root, stateDir });
    const routeFile = path.join(stateDir, "proxy-routes.json");
    const siblingRoutes = JSON.stringify({ version: 1, routes: [{ id: "sibling", instanceId: "sibling", hostname: "sibling.localhost",
      targetHost: "127.0.0.1", targetPort: first.allocations[0].port, tls: "off", updatedAt: new Date().toISOString() }] });
    await writeFile(routeFile, siblingRoutes);
    const registryBefore = await readFile(path.join(stateDir, "registry.json"), "utf8");
    const replacement = validateDevFnConfig({ version: 1, project: { id: "fixture" },
      ports: { app: { preferred: proxyListenerPorts().httpsPort, exact: true } },
      processes: original.processes, profiles: { default: { processes: ["app"], proxy: true } },
      hostnames: { app: { target: "app", hostname: "fixture.localhost" } } });
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({
      code: "DEVFN_PORT_CONFLICT", message: expect.stringContaining("change the service's exact port"),
    });
    expect((await readReceipt(original, root, first.instanceId))?.invocationId).toBe(first.invocationId);
    expect(await readFile(path.join(stateDir, "registry.json"), "utf8")).toBe(registryBefore);
    expect(await readFile(routeFile, "utf8")).toBe(siblingRoutes);
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/health`).then((response) => response.text())).toBe("ready");
  } finally {
    await rm(path.join(stateDir, "proxy-routes.pending.json"), { force: true });
    await rm(path.join(stateDir, "proxy-routes.json"), { force: true });
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps a ready service when replacement selects a sibling proxy listener or hostname", async () => {
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-preteardown-sibling-", { proxy: false });
  try {
    const first = await orchestrator.up({ config: original, root, stateDir });
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const siblingPort = proxyListenerPorts().httpPort;
    await registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [], proxyListenerPorts: [siblingPort] });
    const routeFile = path.join(stateDir, "proxy-routes.json");
    const claimedHostname = resolveLocalHostname("claimed.localhost", "app", "fixture", first.instanceId);
    const siblingRoutes = JSON.stringify({ version: 1, routes: [{ id: "sibling", instanceId: "sibling", hostname: claimedHostname,
      targetHost: "127.0.0.1", targetPort: first.allocations[0].port, tls: "off", updatedAt: new Date().toISOString() }] });
    await writeFile(routeFile, siblingRoutes);
    const exact = validateDevFnConfig({ ...original, ports: { app: { preferred: siblingPort, exact: true } } });
    await expect(orchestrator.up({ config: exact, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
    const leasedPort = await allocateEphemeralPort();
    await registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling-lease", profile: "default",
      requests: [{ name: "api", spec: { preferred: leasedPort, exact: true } }] });
    const withSiblingLease = await registry.read();
    const leasedExact = validateDevFnConfig({ ...original, ports: { app: { preferred: leasedPort, exact: true } } });
    await expect(orchestrator.up({ config: leasedExact, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
    const route = validateDevFnConfig({ ...original, profiles: { default: { processes: ["app"], proxy: true } },
      hostnames: { app: { target: "app", hostname: "claimed.localhost" } } });
    await expect(orchestrator.up({ config: route, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
    await rm(routeFile);
    const pendingFile = path.join(stateDir, "proxy-routes.pending.json");
    await writeFile(pendingFile, siblingRoutes);
    await expect(orchestrator.up({ config: route, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
    expect((await readReceipt(original, root, first.instanceId))?.invocationId).toBe(first.invocationId);
    expect((await readReceipt(original, root, first.instanceId))?.state).toBe("ready");
    expect((await registry.read()).allocations).toEqual(withSiblingLease.allocations);
    expect((await registry.read()).invocations).toEqual(withSiblingLease.invocations);
    expect(await readFile(pendingFile, "utf8")).toBe(siblingRoutes);
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/health`).then((response) => response.text())).toBe("ready");
  } finally {
    await rm(path.join(stateDir, "proxy-routes.pending.json"), { force: true });
    await rm(path.join(stateDir, "proxy-routes.json"), { force: true });
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("rejects an occupied Caddy listener before stopping a ready replacement", async ({ skip }) => await withCaddyAdminPort(async () => {
  const held = await foreignProxyListenerNote();
  if (held) skip(held);
  const root = await mkdtemp(path.join(tmpdir(), "devfn-proxy-physical-preflight-"));
  const stateDir = path.join(root, "state");
  const orchestrator = new DevFnOrchestrator();
  const listener = net.createServer((socket) => socket.destroy());
  const toolsDir = path.join(root, "tools");
  const originalPath = process.env.PATH;
  const original = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"],
      health: { type: "http", port: "app", timeoutMs: 20_000 } } }, profiles: { default: { processes: ["app"], proxy: false } } });
  try {
    // A command stub keeps the preflight order independent of an installed
    // Caddy, so Linux CI exercises the same physical checks.
    await mkdir(toolsDir);
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\ncase \"$1\" in version|validate) exit 0;; esac\nexit 1\n", { mode: 0o700 });
    process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
    await writeFile(path.join(root, "server.mjs"),
      "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n");
    const first = await orchestrator.up({ config: original, root, stateDir });
    const replacement = validateDevFnConfig({ ...original, profiles: { default: { processes: ["app"], proxy: true } },
      hostnames: { app: { target: "app" } } });
    // An unprivileged Linux test cannot occupy port 80 itself.
    if (await isPortAvailable(proxyListenerPorts().httpPort)) {
      await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(proxyListenerPorts().httpPort, "127.0.0.1", resolve));
      await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
      expect((await readReceipt(original, root, first.instanceId))?.state).toBe("ready");
      expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(adminPort, "127.0.0.1", resolve));
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const unavailable = vi.spyOn(CaddyProxyController.prototype, "available").mockResolvedValue(false);
    try {
      await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_UNAVAILABLE" });
      expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    } finally { unavailable.mockRestore(); }
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nif [ \"$1\" = validate ]; then exit 1; fi\nexit 0\n", { mode: 0o700 });
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}), 150_000);

it("preserves a ready replacement target when Caddy starts failing after validation", async ({ skip }) => await withCaddyAdminPort(async () => {
  const held = await foreignProxyListenerNote();
  if (held) skip(held);
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-late-caddy-failure-", { proxy: false });
  const toolsDir = path.join(root, "tools");
  const originalPath = process.env.PATH;
  try {
    const first = await orchestrator.up({ config: original, root, stateDir });
    const before = await new FilePortRegistry(path.join(stateDir, "registry.json")).read();
    const siblingRoutes = { version: 1, routes: [{ id: "sibling", instanceId: "sibling", hostname: "sibling.localhost",
      targetHost: "127.0.0.1", targetPort: first.allocations[0].port, tls: "off", updatedAt: new Date().toISOString() }] };
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify(siblingRoutes));
    await mkdir(toolsDir);
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\ncase \"$1\" in version|validate) exit 0;; run|reload) exit 1;; esac\nexit 1\n", { mode: 0o700 });
    process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
    const replacement = validateDevFnConfig({ ...original, profiles: { default: { processes: ["app"], proxy: true } },
      hostnames: { app: { target: "app" } } });
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
    expect((await readReceipt(original, root, first.instanceId))?.invocationId).toBe(first.invocationId);
    expect((await readReceipt(original, root, first.instanceId))?.state).toBe("ready");
    const after = await new FilePortRegistry(path.join(stateDir, "registry.json")).read();
    expect(after.allocations.filter((allocation) => allocation.invocationId === first.invocationId)).toEqual(before.allocations);
    expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8"))).toEqual(siblingRoutes);
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    await expect(orchestrator.up({ config: original, root, stateDir })).resolves.toMatchObject({ alreadyRunning: true });
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    await rm(path.join(stateDir, "proxy-routes.json"), { force: true });
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}), 150_000);

it("releases prior and replacement leases when a replacement with a changed exact port fails after teardown", async () => {
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-port-replacement-failure-", { body: "old", timeoutMs: 3000 });
  try {
    await writeFile(path.join(root, "failed.mjs"), "process.exit(1);\n");
    const first = await orchestrator.up({ config: original, root, stateDir });
    const nextPort = await allocateEphemeralPort();
    const replacement = validateDevFnConfig({ ...original, ports: { app: { preferred: nextPort, exact: true } },
      processes: { app: { ...original.processes!.app, command: [process.execPath, "failed.mjs"] } } });
    await expect(orchestrator.up({ config: replacement, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_START_FAILED",
      details: { priorInvocationId: first.invocationId, priorStopped: true } });
    await expect(fetch(`http://127.0.0.1:${first.allocations[0].port}/`)).rejects.toThrow();
    expect((await readReceipt(original, root, first.instanceId))?.state).toBe("failed");
    expect((await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations.filter((lease) => lease.state === "active" || lease.state === "planned")).toEqual([]);
    const retried = await orchestrator.up({ config: original, root, stateDir });
    expect(await fetch(`http://127.0.0.1:${retried.allocations[0].port}/`).then((response) => response.text())).toBe("old");
  } finally {
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps the prior receipt and leases when its teardown reports failure", async () => {
  const { root, stateDir, orchestrator, config } = await processFixture("devfn-stop-failure-", { body: "old", timeoutMs: 3000 });
  const stop = ProcessSupervisor.prototype.stop;
  try {
    const first = await orchestrator.up({ config, root, stateDir });
    let injected = false;
    ProcessSupervisor.prototype.stop = async function (managed, timeoutMs) {
      if (!injected && managed.pid === first.processes[0].pid) { injected = true; throw new Error("injected stop failure"); }
      await stop.call(this, managed, timeoutMs);
    };
    await expect(orchestrator.up({ config, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID",
      details: { priorInvocationId: first.invocationId, priorStopped: false } });
    // Nothing was started; the unstopped prior lifecycle stays owned and visible.
    expect((await readReceipt(config, root, first.instanceId))).toMatchObject({ invocationId: first.invocationId, state: "degraded" });
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("old");
    const registry = await new FilePortRegistry(path.join(stateDir, "registry.json")).read();
    expect(registry.allocations.filter((lease) => lease.state === "active" || lease.state === "planned").map((lease) => lease.invocationId)).toEqual([first.invocationId]);
    expect((await orchestrator.down({ config, root, stateDir })).state).toBe("stopped");
    expect((await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations.filter((lease) => lease.state === "active")).toEqual([]);
  } finally {
    ProcessSupervisor.prototype.stop = stop;
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("recovers a replacement interrupted after the prior lifecycle stopped", async () => {
  const { root, stateDir, orchestrator, config } = await processFixture("devfn-interrupted-replacement-", { body: "old", timeoutMs: 3000 });
  try {
    const first = await orchestrator.up({ config, root, stateDir });
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    await registry.reserve({ projectId: "fixture", instanceId: first.instanceId, invocationId: "pending-replacement", profile: "default",
      replacingInvocationId: first.invocationId, requests: [{ name: "app", spec: { preferred: first.allocations[0].port, exact: true } }] });
    await registry.updateInvocation("pending-replacement", { state: "starting" });
    await new ProcessSupervisor().stop(first.processes[0]);
    const recovered = await orchestrator.up({ config, root, stateDir, replace: true });
    expect(recovered.allocations[0].port).toBe(first.allocations[0].port);
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("old");
    const state = await registry.read();
    expect(state.allocations.find((lease) => lease.invocationId === "pending-replacement")?.state).toBe("released");
    expect(state.allocations.filter((lease) => lease.state === "active").map((lease) => lease.invocationId)).toEqual([recovered.invocationId]);
  } finally {
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps replacement ports leased through sibling reconciliation while replacement waits", async () => {
  const { root, stateDir, orchestrator, config: original } = await processFixture("devfn-reconcile-replacement-", { body: "old" });
  const marker = path.join(root, "replacement-started");
  try {
    await writeFile(path.join(root, "failed.mjs"), "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('replacement-started', import.meta.url), 'started'); setTimeout(() => process.exit(1), 1800);\n");
    const first = await orchestrator.up({ config: original, root, stateDir });
    const replacement = validateDevFnConfig({ ...original,
      processes: { app: { ...original.processes!.app, command: [process.execPath, "failed.mjs"] } } });
    const pending = orchestrator.up({ config: replacement, root, stateDir, replace: true });
    const expectedFailure = expect(pending).rejects.toMatchObject({ code: "DEVFN_START_FAILED" });
    await waitForFile(marker);
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    await registry.reconcile();
    await expect(registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [{ name: "app", spec: { preferred: first.allocations[0].port, exact: true } }] })).rejects.toMatchObject({ code: "DEVFN_PORT_CONFLICT" });
    await expectedFailure;
    expect((await registry.read()).allocations.filter((lease) => lease.state === "active" || lease.state === "planned")).toEqual([]);
  } finally {
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("allows a renamed service to reuse its own ready exact TCP lease", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-renamed-exact-"));
  const stateDir = path.join(root, "state");
  const orchestrator = new DevFnOrchestrator();
  const port = await allocateEphemeralPort();
  const processSpec = { adapter: "command" as const, command: [process.execPath, "server.mjs"], health: { type: "http" as const, port: "app", timeoutMs: 5000 } };
  const original = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: { preferred: port, exact: true } },
    processes: { app: { ...processSpec, ports: ["app"] } }, profiles: { default: { processes: ["app"] } } });
  try {
    await writeFile(path.join(root, "server.mjs"),
      "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_APP ?? process.env.DEVFN_PORT_RENAMED), '127.0.0.1');\n");
    const first = await orchestrator.up({ config: original, root, stateDir });
    const renamed = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { renamed: { preferred: port, exact: true } },
      processes: { renamed: { ...processSpec, ports: ["renamed"], health: { type: "http", port: "renamed", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["renamed"] } } });
    const second = await orchestrator.up({ config: renamed, root, stateDir, replace: true });
    expect(second.invocationId).not.toBe(first.invocationId);
    expect(second.allocations[0]).toMatchObject({ service: "renamed", port });
    expect(await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text())).toBe("ready");
  } finally {
    await orchestrator.down({ config: original, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("waits for sibling routing coordination before down stops a ready process", async () => {
  const { root, stateDir, orchestrator, config } = await processFixture("devfn-down-routing-");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    const first = await orchestrator.up({ config, root, stateDir });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const routing = withRoutingLock(stateDir, async () => { entered(); await held; });
    await enteredPromise;
    const down = orchestrator.down({ config, root, stateDir });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await readReceipt(config, root, first.instanceId))?.state).toBe("ready");
    expect(await fetch(`http://127.0.0.1:${first.allocations[0].port}/`).then((response) => response.text())).toBe("ready");
    release();
    await routing;
    expect((await down).state).toBe("stopped");
  } finally {
    release();
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("allows sibling reservations during a slow ready process stop", async () => {
  const { root, stateDir, orchestrator, config } = await processFixture("devfn-slow-stop-lock-", { body: "ok" });
  const stop = ProcessSupervisor.prototype.stop;
  let finishStop!: () => void;
  const stopHeld = new Promise<void>((resolve) => { finishStop = resolve; });
  try {
    const first = await orchestrator.up({ config, root, stateDir });
    let entered!: () => void;
    const startedStop = new Promise<void>((resolve) => { entered = resolve; });
    // The stop stays in progress until the sibling has finished.
    ProcessSupervisor.prototype.stop = async function (managed, timeoutMs) {
      await stop.call(this, managed, timeoutMs);
      if (managed.pid === first.processes[0].pid) { entered(); await stopHeld; }
    };
    const pending = orchestrator.down({ config, root, stateDir });
    await startedStop;
    const siblingPort = await allocateEphemeralPort();
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    expect((await registry.reconcile()).allocations.find((lease) => lease.invocationId === first.invocationId)?.state).toBe("active");
    const sibling = registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [{ name: "api", spec: { preferred: siblingPort, exact: true } }] });
    expect(await settledWithin(sibling)).toBe(true);
    finishStop();
    await pending;
  } finally {
    finishStop();
    ProcessSupervisor.prototype.stop = stop;
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("lets a sibling reserve a port while another worktree waits for readiness", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-slow-readiness-"));
  const stateDir = path.join(root, "state");
  const marker = path.join(root, "starting");
  const release = path.join(root, "release");
  const siblingRoot = path.join(root, "sibling");
  const config = validateDevFnConfig({ version: 1, project: { id: "slow" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "slow.mjs", marker, release], ports: ["app"],
      health: { type: "http", port: "app", timeoutMs: 30_000 } } }, profiles: { default: { processes: ["app"] } } });
  const orchestrator = new DevFnOrchestrator();
  const siblingConfig = validateDevFnConfig({ version: 1, project: { id: "sibling" }, ports: { web: {} },
    processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"],
      health: { type: "http", port: "web", timeoutMs: 5000 } } }, profiles: { default: { processes: ["web"] } } });
  let pending: Promise<unknown> | undefined;
  try {
    await mkdir(siblingRoot);
    await writeFile(path.join(siblingRoot, "server.mjs"),
      "import { createServer } from 'node:http'; createServer((_request, response) => response.end('sibling')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1');\n");
    const siblingReady = await orchestrator.up({ config: siblingConfig, root: siblingRoot, stateDir });
    // The process becomes ready only once the sibling operations finished. It
    // holds its leased port from the start, so no other test's listener can
    // take the port and answer its readiness check while it waits.
    await writeFile(path.join(root, "slow.mjs"),
      "import { existsSync, writeFileSync } from 'node:fs'; import { createServer } from 'node:http'; createServer((_request, response) => { const ready = existsSync(process.argv[3]); response.statusCode = ready ? 200 : 503; response.end(ready ? 'ready' : 'starting'); }).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1', () => writeFileSync(process.argv[2], 'starting'));\n");
    pending = orchestrator.up({ config, root, stateDir });
    await waitForFile(marker);
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const siblingPort = await allocateEphemeralPort();
    const sibling = registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [{ name: "api", spec: { preferred: siblingPort, exact: true } }] });
    const down = orchestrator.down({ config: siblingConfig, root: siblingRoot, stateDir });
    expect(await settledWithin(Promise.all([sibling, down]))).toBe(true);
    await writeFile(release, "1");
    await pending;
    expect((await down).state).toBe("stopped");
    expect((await readReceipt(siblingConfig, siblingRoot, siblingReady.instanceId))?.state).toBe("stopped");
  } finally {
    await writeFile(release, "1").catch(() => undefined);
    await pending?.catch(() => undefined);
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await orchestrator.down({ config: siblingConfig, root: siblingRoot, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("does not hold the shared routing lock during a prior health probe", async () => {
  const { root, stateDir, orchestrator, config } = await processFixture("devfn-prior-health-lock-", { timeoutMs: 30_000 });
  const probeStarted = path.join(root, "probe-started");
  const slow = path.join(root, "slow-health");
  const release = path.join(root, "release");
  let pending: Promise<unknown> | undefined;
  try {
    // Once slow exists, each health response waits until release exists.
    await writeFile(path.join(root, "server.mjs"),
      "import { existsSync, writeFileSync } from 'node:fs'; import { createServer } from 'node:http'; const at = (name) => new URL(name, import.meta.url); createServer((_request, response) => { if (!existsSync(at('slow-health'))) { response.end('ok'); return; } writeFileSync(at('probe-started'), 'started'); const wait = setInterval(() => { if (existsSync(at('release'))) { clearInterval(wait); response.end('ok'); } }, 20); }).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n");
    const first = await orchestrator.up({ config, root, stateDir });
    await writeFile(slow, "1");
    pending = orchestrator.up({ config, root, stateDir });
    await waitForFile(probeStarted);
    const siblingPort = await allocateEphemeralPort();
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const sibling = registry.reserve({ projectId: "sibling", instanceId: "sibling", invocationId: "sibling", profile: "default",
      requests: [{ name: "api", spec: { preferred: siblingPort, exact: true } }] });
    expect(await settledWithin(sibling)).toBe(true);
    await writeFile(release, "1");
    await expect(pending).resolves.toMatchObject({ alreadyRunning: true });
    expect((await readReceipt(config, root, first.instanceId))?.state).toBe("ready");
  } finally {
    await writeFile(release, "1").catch(() => undefined);
    await pending?.catch(() => undefined);
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("rejects proxy activation behind a sibling listener lease before changing either lifecycle", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-proxy-sibling-"));
  const stateDir = path.join(root, "machine-state");
  // The sibling lease is planted as registry state; an unprivileged Linux
  // test process cannot bind port 80 to prove it free.
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"), undefined, async () => true);
  const port = proxyListenerPorts().httpPort;
  const started = path.join(root, "started");
  const config = validateDevFnConfig({ version: 1, project: { id: "proxy-fixture" },
    ports: { app: {} }, processes: { app: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", started], ports: ["app"] } },
    profiles: { default: { processes: ["app"], proxy: true } }, hostnames: { app: { target: "app" } } });
  try {
    await registry.reserve({ projectId: "sibling", instanceId: "sibling-id", invocationId: "sibling-run", profile: "default",
      requests: [{ name: "api", spec: { preferred: port, exact: true, protocol: "udp" } }] });
    const before = await registry.read();
    await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toMatchObject({
      code: "DEVFN_PORT_CONFLICT", message: expect.stringContaining("Stop the profile using port"),
      details: { port, instanceId: "sibling-id", service: "api", action: expect.stringContaining("change its exact/preferred service port") },
    });
    await expect(access(started)).rejects.toMatchObject({ code: "ENOENT" });
    const after = await registry.read();
    expect(after.allocations).toEqual(before.allocations);
    expect(after.invocations).toEqual(before.invocations);
    await expect(access(path.join(stateDir, "proxy-routes.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("refuses an unregistered or differently owned domain before lifecycle state exists", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-domain-preflight-"));
  const stateDir = path.join(root, "machine-state");
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "-e", "void 0"], ports: ["app"] } },
    profiles: { default: { processes: ["app"], proxy: true } },
    hostnames: { app: { target: "app", domain: "dev.example.test" } } });
  try {
    await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toThrow(/not registered/);
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    await registerDomain(stateDir, { domain: "dev.example.test", projectId: "other", repositoryIdentity: root, tls: "internal" },
      (async () => [{ address: "127.0.0.1", family: 4 }]) as never);
    await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toThrow(/not registered/);
    await expect(access(path.join(stateDir, "registry.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("starts local-only preflight despite an invalid machine domain registry", async () => await withoutPhysicalProxyPreflight(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-local-preflight-"));
  const stateDir = path.join(root, "machine-state");
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "-e", "process.exit(7)"], ports: ["app"] } },
    profiles: { default: { processes: ["app"], proxy: true } }, hostnames: { app: { target: "app" } } });
  try {
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "domains.json"), "{invalid-json");
    await expect(new DevFnOrchestrator().up({ config, root, stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED" });
    await expect(access(path.join(stateDir, "registry.json"))).resolves.toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
}), 30_000);

it("keeps registered-domain aliases and routes isolated across two Git worktrees", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "devfn-domain-worktrees-"));
  const primary = path.join(parent, "primary");
  const feature = path.join(parent, "feature");
  const stateDir = path.join(parent, "machine-state");
  const toolsDir = path.join(parent, "tools");
  const originalPath = process.env.PATH;
  try {
    await mkdir(primary); await mkdir(toolsDir);
    await execFileAsync("git", ["init", primary]);
    await writeFile(path.join(primary, "fixture.txt"), "fixture");
    await execFileAsync("git", ["-C", primary, "add", "fixture.txt"]);
    await execFileAsync("git", ["-C", primary, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "init"]);
    await execFileAsync("git", ["-C", primary, "worktree", "add", "--detach", feature]);
    const [main, child] = await Promise.all([primary, feature].map((root) => resolveInstanceIdentity("fixture", root)));
    expect(main.repositoryIdentity).toBe(child.repositoryIdentity);
    const mainAliases = domainAliases("app", "dev.example.test", main);
    const childAliases = domainAliases("app", "dev.example.test", child);
    expect(mainAliases).toContain("app.dev.example.test");
    expect(childAliases).toHaveLength(1);
    expect(childAliases[0]).toMatch(/^app-feature-[a-f0-9]{20}\.dev\.example\.test$/);
    const dns = (async () => [{ address: "127.0.0.1", family: 4 }]) as never;
    await registerDomain(stateDir, { domain: "dev.example.test", projectId: "fixture", repositoryIdentity: main.repositoryIdentity, tls: "internal" }, dns);
    const birthSignature = await processBirthSignature(process.pid);
    if (!birthSignature) throw new Error("Test process has no birth signature.");
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() }));
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
    const proxy = new CaddyProxyController(stateDir, dns);
    const routes = (identity: typeof main, aliases: string[], port: number) => aliases.map((hostname, index) => ({
      id: `${identity.instanceId}:${index}`, instanceId: identity.instanceId, hostname, targetHost: "127.0.0.1", targetPort: port,
      tls: "internal" as const, registeredDomain: "dev.example.test", projectId: "fixture", repositoryIdentity: identity.repositoryIdentity,
    }));
    const first = routes(main, mainAliases, 4101);
    const second = routes(child, childAliases, 4102);
    await proxy.upsert(first);
    await proxy.upsert(second);
    expect((await proxy.routes()).map((route) => route.hostname).sort()).toEqual([...mainAliases, ...childAliases].sort());
    const allocation = (instanceId: string, port: number) => ({ id: instanceId, projectId: "fixture", instanceId, service: "app", protocol: "tcp" as const,
      host: "127.0.0.1", port, invocationId: "fixture", state: "active" as const, source: "exact" as const, createdAt: "now", updatedAt: "now" });
    const tlsPort = proxyListenerPorts().httpsPort === 443 ? "" : `:${proxyListenerPorts().httpsPort}`;
    expect(resolveAllocationUrls([allocation(main.instanceId, 4101)], await proxy.routes(), new Set(["app"])).app)
      .toBe(`https://${mainAliases[0]}${tlsPort}`);
    expect(resolveAllocationUrls([allocation(child.instanceId, 4102)], await proxy.routes(), new Set(["app"])).app)
      .toBe(`https://${childAliases[0]}${tlsPort}`);
    await expect(proxy.upsert([{ ...second[0], hostname: mainAliases[0] }])).rejects.toThrow(/already owned/);
    expect((await proxy.routes()).map((route) => route.hostname).sort()).toEqual([...mainAliases, ...childAliases].sort());
    await proxy.removeInstance(main.instanceId);
    expect((await proxy.routes()).map((route) => route.hostname)).toEqual(childAliases);
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    // Git can still be writing pack files briefly after worktree commands.
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
