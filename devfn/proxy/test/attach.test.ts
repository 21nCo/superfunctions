import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { allocateEphemeralPort, FilePortRegistry, probeForward, requestedProxySettings, withRoutingLock, type ProxySettings } from "@devfn/ports";
import { processBirthSignature, processExists } from "@devfn/processes";
import { spawnSleeper as spawnTestSleeper, stopChild } from "../../test-support/child-processes.mjs";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { CaddyProxyController, type ProxyRoute } from "../src/index.js";
import { attach, AttachError, listAttachedNames, reclaimDeadAttaches, validateAttachName, validateAttachTarget } from "../src/attach.js";

const execFileAsync = promisify(execFile);
const tempDir = temporaryDirectories(afterEach);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const spawnSleeper = () => spawnTestSleeper((cleanup) => cleanups.push(cleanup));

async function generateSelfSignedCert(host: string, dir: string): Promise<{ cert: string; key: string }> {
  const keyPath = path.join(dir, "fixture-key.pem");
  const certPath = path.join(dir, "fixture-cert.pem");
  await execFileAsync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`, "-keyout", keyPath, "-out", certPath],
    { timeout: 10_000 },
  );
  return { cert: await readFile(certPath, "utf8"), key: await readFile(keyPath, "utf8") };
}

async function startUpstreamServer(body = "from-upstream", host: "127.0.0.1" | "::1" = "127.0.0.1"): Promise<{ port: number }> {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`${body}:${request.url ?? "/"}`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as net.AddressInfo).port };
}

/**
 * Reverse proxy fixture backed by `proxy-routes.json` and a fake Caddy stub on PATH.
 * Routes incoming HTTP/HTTPS requests by Host header to the recorded loopback upstream.
 */
async function createProxyFixture(hostname = "demo.localhost") {
  const root = tempDir("devfn-attach-fixture-");
  const stateDir = path.join(root, "state");
  const toolsDir = path.join(root, "tools");
  await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(toolsDir, { recursive: true })]);

  const forwardHandler: http.RequestListener = async (req, res) => {
    const rawHost = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
    let routes: ProxyRoute[] = [];
    try {
      routes = (JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8")) as { routes?: ProxyRoute[] }).routes ?? [];
    } catch { /* no routes yet */ }
    const matched = routes.find((route) => route.hostname.toLowerCase() === rawHost);
    if (!matched) {
      res.writeHead(404);
      res.end("unknown host");
      return;
    }
    const upstreamReq = http.request(
      { host: matched.targetHost, port: matched.targetPort, method: req.method, path: req.url, headers: { ...req.headers, host: req.headers.host } },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("bad gateway");
    });
    req.pipe(upstreamReq);
  };

  const httpServer = http.createServer(forwardHandler);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const httpPort = (httpServer.address() as net.AddressInfo).port;

  const certMaterial = await generateSelfSignedCert(hostname, root);
  const httpsServer = https.createServer(certMaterial, forwardHandler);
  await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    httpsServer.closeAllConnections();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  });
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;

  const currentSettings = requestedProxySettings();
  const ports: ProxySettings = { adminPort: currentSettings.adminPort, httpPort, httpsPort };

  const birthSignature = await processBirthSignature(process.pid);
  if (!birthSignature) throw new Error("Fixture process has no birth signature.");
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports }));
  await writeFile(path.join(toolsDir, "caddy"), '#!/bin/sh\ncase "$1" in version|validate|reload) exit 0;; esac\nexit 1\n', { mode: 0o700 });

  const originalPath = process.env.PATH;
  const originalHttp = process.env.DEVFN_PROXY_HTTP_PORT;
  const originalHttps = process.env.DEVFN_PROXY_HTTPS_PORT;
  process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort);
  process.env.DEVFN_PROXY_HTTPS_PORT = String(httpsPort);
  cleanups.push(async () => {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalHttp === undefined) delete process.env.DEVFN_PROXY_HTTP_PORT; else process.env.DEVFN_PROXY_HTTP_PORT = originalHttp;
    if (originalHttps === undefined) delete process.env.DEVFN_PROXY_HTTPS_PORT; else process.env.DEVFN_PROXY_HTTPS_PORT = originalHttps;
  });

  return { root, stateDir, ports, cert: certMaterial.cert };
}

async function requestThroughProxy(input: { port: number; host: string; path?: string; tls: boolean; ca?: string }): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const client = input.tls ? https : http;
    const req = client.request(
      {
        host: "127.0.0.1",
        port: input.port,
        path: input.path ?? "/",
        method: "GET",
        headers: { Host: input.host },
        ...(input.tls ? { servername: input.host, ...(input.ca ? { ca: input.ca } : { rejectUnauthorized: false }) } : {}),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("@devfn/proxy/attach", () => {
  it("routes https://demo.localhost:<httpsPort> through the fixture proxy to the upstream and cleans up on release()", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer("hello-attach");

    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => handle.release());

    expect(handle.name).toBe("demo");
    expect(handle.hostname).toBe("demo.localhost");
    expect(handle.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    expect(handle.urls).toEqual([`https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(handle.forward443).toEqual({ installed: false, active: false, problems: [] });

    const response = await requestThroughProxy({ port: fixture.ports.httpsPort, host: "demo.localhost", path: "/ping", tls: true, ca: fixture.cert });
    expect(response).toEqual({ status: 200, body: "hello-attach:/ping" });

    const listed = await listAttachedNames(fixture.stateDir);
    expect(listed).toMatchObject([{ name: "demo", hostname: "demo.localhost", pid: process.pid, targetPort: upstream.port, tls: "internal" }]);

    // Idempotent release removes both the route and the claim.
    await handle.release();
    await handle.release();

    const afterRelease = await requestThroughProxy({ port: fixture.ports.httpsPort, host: "demo.localhost", tls: true, ca: fixture.cert });
    expect(afterRelease.status).toBe(404);
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("supports tls: 'none' on plain HTTP and reports port-less URL only when forward-443 is installed and check passes", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer("plain-http");

    const httpHandle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir });
    cleanups.push(() => httpHandle.release());
    expect(httpHandle.url).toBe(`http://demo.localhost:${fixture.ports.httpPort}`);
    const plainRes = await requestThroughProxy({ port: fixture.ports.httpPort, host: "demo.localhost", path: "/ok", tls: false });
    expect(plainRes).toEqual({ status: 200, body: "plain-http:/ok" });
    await httpHandle.release();

    // Fake anchor file installed (no sudo, no system changes).
    const anchorFile = path.join(fixture.root, "pf.anchor");
    await writeFile(anchorFile, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n");
    const envWithAnchor = { ...process.env, DEVFN_FORWARD_ANCHOR_FILE: anchorFile };

    const passing = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: true, problems: [] }),
    });
    cleanups.push(() => passing.release());
    expect(passing.url).toBe("https://demo.localhost");
    expect(passing.urls).toEqual(["https://demo.localhost", `https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(passing.forward443).toEqual({ installed: true, active: true, problems: [] });

    // After forward-443 undo removes the anchor file, listAttachedNames immediately advertises the direct HTTPS port.
    await rm(anchorFile, { force: true });
    const listedAfterUndo = await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor });
    expect(listedAfterUndo).toMatchObject([{
      name: "demo",
      url: `https://demo.localhost:${fixture.ports.httpsPort}`,
      urls: [`https://demo.localhost:${fixture.ports.httpsPort}`],
    }]);
    await passing.release();

    await writeFile(anchorFile, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n");
    const failing = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: false, problems: ["pf anchor is not loaded"] }),
    });
    cleanups.push(() => failing.release());
    expect(failing.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    expect(failing.urls).toEqual([`https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(failing.forward443).toEqual({ installed: true, active: false, problems: ["pf anchor is not loaded"] });
    await failing.release();

    // An inactive legacy forward pointing at the main HTTPS port falls back to probing the direct HTTPS listener.
    await writeFile(anchorFile, `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${fixture.ports.httpsPort}\n`);
    const legacyFallback = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: false, problems: ["pf is inactive"] }),
    });
    cleanups.push(() => legacyFallback.release());
    expect(legacyFallback.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    await legacyFallback.release();

    // An active legacy forward targeting the main HTTPS port advertises only port 443 (direct connections hang on macOS).
    const legacyActive = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: true, problems: [] }),
    });
    cleanups.push(() => legacyActive.release());
    expect(legacyActive.url).toBe("https://demo.localhost");
    expect(legacyActive.urls).toEqual(["https://demo.localhost"]);
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor })).toMatchObject([{
      name: "demo",
      url: "https://demo.localhost",
      urls: ["https://demo.localhost"],
    }]);
    await rm(anchorFile, { force: true });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor })).toMatchObject([{
      name: "demo",
      url: `https://demo.localhost:${fixture.ports.httpsPort}`,
      urls: [`https://demo.localhost:${fixture.ports.httpsPort}`],
    }]);
    await legacyActive.release();
  }, 30_000);

  it("refuses a second attach and concurrent attaches for the same name with DEVFN_LOCAL_NAME_HELD, then allows reuse after release", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();

    const first = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => first.release());

    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_LOCAL_NAME_HELD",
      message: expect.stringContaining(`pid ${process.pid}`),
      details: expect.objectContaining({ hostname: "demo.localhost", holderPid: process.pid }),
    });

    await first.release();

    // Concurrent invocations competing under the proxy lock: exactly one wins, the other fails with DEVFN_LOCAL_NAME_HELD.
    const results = await Promise.allSettled([
      attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir }),
      attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir }),
    ]);
    const won = results.filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof attach>>> => item.status === "fulfilled");
    const lost = results.filter((item): item is PromiseRejectedResult => item.status === "rejected");
    for (const item of won) cleanups.push(() => item.value.release());
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD" });
  });

  it("reclaims a holder killed with SIGKILL, a crash between claim and route writes, and a reused PID with a different start identity", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();

    // 1. Live child holds the name -> SIGKILL -> next attach reclaims it.
    const killedHolder = spawnSleeper();
    await once(killedHolder, "spawn");
    const killedSig = (await processBirthSignature(killedHolder.pid!))!;
    const held = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      holder: { pid: killedHolder.pid!, birthSignature: killedSig },
      registerExitHandlers: false,
    });
    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_LOCAL_NAME_HELD",
      details: expect.objectContaining({ holderPid: killedHolder.pid }),
    });

    await stopChild(killedHolder);
    expect(processExists(killedHolder.pid!)).toBe(false);

    const reclaimed = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => reclaimed.release());
    expect(reclaimed.hostname).toBe("demo.localhost");
    expect(reclaimed.instanceId).not.toBe(held.instanceId);
    await reclaimed.release();

    // 2. Holder crashes between writing the claim and activating the route.
    const midCrashHolder = spawnSleeper();
    await once(midCrashHolder, "spawn");
    const midCrashSig = (await processBirthSignature(midCrashHolder.pid!))!;
    // Write claim and kill child before route activation (simulated crash without rollback).
    await writeFile(path.join(fixture.stateDir, "local-names.json"), JSON.stringify({
      version: 1,
      claims: [{
        hostname: "demo.localhost",
        instanceId: `attach-demo-pid-${midCrashHolder.pid}-midcrash`,
        invocationId: "midcrash-inv",
        holder: `attach (pid ${midCrashHolder.pid})`,
        kind: "attach",
        pid: midCrashHolder.pid,
        birthSignature: midCrashSig,
        recordedAt: new Date().toISOString(),
        targetHost: "127.0.0.1",
        targetPort: upstream.port,
        tls: "internal",
      }],
    }));
    // While alive, the claim without route still blocks another attach.
    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD" });
    await stopChild(midCrashHolder);
    const swept = await reclaimDeadAttaches(fixture.stateDir);
    expect(swept).toMatchObject([{ hostname: "demo.localhost", pid: midCrashHolder.pid }]);

    // 3. PID reuse: a live process runs at the recorded PID, but its birth signature differs.
    const oldProcess = spawnSleeper();
    await once(oldProcess, "spawn");
    const oldSignature = (await processBirthSignature(oldProcess.pid!))!;
    await stopChild(oldProcess);

    // Wait briefly so a newly spawned process gets a distinct start identity (macOS lstart has 1s granularity).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const liveReuser = spawnSleeper();
    await once(liveReuser, "spawn");
    const liveReuserSig = (await processBirthSignature(liveReuser.pid!))!;
    expect(liveReuserSig).not.toBe(oldSignature);

    await writeFile(path.join(fixture.stateDir, "local-names.json"), JSON.stringify({
      version: 1,
      claims: [{
        hostname: "demo.localhost",
        instanceId: `attach-demo-pid-${liveReuser.pid}-reused`,
        invocationId: "reused-inv",
        holder: `attach (pid ${liveReuser.pid})`,
        kind: "attach",
        pid: liveReuser.pid,
        birthSignature: oldSignature,
        recordedAt: new Date().toISOString(),
        targetHost: "127.0.0.1",
        targetPort: upstream.port,
        tls: "internal",
      }],
    }));
    expect(processExists(liveReuser.pid!)).toBe(true);
    const afterReuse = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => afterReuse.release());
    expect(afterReuse.hostname).toBe("demo.localhost");
    expect(afterReuse.pid).toBe(process.pid);
    await afterReuse.release();
  }, 30_000);

  it.each([
    ["dots in label", "api.demo"],
    ["dots before .localhost", "api.demo.localhost"],
    ["uppercase name", "Demo"],
    ["uppercase suffix", "demo.LOCALHOST"],
    ["over 63 chars", "a".repeat(64)],
    ["non-.localhost domain", "demo.example.com"],
    ["non-.localhost .local", "demo.local"],
    ["bare localhost", "localhost"],
    ["double localhost", "localhost.localhost"],
    ["leading hyphen", "-demo"],
    ["trailing hyphen", "demo-"],
    ["underscore", "demo_1"],
    ["empty string", ""],
  ])("refuses invalid name (%s: %j) before any state is written", async (_label, badName) => {
    const emptyState = tempDir("devfn-attach-invalid-name-");
    expect(() => validateAttachName(badName)).toThrow(AttachError);
    await expect(attach({ name: badName, port: 4100, stateDir: emptyState })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(emptyState)).toEqual([]);
  });

  it.each([
    ["wildcard IPv4", "0.0.0.0", 4100],
    ["wildcard IPv6", "::", 4100],
    ["LAN IPv4", "192.168.1.10", 4100],
    ["non-127.0.0.1 loopback", "127.0.0.2", 4100],
    ["hostname instead of IP", "localhost", 4100],
    ["external domain", "example.com", 4100],
    ["port zero", "127.0.0.1", 0],
    ["port above 65535", "127.0.0.1", 70000],
    ["fractional port", "127.0.0.1", 3000.5],
  ])("refuses non-loopback or invalid target (%s) before any state is written", async (_label, host, port) => {
    const emptyState = tempDir("devfn-attach-invalid-target-");
    expect(() => validateAttachTarget(host, port)).toThrow(AttachError);
    await expect(attach({ name: "demo", host, port, stateDir: emptyState })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(emptyState)).toEqual([]);
  });

  it("rolls back claim and route when health check fails", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    // Allocate a closed port so the proxy receives ECONNREFUSED -> 502.
    const closedPort = await allocateEphemeralPort();

    await expect(attach({
      name: "demo",
      port: closedPort,
      stateDir: fixture.stateDir,
      healthTimeoutMs: 300,
      healthIntervalMs: 50,
    })).rejects.toMatchObject({ code: "DEVFN_ROUTE_UNHEALTHY" });

    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("keeps release retryable after a transient proxy removal failure or unreadable claims file", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();
    const proxy = new CaddyProxyController(fixture.stateDir);
    const originalRemove = proxy.removeInstance.bind(proxy);
    let failOnce = true;
    proxy.removeInstance = async (instanceId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient caddy reload failure");
      }
      return await originalRemove(instanceId);
    };

    const handle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, proxy, registerExitHandlers: false });
    await expect(handle.release()).rejects.toThrow("transient caddy reload failure");
    expect((JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")) as { claims: unknown[] }).claims).toHaveLength(1);

    // Corrupting local-names.json temporarily must also fail release() instead of dropping the claim silently.
    const claimsPath = path.join(fixture.stateDir, "local-names.json");
    const savedClaims = await readFile(claimsPath, "utf8");
    await writeFile(claimsPath, "{not-json");
    await expect(handle.release()).rejects.toMatchObject({ code: "DEVFN_ATTACH_STATE_INVALID" });
    await writeFile(claimsPath, savedClaims);
    await handle.release();
    expect(JSON.parse(await readFile(claimsPath, "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("refuses ports actively leased by a running DevFn lifecycle and recovers cleanupPending claims after failed rollback", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const liveSig = (await processBirthSignature(process.pid))!;
    // The registry leases only a free port; the lease is refused before any health probe, so nothing listens on it.
    const upstream = { port: await allocateEphemeralPort() };

    // 1. Active lifecycle TCP lease on upstream.port blocks attach().
    await registry.reserve({
      projectId: "demo-project",
      instanceId: "lifecycle-web",
      invocationId: "lifecycle-inv",
      profile: "default",
      requests: [{ name: "web", spec: { preferred: upstream.port, exact: true } }],
    });
    await registry.recordOwners("lifecycle-inv", "web", [{ process: { pid: process.pid, birthSignature: liveSig, recordedAt: new Date().toISOString() } }]);
    await registry.markActive("lifecycle-inv");
    await expect(attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_ATTACH_INVALID",
      details: expect.objectContaining({ targetPort: upstream.port, holderInstanceId: "lifecycle-web" }),
    });
    await registry.release({ invocationId: "lifecycle-inv" });

    // 2. Health check + rollback removeInstance both fail -> claim marked cleanupPending -> next reclaim cleans it even while holder PID is alive.
    const closedPort = await allocateEphemeralPort();

    const flakyProxy = new CaddyProxyController(fixture.stateDir);
    const realRemove = flakyProxy.removeInstance.bind(flakyProxy);
    let failRollback = true;
    flakyProxy.removeInstance = async (instanceId) => {
      if (failRollback) { failRollback = false; throw new Error("caddy busy during rollback"); }
      return await realRemove(instanceId);
    };
    await expect(attach({
      name: "demo",
      port: closedPort,
      tls: "none",
      stateDir: fixture.stateDir,
      proxy: flakyProxy,
      healthTimeoutMs: 150,
      healthIntervalMs: 30,
      registerExitHandlers: false,
    })).rejects.toMatchObject({
      code: "DEVFN_ROUTE_UNHEALTHY",
      details: expect.objectContaining({ cleanupPending: true, rollbackError: "caddy busy during rollback" }),
    });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false })).toEqual([]);
    const recovered = await reclaimDeadAttaches(fixture.stateDir, { proxy: flakyProxy });
    expect(recovered).toMatchObject([{ name: "demo", hostname: "demo.localhost", pid: process.pid }]);
    // Second reclaim does not report the already-failed/stopped invocation again.
    expect(await reclaimDeadAttaches(fixture.stateDir, { proxy: flakyProxy })).toEqual([]);
  });

  it("refuses a port a starting DevFn lifecycle has planned but not yet activated", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const liveSig = (await processBirthSignature(process.pid))!;
    const upstream = { port: await allocateEphemeralPort() };
    await registry.reserve({
      projectId: "demo-project",
      instanceId: "lifecycle-starting",
      invocationId: "lifecycle-starting-inv",
      profile: "default",
      requests: [{ name: "web", spec: { preferred: upstream.port, exact: true } }],
    });
    await registry.recordOwners("lifecycle-starting-inv", "web", [{ process: { pid: process.pid, birthSignature: liveSig, recordedAt: new Date().toISOString() } }]);
    await expect(attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, registerExitHandlers: false })).rejects.toMatchObject({
      code: "DEVFN_ATTACH_INVALID",
      details: expect.objectContaining({ targetPort: upstream.port, holderInstanceId: "lifecycle-starting" }),
    });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false })).toEqual([]);
    await registry.release({ invocationId: "lifecycle-starting-inv" });
  });

  it("reclaims a dead attach registry invocation left before claim or route writes", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const dead = spawnSleeper();
    await once(dead, "spawn");
    const deadSig = (await processBirthSignature(dead.pid!))!;
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const deadInstanceId = `attach-orphan-pid-${dead.pid}-12345678`;
    await registry.reserve({
      projectId: "attach",
      instanceId: deadInstanceId,
      invocationId: "orphan-inv",
      profile: "attach",
      requests: [],
      proxyListenerPorts: [fixture.ports.httpPort],
      owners: [{ node: "attach", process: { pid: dead.pid!, birthSignature: deadSig, recordedAt: new Date().toISOString() } }],
      initialState: "ready",
    });
    await stopChild(dead);

    const swept = await reclaimDeadAttaches(fixture.stateDir);
    expect(swept).toMatchObject([{ name: "orphan", hostname: "orphan.localhost", instanceId: deadInstanceId }]);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]);
    const after = await registry.read();
    expect(after.invocations.find((inv) => inv.id === "orphan-inv")?.state).toBe("stopped");
  });

  it.skipIf(process.platform === "win32")("releases all attached handles on SIGTERM and preserves host process.once signal listeners", async () => {
    const fixture = await createProxyFixture("web.localhost");
    const upstream = await startUpstreamServer();
    const attachSourceUrl = new URL("../src/attach.ts", import.meta.url).href;

    // 1. Multiple handles in one process without host listeners: both released before re-raising SIGTERM.
    const holderScript = path.join(fixture.root, "multi-attach.mjs");
    await writeFile(holderScript, `
      import { attach } from ${JSON.stringify(attachSourceUrl)};
      await attach({ name: "web", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      await attach({ name: "api", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, ["--import", "tsx", holderScript], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopChild(child));
    await new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); if (out.includes("READY")) resolve(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.once("exit", (code, signal) => reject(new Error(`holder exited early (${code}/${signal}): ${err}`)));
    });
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);

    // 2. Host registered process.once("SIGTERM"): attach cleans up without re-raising SIGTERM while host shuts down.
    const hostScript = path.join(fixture.root, "host-once.mjs");
    await writeFile(hostScript, `
      import { attach } from ${JSON.stringify(attachSourceUrl)};
      process.once("SIGTERM", () => {
        setTimeout(() => { process.stdout.write("HOST_DONE\\n"); process.exit(0); }, 250);
      });
      await attach({ name: "hostapp", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `);
    const hostChild = spawn(process.execPath, ["--import", "tsx", hostScript], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopChild(hostChild));
    let hostOut = "";
    await new Promise<void>((resolve, reject) => {
      let err = "";
      hostChild.stdout.on("data", (chunk: Buffer) => { hostOut += chunk.toString(); if (hostOut.includes("READY")) resolve(); });
      hostChild.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      hostChild.once("exit", (code, signal) => reject(new Error(`host exited early (${code}/${signal}): ${err}`)));
    });
    const hostExited = once(hostChild, "exit");
    hostChild.kill("SIGTERM");
    const [hostCode, hostSignal] = await hostExited;
    expect(hostCode).toBe(0);
    expect(hostSignal).toBeNull();
    expect(hostOut).toContain("HOST_DONE");
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
  }, 30_000);

  it("checks the port 443 forward by handshake alone, before anything listens upstream, and stops on abort", async () => {
    const fixture = await createProxyFixture();
    const upstream = net.createServer(); // Accepts and never answers, like a dial the proxy is still retrying.
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const sockets: net.Socket[] = [];
    upstream.on("connection", (socket) => sockets.push(socket));
    cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
    const handle = await attach({ name: "demo", port: (upstream.address() as net.AddressInfo).port, stateDir: fixture.stateDir, waitForHealth: false });
    cleanups.push(() => handle.release());

    const port = fixture.ports.httpsPort;
    expect(await probeForward("127.0.0.1", "demo.localhost", { port, handshakeOnly: true })).toMatchObject({ ok: true });
    expect(await probeForward("127.0.0.1", "demo.localhost", { port, signal: AbortSignal.timeout(200) })).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("refuses a malformed or exited holder", async () => {
    const fixture = await createProxyFixture();
    const birthSignature = (await processBirthSignature(process.pid))!;
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, holder: { pid: process.pid, birthSignature, recordedAt: "" } })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(fixture.stateDir)).toEqual(["proxy-owner.json"]);

    const exited = spawnSleeper();
    await once(exited, "spawn");
    const holder = { pid: exited.pid!, birthSignature: (await processBirthSignature(exited.pid!))! };
    await stopChild(exited);
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, holder })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID", message: expect.stringContaining("not running") });
  });

  it("lists only names whose route is active, whatever the proxy settings of this shell", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const env = { ...process.env, DEVFN_PROXY_HTTPS_PORT: "abc" };
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env })).toEqual([]);
    let whileActivating: unknown;
    const proxy = new (class extends CaddyProxyController {
      override async upsert(...args: Parameters<CaddyProxyController["upsert"]>) {
        whileActivating = await listAttachedNames(fixture.stateDir, { reclaim: false });
        return await super.upsert(...args);
      }
    })(fixture.stateDir);
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir, proxy });
    cleanups.push(() => handle.release());
    expect(whileActivating).toEqual([]);
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env })).toMatchObject([{ name: "demo" }]);

    // An unreadable route file shows no active name, and fails only a caller that asks for strict state.
    const routesFile = path.join(fixture.stateDir, "proxy-routes.json");
    const routes = await readFile(routesFile, "utf8");
    await writeFile(routesFile, "{");
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env, ignoreUnreadable: true })).toEqual([]);
    await expect(listAttachedNames(fixture.stateDir, { reclaim: false, env })).rejects.toThrow();
    await writeFile(routesFile, routes);
  });

  it("keeps a service's route whose instance only shares the attach prefix", async () => {
    const fixture = await createProxyFixture("service.localhost");
    const upstream = await startUpstreamServer();
    const controller = new CaddyProxyController(fixture.stateDir);
    const birthSignature = (await processBirthSignature(process.pid))!;
    const base = { instanceId: "attach-service", targetHost: "127.0.0.1" as const, targetPort: upstream.port, tls: "off" as const };
    await controller.upsert([{ ...base, id: "attach-service:web", hostname: "service.localhost", serviceProcess: { pid: process.pid, birthSignature } }], "attach-service");
    // Even with a finished reservation of its own in a project of the same name.
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    await registry.reserve({ projectId: "attach", instanceId: "attach-service", invocationId: "service", profile: "default", requests: [] });
    await registry.release({ invocationId: "service" });
    const exited = spawnSleeper();
    await once(exited, "spawn");
    const holder = { pid: exited.pid!, birthSignature: (await processBirthSignature(exited.pid!))!, recordedAt: new Date().toISOString() };
    await stopChild(exited);
    await registry.reserve({ projectId: "attach", instanceId: "attach-service", invocationId: "unfinished", profile: "default", requests: [], initialState: "ready", owners: [{ node: "service", process: holder }] });
    await controller.upsert([{ ...base, instanceId: "attach-plain", id: "attach-plain:web", hostname: "plain.localhost" }], "attach-plain");
    expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]);
    expect((await controller.routes()).map((item) => item.instanceId).sort()).toEqual(["attach-plain", "attach-service"]);
    // Nothing recorded the plain route's lifecycle, so its name counts as held.
    await expect(attach({ name: "plain", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD", message: expect.stringContaining("devfn ports gc") });
    expect((await controller.routes()).map((item) => item.instanceId).sort()).toEqual(["attach-plain", "attach-service"]);
  });

  it("keeps its claim for recovery when a release cannot end its registry reservation", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const registryFile = path.join(fixture.stateDir, "registry.json");
    const claims = async () => JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")).claims;
    let whileRemoving: unknown;
    const proxy = new (class extends CaddyProxyController {
      override async removeInstance(instanceId: string) { whileRemoving = await claims(); await super.removeInstance(instanceId); }
    })(fixture.stateDir);
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir, proxy });
    const reserved = await readFile(registryFile, "utf8");
    await writeFile(registryFile, "{");
    await expect(handle.release()).rejects.toThrow();
    // Marked before anything ends, so a later failed write leaves it recoverable too.
    expect(whileRemoving).toMatchObject([{ cleanupPending: true }]);
    expect(await claims()).toMatchObject([{ cleanupPending: true }]);
    await writeFile(registryFile, reserved);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ name: "demo" }]);
    await handle.release();
    expect(await claims()).toEqual([]);
  });

  it("keeps its claim for recovery when a failed attach cannot end its registry reservation", async () => {
    const fixture = await createProxyFixture();
    const registryFile = path.join(fixture.stateDir, "registry.json");
    let reserved = "";
    const proxy = new (class extends CaddyProxyController {
      override async upsert(): Promise<ProxyRoute[]> {
        reserved = await readFile(registryFile, "utf8");
        await writeFile(registryFile, "{");
        throw new Error("test activation failed");
      }
    })(fixture.stateDir);
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, proxy })).rejects.toMatchObject({ message: expect.stringMatching(/test activation failed.*rollback failed/), details: { cleanupPending: true } });
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")).claims).toMatchObject([{ hostname: "demo.localhost", cleanupPending: true }]);
    await writeFile(registryFile, reserved);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ name: "demo" }]);
    expect((await new FilePortRegistry(registryFile).read()).invocations).toMatchObject([{ state: "stopped" }]);
  });

  it("sweeps without waiting for a held routing lock when nothing is attached, and ends a needed wait on abort", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const whileLocked = async (action: () => Promise<void>) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holder!: Promise<void>;
      await new Promise<void>((locked) => { holder = withRoutingLock(fixture.stateDir, async () => { locked(); await released; }); });
      try { await action(); } finally { release(); await holder; }
    };

    // Released attaches leave only ended registry records, which need no sweep.
    const ended = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, registerExitHandlers: false });
    await ended.release();
    await whileLocked(async () => { expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]); });

    // A dead holder's claim needs the lock: the wait ends on abort, and the next sweep reclaims it.
    const child = spawnSleeper();
    await once(child, "spawn");
    const birthSignature = (await processBirthSignature(child.pid!))!;
    await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, holder: { pid: child.pid!, birthSignature }, registerExitHandlers: false });
    await stopChild(child);
    await whileLocked(async () => {
      await expect(reclaimDeadAttaches(fixture.stateDir, { signal: AbortSignal.timeout(200) })).rejects.toMatchObject({ name: "TimeoutError" });
    });
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ hostname: "demo.localhost", pid: child.pid }]);
  }, 20_000);
});
