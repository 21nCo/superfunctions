import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requestedProxySettings, scanListenerState } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";
import { CaddyProxyController, proxyPreflight, renderCaddyfile, resolveProxySettings, type ProxyRoute } from "../src/index.js";

const SETTINGS = ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_HTTPS_PORT"] as const;
const original = Object.fromEntries([...SETTINGS, "PATH"].map((key) => [key, process.env[key]]));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const key of [...SETTINGS, "PATH"]) if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  while (cleanups.length) await cleanups.pop()!();
});

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server;
  }));
  const ports = servers.map((server) => (server.address() as net.AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  return ports;
}

async function stateDirectory(): Promise<string> {
  const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-settings-"));
  cleanups.push(async () => { await rm(stateDir, { recursive: true, force: true }); });
  return stateDir;
}

/** A foreign "Caddy admin": it answers /config/ and records every request it receives. */
async function stubAdmin(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((request, response) => { requests.push(`${request.method} ${request.url}`); response.end("{}"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  return { port: (server.address() as net.AddressInfo).port, requests };
}

async function holdPort(): Promise<number> {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  return (server.address() as net.AddressInfo).port;
}

/** A caddy that accepts validate and fails any start, so activation reaches Caddy and stops there. */
async function failingCaddy(): Promise<void> {
  const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-settings-tools-"));
  cleanups.push(async () => { await rm(toolsDir, { recursive: true, force: true }); });
  await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${original.PATH ?? ""}`;
}

/** Whether OS listener inspection reports this process as the holder of a port; some hosts (a container without lsof) cannot. */
const inspectsHolder = async (port: number): Promise<boolean> => (await scanListenerState(false)).listeners.some((listener) => listener.port === port && listener.pid === process.pid);

const route = (overrides: Partial<ProxyRoute> = {}): Omit<ProxyRoute, "updatedAt"> =>
  ({ id: "app", instanceId: "app", hostname: "app.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", ...overrides });

describe("proxy port settings", () => {
  it("defaults per platform and reads the three machine settings", () => {
    expect(requestedProxySettings({}, "darwin")).toEqual({ adminPort: 2019, httpPort: 8080, httpsPort: 8443 });
    expect(requestedProxySettings({}, "linux")).toEqual({ adminPort: 2019, httpPort: 80, httpsPort: 443 });
    expect(requestedProxySettings({ DEVFN_PROXY_ADMIN_PORT: "2999", DEVFN_PROXY_HTTP_PORT: "80", DEVFN_PROXY_HTTPS_PORT: "443" }, "darwin"))
      .toEqual({ adminPort: 2999, httpPort: 80, httpsPort: 443 });
  });

  it("rejects malformed, out-of-range and colliding ports, including the fixed public origin port", () => {
    for (const value of ["0", "65536", "80.5", "abc", "-1"]) {
      expect(() => requestedProxySettings({ DEVFN_PROXY_HTTPS_PORT: value }), value).toThrow(expect.objectContaining({ code: "DEVFN_PROXY_SETTINGS_INVALID" }));
    }
    expect(() => requestedProxySettings({ DEVFN_PROXY_ADMIN_PORT: "8080" }, "darwin")).toThrow(/must differ/);
    expect(() => requestedProxySettings({ DEVFN_PROXY_HTTPS_PORT: "8444" }, "darwin")).toThrow(/public origin port 8444/);
  });

  it("renders the configured admin, HTTP and HTTPS ports and still keeps the public origin port apart", () => {
    const config = renderCaddyfile([{ ...route({ tls: "internal" }), updatedAt: "now" }], false, { adminPort: 2999, httpPort: 80, httpsPort: 443 });
    expect(config).toContain("admin 127.0.0.1:2999");
    expect(config).toContain("http_port 80");
    expect(config).toContain("https_port 443");
    // On 443 the redirect carries no port suffix, so previews use a plain <name>.localhost.
    expect(config).toContain("redir https://{host}{uri} 308");
    expect(() => renderCaddyfile([], false, { adminPort: 8444, httpPort: 80, httpsPort: 443 })).toThrow(/public origin port/);
    expect(() => renderCaddyfile([], false, { adminPort: 2999, httpPort: 8444, httpsPort: 443 })).toThrow(/public origin port/);
  });

  it("refuses a foreign admin endpoint naming the port and setting, and succeeds past it on a chosen port without touching the stub", async () => {
    const stateDir = await stateDirectory();
    await failingCaddy();
    const stub = await stubAdmin();
    process.env.DEVFN_PROXY_ADMIN_PORT = String(stub.port);
    await expect(new CaddyProxyController(stateDir).upsert([route()])).rejects.toMatchObject({
      code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining(`port ${stub.port}`) });
    await expect(new CaddyProxyController(stateDir).upsert([route()])).rejects.toThrow(/DEVFN_PROXY_ADMIN_PORT/);
    expect(stub.requests.every((entry) => entry === "GET /config/")).toBe(true);
    const probes = stub.requests.length;
    const [free] = await freePorts(1);
    process.env.DEVFN_PROXY_ADMIN_PORT = String(free);
    // Past the ownership check the stubbed Caddy fails to start; that is the proof it was reached.
    await expect(new CaddyProxyController(stateDir).upsert([route()])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
    expect(stub.requests).toHaveLength(probes);
  });

  it("names the holder pid in the ownership conflict when listener inspection can read it", async () => {
    const stateDir = await stateDirectory();
    await failingCaddy();
    const held = await holdPort();
    process.env.DEVFN_PROXY_ADMIN_PORT = String(held);
    const error = await new CaddyProxyController(stateDir).assertActivationReady([{ ...route(), updatedAt: "now" }], "app").catch((failure: unknown) => failure) as Error;
    expect(error).toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
    expect(error.message).toContain(`port ${held}`);
    if (await inspectsHolder(held)) expect(error.message).toMatch(new RegExp(`held by pid ${process.pid}\\b`));
  });

  it("uses a running DevFn Caddy's recorded ports and refuses differing settings until it stops", async () => {
    const stateDir = await stateDirectory();
    await failingCaddy();
    const [admin, http, https, otherAdmin] = await freePorts(4);
    const recorded = { adminPort: admin, httpPort: http, httpsPort: https };
    const ownerPath = path.join(stateDir, "proxy-owner.json");
    await writeFile(ownerPath, JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: recorded }));
    // No setting asks for other ports: the recorded ones are in force.
    expect(await resolveProxySettings(stateDir)).toEqual(recorded);
    process.env.DEVFN_PROXY_ADMIN_PORT = String(otherAdmin);
    expect(await resolveProxySettings(stateDir)).toEqual(recorded);
    for (const call of [() => new CaddyProxyController(stateDir).upsert([route()]), () => new CaddyProxyController(stateDir).assertActivationReady([{ ...route(), updatedAt: "now" }], "app")]) {
      const error = await call().catch((failure: unknown) => failure) as Error;
      expect(error).toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT" });
      expect(error.message).toContain(`admin ${admin}`);
      expect(error.message).toContain(`admin ${otherAdmin}`);
    }
    // Once DevFn's Caddy has stopped (its record is gone), the new settings apply.
    await rm(ownerPath);
    expect(await resolveProxySettings(stateDir)).toMatchObject({ adminPort: otherAdmin });
    await expect(new CaddyProxyController(stateDir).upsert([route()])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  });

  it("reports an invalid setting as DEVFN_PROXY_SETTINGS_INVALID", async () => {
    const stateDir = await stateDirectory();
    process.env.DEVFN_PROXY_HTTP_PORT = "99999";
    await expect(new CaddyProxyController(stateDir).upsert([route()])).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_INVALID" });
    expect(await proxyPreflight(stateDir)).toEqual([expect.objectContaining({ code: "DEVFN_PROXY_SETTINGS_INVALID", severity: "error" })]);
  });
});

describe("environment independence", () => {
  it("renders and validates persisted routes without reading the requested settings, and doctor still reports an invalid one while DevFn's Caddy runs", async () => {
    const stateDir = await stateDirectory();
    const recorded = { adminPort: 2999, httpPort: 8081, httpsPort: 8445 };
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: recorded }));
    process.env.DEVFN_PROXY_HTTP_PORT = "abc";
    expect(() => renderCaddyfile([])).not.toThrow();
    expect(await resolveProxySettings(stateDir)).toEqual(recorded);
    expect(await new CaddyProxyController(stateDir).routes()).toEqual([]);
    expect(await proxyPreflight(stateDir, { listeners: [] })).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_SETTINGS_INVALID", severity: "error" }));
  });
});

describe("proxy preflight (doctor)", () => {
  it("reports foreign holders of the admin and listener ports as errors with port, pid and command", async () => {
    const stateDir = await stateDirectory();
    const [admin, http, https] = [await holdPort(), await holdPort(), await holdPort()];
    process.env.DEVFN_PROXY_ADMIN_PORT = String(admin);
    process.env.DEVFN_PROXY_HTTP_PORT = String(http);
    process.env.DEVFN_PROXY_HTTPS_PORT = String(https);
    const diagnostics = await proxyPreflight(stateDir);
    expect(diagnostics.filter((item) => item.code === "DEVFN_PROXY_ADMIN_PORT_CONFLICT")).toEqual([expect.objectContaining({ severity: "error", details: expect.objectContaining({ port: admin, setting: "DEVFN_PROXY_ADMIN_PORT", ...(await inspectsHolder(admin) ? { pid: process.pid } : {}) }) })]);
    expect(diagnostics.filter((item) => item.code === "DEVFN_PROXY_LISTENER_PORT_CONFLICT").map((item) => item.details?.port).sort()).toEqual([http, https].sort());
    expect(diagnostics.every((item) => item.severity === "error")).toBe(true);
    // A profile without TLS routes needs no HTTPS listener.
    expect((await proxyPreflight(stateDir, { tls: false })).map((item) => item.details?.port)).not.toContain(https);
  });

  it("reports free ports as clean and a port held by DevFn's own recorded Caddy as information", async () => {
    const stateDir = await stateDirectory();
    const [admin, http, https] = await freePorts(3);
    process.env.DEVFN_PROXY_ADMIN_PORT = String(admin);
    process.env.DEVFN_PROXY_HTTP_PORT = String(http);
    process.env.DEVFN_PROXY_HTTPS_PORT = String(https);
    expect(await proxyPreflight(stateDir)).toEqual([]);
    // The test process stands in for DevFn's Caddy: recorded as owner and holding the admin port.
    const held = await holdPort();
    if (!await inspectsHolder(held)) return;
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: { adminPort: held, httpPort: http, httpsPort: https } }));
    process.env.DEVFN_PROXY_ADMIN_PORT = String(held);
    expect(await proxyPreflight(stateDir)).toEqual([expect.objectContaining({ code: "DEVFN_PROXY_PORT_OWNED", severity: "info", details: expect.objectContaining({ port: held }) })]);
  });
});

it.skipIf(process.env.DEVFN_REAL_PROXY !== "1")("runs the real Caddy on non-default admin and listener ports and routes a fixture", async () => {
  const stateDir = await stateDirectory();
  const target = http.createServer((request, response) => response.end(`fixture ${request.url}`));
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { await new Promise<void>((resolve) => target.close(() => resolve())); });
  const [admin, httpPort, httpsPort] = await freePorts(3);
  process.env.DEVFN_PROXY_ADMIN_PORT = String(admin);
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort);
  process.env.DEVFN_PROXY_HTTPS_PORT = String(httpsPort);
  const proxy = new CaddyProxyController(stateDir);
  const dataHome = path.join(stateDir, "data");
  process.env.XDG_DATA_HOME = dataHome;
  process.env.XDG_CONFIG_HOME = path.join(stateDir, "config");
  cleanups.push(async () => {
    try { process.kill(-(JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")) as { pid: number }).pid, "SIGTERM"); } catch { /* stopped */ }
    delete process.env.XDG_DATA_HOME; delete process.env.XDG_CONFIG_HOME;
  });
  const activated = await proxy.upsert([route({ targetPort: (target.address() as net.AddressInfo).port })]);
  expect(JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")).ports).toEqual({ adminPort: admin, httpPort, httpsPort });
  expect(await proxy.instanceRoutesLive("app", activated)).toBe(true);
  const answer = await new Promise<string>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: httpPort, path: "/hello", headers: { Host: "app.localhost" } }, (response) => {
      let body = ""; response.on("data", (chunk) => { body += String(chunk); }); response.on("end", () => resolve(body));
    }).on("error", reject);
  });
  expect(answer).toBe("fixture /hello");
  expect((await fetch(`http://127.0.0.1:${admin}/config/`)).status).toBe(200);
  // A second invocation with other settings is refused while this Caddy runs.
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort + 1 === httpsPort ? httpPort + 2 : httpPort + 1);
  await expect(proxy.upsert([route({ id: "second", instanceId: "second", hostname: "second.localhost" })])).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT" });
  // Removing every route reloads to an empty configuration; Caddy keeps its recorded ports.
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort);
  await proxy.removeInstance("app");
  expect(await resolveProxySettings(stateDir)).toEqual({ adminPort: admin, httpPort, httpsPort });
}, 60_000);
