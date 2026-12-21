import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { requestedProxySettings, type ProxySettings } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";
import { CaddyProxyController } from "@devfn/proxy";
import { attach } from "@devfn/proxy/attach";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

async function setupCliFixture() {
  const root = tempDir("devfn-cli-attach-");
  const cwd = path.join(root, "app");
  const stateDir = path.join(root, "state");
  const toolsDir = path.join(root, "tools");
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(stateDir, { recursive: true }), mkdir(toolsDir, { recursive: true })]);

  // Fixture HTTP proxy listener answering 200 for any route currently recorded in proxy-routes.json.
  const proxyServer = http.createServer(async (req, res) => {
    const rawHost = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
    const raw = await readFile(path.join(stateDir, "proxy-routes.json"), "utf8").catch(() => "");
    const matched = raw ? ((JSON.parse(raw) as { routes?: Array<{ hostname: string }> }).routes ?? []).some((r) => r.hostname.toLowerCase() === rawHost) : false;
    res.writeHead(matched ? 200 : 404);
    res.end();
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    proxyServer.closeAllConnections();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  });
  const httpPort = (proxyServer.address() as net.AddressInfo).port;
  const current = requestedProxySettings();
  const ports: ProxySettings = { adminPort: current.adminPort, httpPort, httpsPort: current.httpsPort };

  const birthSignature = (await processBirthSignature(process.pid))!;
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports }));
  await writeFile(path.join(toolsDir, "caddy"), '#!/bin/sh\ncase "$1" in version|validate|reload) exit 0;; esac\nexit 1\n', { mode: 0o700 });

  const envSnapshot = { PATH: process.env.PATH, DEVFN_PROXY_HTTP_PORT: process.env.DEVFN_PROXY_HTTP_PORT };
  process.env.PATH = `${toolsDir}${path.delimiter}${envSnapshot.PATH ?? ""}`;
  process.env.DEVFN_PROXY_HTTP_PORT = String(httpPort);
  cleanups.push(async () => {
    for (const [key, value] of Object.entries(envSnapshot)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const invoke = async (argv: string[], extra: { cwd?: string; signal?: AbortSignal } = {}) => {
    let stdout = "";
    let stderr = "";
    const sep = argv.indexOf("--");
    const withStateDir = sep >= 0
      ? [...argv.slice(0, sep), "--state-dir", stateDir, ...argv.slice(sep)]
      : [...argv, "--state-dir", stateDir];
    const code = await runCli(withStateDir, {
      cwd: extra.cwd ?? cwd,
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
    return { code, stdout, stderr };
  };

  return { root, cwd, stateDir, ports, invoke };
}

async function startUpstream(): Promise<number> {
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

describe("devfn attach CLI", () => {
  it("runs a wrapped command, holds the name while it runs, exits with its status, and cleans up route and claim", async () => {
    const { cwd, stateDir, ports, invoke } = await setupCliFixture();
    const upstreamPort = await startUpstream();
    const probeFile = path.join(cwd, "observed.json");
    const script = path.join(cwd, "child.mjs");
    await writeFile(script, `
      import { readFileSync, writeFileSync } from "node:fs";
      const claims = JSON.parse(readFileSync(${JSON.stringify(path.join(stateDir, "local-names.json"))}, "utf8")).claims;
      const routes = JSON.parse(readFileSync(${JSON.stringify(path.join(stateDir, "proxy-routes.json"))}, "utf8")).routes;
      writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({ url: process.env.DEVFN_ATTACH_URL, claims, routes }));
      process.exit(42);
    `);

    const result = await invoke(["attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--json", "--", process.execPath, script]);
    expect(result.code).toBe(42);
    const payload = JSON.parse(result.stdout) as { ok: boolean; exitCode: number; url: string; hostname: string; pid: number };
    expect(payload).toMatchObject({
      ok: false,
      exitCode: 42,
      hostname: "demo.localhost",
      url: `http://demo.localhost:${ports.httpPort}`,
      pid: process.pid,
    });

    // While child ran, both the claim and route existed.
    const observed = JSON.parse(await readFile(probeFile, "utf8")) as { url: string; claims: Array<{ hostname: string }>; routes: Array<{ hostname: string }> };
    expect(observed.url).toBe(`http://demo.localhost:${ports.httpPort}`);
    expect(observed.claims).toMatchObject([{ hostname: "demo.localhost" }]);
    expect(observed.routes).toMatchObject([{ hostname: "demo.localhost" }]);

    // After child exited, no claim or route remains.
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(stateDir).routes()).toEqual([]);
  });

  it("holds a name without a command until interrupted and lists it in status, url and doctor", async () => {
    const { cwd, stateDir, ports, invoke } = await setupCliFixture();
    const upstreamPort = await startUpstream();

    // Also verify status/url/doctor listing while an attach is active (without requiring a devfn.config manifest).
    const handle = await attach({ name: "demo", port: upstreamPort, tls: "none", stateDir, registerExitHandlers: false });
    cleanups.push(() => handle.release());

    const statusJson = await invoke(["status", "--json"]);
    expect(statusJson.code).toBe(0);
    expect(JSON.parse(statusJson.stdout)).toMatchObject({
      ok: true,
      attached: [expect.objectContaining({ name: "demo", hostname: "demo.localhost", pid: process.pid, url: `http://demo.localhost:${ports.httpPort}` })],
    });

    const statusText = await invoke(["status"]);
    expect(statusText.code).toBe(0);
    expect(statusText.stdout).toContain(`attached demo (demo.localhost): http://demo.localhost:${ports.httpPort} (pid ${process.pid})`);

    const urlJson = await invoke(["url", "--json"]);
    expect(urlJson.code).toBe(0);
    expect(JSON.parse(urlJson.stdout)).toMatchObject({
      ok: true,
      urls: { demo: `http://demo.localhost:${ports.httpPort}` },
      attached: [expect.objectContaining({ name: "demo", pid: process.pid })],
    });

    const urlSingle = await invoke(["url", "demo", "--json"]);
    expect(urlSingle.code).toBe(0);
    expect(JSON.parse(urlSingle.stdout)).toMatchObject({ ok: true, name: "demo", url: `http://demo.localhost:${ports.httpPort}`, pid: process.pid });

    const doctorJson = await invoke(["doctor", "--json"]);
    expect(doctorJson.code).toBe(0);
    expect(JSON.parse(doctorJson.stdout).diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "DEVFN_ATTACH_ACTIVE", severity: "info", details: expect.objectContaining({ hostname: "demo.localhost", pid: process.pid }) }),
    ]));

    // devfn up --name demo while attached fails with DEVFN_LOCAL_NAME_HELD naming the holder.
    await writeFile(path.join(cwd, "server.mjs"), "import { createServer } from 'node:http'; createServer((_r, res) => res.end('ok')).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1,
      project: { id: "attach-conflict" },
      ports: { app: {} },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 10_000 } } },
      profiles: { default: { processes: ["app"], proxy: true } },
      hostnames: { app: { target: "app" } },
    }));

    const upConflict = await invoke(["up", "--name", "demo", "--trust", "--json"]);
    expect(upConflict.code).toBe(1);
    expect(JSON.parse(upConflict.stdout)).toMatchObject({
      ok: false,
      error: { code: "DEVFN_LOCAL_NAME_HELD", message: expect.stringContaining(`pid-${process.pid}`) },
    });

    await handle.release();

    // Hold-until-interrupted mode via runCli with AbortSignal.
    const abort = new AbortController();
    let stdout = "";
    const running = runCli(["attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--state-dir", stateDir], {
      cwd,
      signal: abort.signal,
      stdout: (text) => {
        stdout += text;
        if (stdout.includes("demo.localhost")) abort.abort();
      },
      stderr: () => undefined,
    });
    expect(await running).toBe(0);
    expect(stdout.trim()).toBe(`http://demo.localhost:${ports.httpPort}`);
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
  }, 30_000);

  it("reclaims SIGKILLed attach holders in devfn ports gc and devfn doctor", async () => {
    const { stateDir, invoke } = await setupCliFixture();
    const upstreamPort = await startUpstream();

    // Case 1: reclaimed by devfn ports gc.
    const child1 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(() => stopChild(child1));
    await once(child1, "spawn");
    const sig1 = (await processBirthSignature(child1.pid!))!;
    const held1 = await attach({ name: "demo", port: upstreamPort, tls: "none", stateDir, holder: { pid: child1.pid!, birthSignature: sig1 }, registerExitHandlers: false });
    await stopChild(child1);

    const gcRes = await invoke(["ports", "gc", "--json"]);
    expect(gcRes.code).toBe(0);
    expect(JSON.parse(gcRes.stdout)).toMatchObject({ ok: true, recoveredRoutes: expect.arrayContaining([held1.instanceId]) });
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(stateDir).routes()).toEqual([]);

    // Case 2: reclaimed by devfn doctor.
    const child2 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(() => stopChild(child2));
    await once(child2, "spawn");
    const sig2 = (await processBirthSignature(child2.pid!))!;
    await attach({ name: "demo", port: upstreamPort, tls: "none", stateDir, holder: { pid: child2.pid!, birthSignature: sig2 }, registerExitHandlers: false });
    await stopChild(child2);

    const doctorRes = await invoke(["doctor", "--json"]);
    expect(doctorRes.code).toBe(0);
    expect(JSON.parse(doctorRes.stdout).diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "DEVFN_ATTACH_RECLAIMED", details: expect.objectContaining({ hostname: "demo.localhost", pid: child2.pid }) }),
    ]));
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
  }, 30_000);

  it("refuses invalid names and non-loopback targets from the CLI before writing state", async () => {
    const emptyState = tempDir("devfn-cli-attach-empty-");
    const cwd = tempDir("devfn-cli-attach-cwd-");

    for (const argv of [
      ["attach", "BadName", "--port", "4100", "--json"],
      ["attach", "a.b", "--port", "4100", "--json"],
      ["attach", "demo.example.com", "--port", "4100", "--json"],
      ["attach", "demo", "--port", "4100", "--host", "0.0.0.0", "--json"],
    ]) {
      let stdout = "";
      const code = await runCli([...argv, "--state-dir", emptyState], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code: "DEVFN_ATTACH_INVALID" } });
    }
    expect(await readdir(emptyState)).toEqual([]);
  });
});
