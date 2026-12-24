import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { requestedProxySettings, type ProxySettings } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";
import { CaddyProxyController } from "@devfn/proxy";
import { attach } from "@devfn/proxy/attach";
import { spawnSleeper as spawnTestSleeper, stopChild } from "../../test-support/child-processes.mjs";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const cliSourceEntry = path.join(path.resolve(import.meta.dirname, ".."), "src", "index.ts");
// Resolved here, since the subprocesses run from a temporary directory outside the workspace.
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
// The CLI's `#windows-file` import points at dist/, which a clean checkout lacks before the CLI's own build; map it to
// the source file the build copies (as vitest.config.ts does in-process).
const windowsFileSource = pathToFileURL(path.resolve(import.meta.dirname, "../../../clifn/core/src/windows-file.mjs")).href;
const windowsFileHooks = `export async function resolve(specifier, context, next) { return specifier === "#windows-file" ? { url: ${JSON.stringify(windowsFileSource)}, shortCircuit: true } : next(specifier, context); }`;
const windowsFileLoader = `data:text/javascript,${encodeURIComponent(`import { register } from "node:module"; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(windowsFileHooks)}`)});`)}`;
const sourceCli = ["--import", tsxLoader, "--import", windowsFileLoader, cliSourceEntry];
const tempDir = temporaryDirectories(afterEach);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const spawnSleeper = () => spawnTestSleeper((cleanup) => cleanups.push(cleanup));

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

  it("keeps the command's status and whole characters when removing the name fails", async () => {
    const { cwd, stateDir, invoke } = await setupCliFixture();
    const script = path.join(cwd, "child.mjs");
    await writeFile(script, `
      import { writeFileSync } from "node:fs";
      const [first, second] = Buffer.from("é");
      process.stdout.write(Buffer.from([first]));
      setTimeout(() => {
        writeFileSync(${JSON.stringify(path.join(stateDir, "local-names.json"))}, "{");
        process.stdout.write(Buffer.from([second]), () => process.exit(42));
      }, 100);
    `);
    const result = await invoke(["attach", "demo", "--port", "7377", "--tls", "none", "--json", "--", process.execPath, script]);
    expect(result.code).toBe(42);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, exitCode: 42, cleanupError: expect.stringContaining("local-names.json") });
    expect(result.stderr).toMatch(/^é/);
    expect(result.stderr).toContain("could not remove demo.localhost");
  });

  it("holds the name while a command that refuses a signal still runs", async () => {
    const { cwd, stateDir, invoke } = await setupCliFixture();
    const observed = path.join(cwd, "claims.json");
    const refused = path.join(cwd, "refused");
    const script = path.join(cwd, "child.mjs");
    await writeFile(script, `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(path.join(cwd, "started"))}, "");
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(refused)})) return;
        clearInterval(timer);
        setTimeout(() => { writeFileSync(${JSON.stringify(observed)}, readFileSync(${JSON.stringify(path.join(stateDir, "local-names.json"))})); process.exit(7); }, 200);
      }, 20);
    `);
    // Node reports a refused signal as an error event on the child, as for one started with sudo.
    const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess) {
      writeFileSync(refused, "");
      this.emit("error", new Error("kill EPERM"));
      return false;
    });
    const abort = new AbortController();
    try {
      const running = invoke(["attach", "demo", "--port", "7377", "--tls", "none", "--", process.execPath, script], { signal: abort.signal });
      await vi.waitFor(() => { expect(existsSync(path.join(cwd, "started"))).toBe(true); }, { timeout: 10_000 });
      abort.abort();
      const result = await running;
      expect(result).toMatchObject({ code: 7, stderr: expect.stringContaining("kill EPERM") });
      expect(JSON.parse(await readFile(observed, "utf8")).claims).toMatchObject([{ hostname: "demo.localhost" }]);
    } finally {
      kill.mockRestore();
    }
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

    const routesFile = path.join(stateDir, "proxy-routes.json");
    const routes = await readFile(routesFile, "utf8");
    await writeFile(routesFile, "{");
    const unreadable = await invoke(["doctor", "--json"]);
    expect(unreadable.code).toBe(1);
    expect(JSON.parse(unreadable.stdout).diagnostics).toEqual([expect.objectContaining({ code: "DEVFN_ATTACH_INSPECT_FAILED", severity: "error" })]);
    await writeFile(routesFile, routes);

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
    const conflictPayload = JSON.parse(upConflict.stdout) as { ok: boolean; error: { code: string; message: string; details?: Record<string, unknown> } };
    expect(conflictPayload).toMatchObject({
      ok: false,
      error: {
        code: "DEVFN_LOCAL_NAME_HELD",
        message: expect.stringMatching(/devfn attach.*stopping that process/i),
        details: expect.objectContaining({ holderKind: "attach", holderPid: process.pid }),
      },
    });
    expect(conflictPayload.error.message).not.toContain("devfn down");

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

    // Case 1: reclaimed by devfn ports gc (while status/url stay read-only and do not mutate routes).
    const child1 = spawnSleeper();
    await once(child1, "spawn");
    const sig1 = (await processBirthSignature(child1.pid!))!;
    const held1 = await attach({ name: "demo", port: upstreamPort, tls: "none", stateDir, holder: { pid: child1.pid!, birthSignature: sig1 }, registerExitHandlers: false });
    await stopChild(child1);

    // Read-only status/url must not remove routes or rewrite local-names.json.
    await invoke(["status", "--json"]);
    expect((JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8")) as { claims: unknown[] }).claims).toHaveLength(1);
    expect(await new CaddyProxyController(stateDir).routes()).toHaveLength(1);

    const gcRes = await invoke(["ports", "gc", "--json"]);
    expect(gcRes.code).toBe(0);
    expect(JSON.parse(gcRes.stdout)).toMatchObject({ ok: true, recoveredRoutes: expect.arrayContaining([held1.instanceId]) });
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(stateDir).routes()).toEqual([]);

    // Case 2: reclaimed by devfn doctor.
    const child2 = spawnSleeper();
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

  it("handles an attachment named constructor in devfn url and honors pre-aborted signals in wrapped mode", async () => {
    const { cwd, stateDir, ports, invoke } = await setupCliFixture();
    const upstreamPort = await startUpstream();
    const handle = await attach({ name: "constructor", port: upstreamPort, tls: "none", stateDir, registerExitHandlers: false });
    cleanups.push(() => handle.release());

    const allUrls = await invoke(["url", "--json"]);
    expect(allUrls.code).toBe(0);
    expect(JSON.parse(allUrls.stdout).urls.constructor).toBe(`http://constructor.localhost:${ports.httpPort}`);

    const oneUrl = await invoke(["url", "constructor", "--json"]);
    expect(oneUrl.code).toBe(0);
    expect(JSON.parse(oneUrl.stdout)).toMatchObject({ ok: true, name: "constructor", url: `http://constructor.localhost:${ports.httpPort}` });
    await handle.release();

    const marker = path.join(cwd, "should-not-run");
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await invoke(["attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--", process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], { signal: aborted.signal });
    expect(cancelled.code).toBe(1);
    expect(await readdir(cwd)).not.toContain("should-not-run");
  });

  it.skipIf(process.platform === "win32")("keeps standalone CLI subprocess alive until SIGTERM and preserves stdin in wrapped --json mode", async () => {
    const { cwd, stateDir, ports } = await setupCliFixture();
    const upstreamPort = await startUpstream();

    // 1. Standalone CLI subprocess stays alive rather than exiting with code 13, then cleans up on SIGTERM.
    const standalone = spawn(process.execPath, [...sourceCli, "attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--state-dir", stateDir], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => stopChild(standalone));
    let standaloneOut = "";
    let standaloneErr = "";
    await new Promise<void>((resolve, reject) => {
      standalone.stdout.on("data", (chunk: Buffer) => { standaloneOut += chunk.toString(); if (standaloneOut.includes("demo.localhost")) resolve(); });
      standalone.stderr.on("data", (chunk: Buffer) => { standaloneErr += chunk.toString(); });
      standalone.once("exit", (code, signal) => reject(new Error(`standalone exited prematurely (${code}/${signal}): ${standaloneErr}`)));
    });
    expect(standaloneOut.trim()).toBe(`http://demo.localhost:${ports.httpPort}`);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(standalone.exitCode).toBeNull();
    expect((JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8")) as { claims: unknown[] }).claims).toHaveLength(1);
    const standaloneExited = once(standalone, "exit");
    standalone.kill("SIGTERM");
    const [standaloneCode] = await standaloneExited;
    expect(standaloneCode).toBe(0);
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(stateDir).routes()).toEqual([]);

    // 2. Wrapped --json mode preserves piped stdin for the child process.
    const stdinProbe = path.join(cwd, "stdin.txt");
    const wrapped = spawn(
      process.execPath,
      [...sourceCli, "attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--json", "--state-dir", stateDir, "--", process.execPath, "-e", `let d=''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => require('node:fs').writeFileSync(${JSON.stringify(stdinProbe)}, d));`],
      { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
    );
    cleanups.push(() => stopChild(wrapped));
    let wrappedOut = "";
    wrapped.stdout.on("data", (chunk: Buffer) => { wrappedOut += chunk.toString(); });
    wrapped.stdin.end("hello-from-stdin");
    const [wrappedCode] = await once(wrapped, "exit");
    expect(wrappedCode).toBe(0);
    expect(JSON.parse(wrappedOut)).toMatchObject({ ok: true, exitCode: 0, hostname: "demo.localhost" });
    expect(await readFile(stdinProbe, "utf8")).toBe("hello-from-stdin");
  }, 30_000);

  it.skipIf(process.platform === "win32").each([
    ["Ctrl-C", "ctrl-c", "SIGINT", 1500],
    ["SIGTERM sent to devfn", "SIGTERM", "SIGTERM", 1500],
    ["SIGHUP sent to devfn", "SIGHUP", "SIGHUP", 1500],
    ["a hangup of the whole job", "group-hangup", "SIGHUP", 1500],
    // These shutdowns outlast the 5 s hangup grace period, so a hangup that is wrongly kept would be recorded.
    ["each of two SIGHUPs sent to devfn", "SIGHUP,received,SIGHUP", "SIGHUP,SIGHUP", 8000],
    ["only SIGTERM when it follows a waiting SIGHUP", "SIGHUP,pause,SIGTERM", "SIGTERM", 7000],
    ["only SIGTERM when a SIGHUP follows it", "SIGTERM,received,SIGHUP", "SIGTERM", 7000],
  ])("on a terminal, delivers %s to a wrapped child exactly once", async (_label, steps, expected, shutdownMs) => {
    const { cwd, stateDir } = await setupCliFixture();
    const upstreamPort = await startUpstream();
    const childScript = path.join(cwd, "signal-recorder.mjs");
    await writeFile(childScript, `
      import { closeSync, openSync, writeFileSync } from "node:fs";
      try { closeSync(openSync("/dev/tty", "r")); writeFileSync(process.env.TTY_FILE, "ok"); }
      catch (error) { writeFileSync(process.env.TTY_FILE, String(error && error.code)); }
      const received = [];
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => {
        received.push(name);
        process.stdout.write("CHILD_RECEIVED\\n");
        // A slow shutdown, long enough for a second signal to arrive.
        if (received.length === 1) setTimeout(() => {
          writeFileSync(process.env.SIGNALS_FILE, received.join(","));
          process.exit(0);
        }, ${shutdownMs});
      });
      process.stdout.write("CHILD_READY\\n");
      setInterval(() => {}, 1000);
    `);

    const signalsFile = path.join(cwd, "signals.txt");
    const ttyFile = path.join(cwd, "tty.txt");
    const py = [
      "import os, pty, select, signal, sys, time",
      "pid, master = pty.fork()",
      "if pid == 0:",
      "    os.execvp(sys.argv[2], sys.argv[2:])",
      "buf = b''",
      "def read_until(text):",
      "    global buf",
      "    deadline = time.time() + 15",
      "    while text not in buf and time.time() < deadline:",
      "        r, _, _ = select.select([master], [], [], 0.1)",
      "        if r:",
      "            try: buf += os.read(master, 4096)",
      "            except OSError: break",
      "read_until(b'CHILD_READY')",
      "for step in sys.argv[1].split(','):",
      "    if step == 'ctrl-c': os.write(master, b'\\x03')",
      // devfn leads the session here, so its process group is the terminal's foreground job.
      "    elif step == 'group-hangup': os.killpg(pid, signal.SIGHUP)",
      "    elif step == 'received': read_until(b'CHILD_RECEIVED')",
      "    elif step == 'pause': time.sleep(0.5)",
      "    else: os.kill(pid, getattr(signal, step))",
      // Keep draining the terminal: macOS holds a closing tty until its output is read.
      "while True:",
      "    done, status = os.waitpid(pid, os.WNOHANG)",
      "    if done: break",
      "    r, _, _ = select.select([master], [], [], 0.1)",
      "    if r:",
      "        try: buf += os.read(master, 4096)",
      "        except OSError: pass",
      "sys.stderr.write(buf.decode(errors='replace'))",
      "os.close(master)",
      "sys.exit(os.waitstatus_to_exitcode(status))",
    ].join("\n");
    const runner = spawn("python3", [
      "-c", py, steps,
      process.execPath, ...sourceCli,
      "attach", "demo", "--port", String(upstreamPort), "--tls", "none", "--state-dir", stateDir,
      "--", process.execPath, childScript,
    ], { cwd, env: { ...process.env, SIGNALS_FILE: signalsFile, TTY_FILE: ttyFile }, stdio: ["ignore", "ignore", "pipe"] });
    cleanups.push(() => stopChild(runner));
    let terminal = "";
    runner.stderr.on("data", (chunk: Buffer) => { terminal += chunk.toString(); });
    const [code] = await once(runner, "exit");
    expect(code, terminal).toBe(0);
    // The wrapped command keeps devfn's controlling terminal (password prompts and TUIs open /dev/tty).
    expect(await readFile(ttyFile, "utf8")).toBe("ok");
    expect(await readFile(signalsFile, "utf8")).toBe(expected);
    expect(JSON.parse(await readFile(path.join(stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
  }, 30_000);

  it("reports attach reclaim failure as a doctor diagnostic instead of aborting", async () => {
    const { root, stateDir, invoke } = await setupCliFixture();
    const upstreamPort = await startUpstream();
    const child = spawnSleeper();
    await once(child, "spawn");
    const sig = (await processBirthSignature(child.pid!))!;
    await attach({ name: "demo", port: upstreamPort, tls: "none", stateDir, holder: { pid: child.pid!, birthSignature: sig }, registerExitHandlers: false });
    await stopChild(child);

    // Break the fake caddy stub so proxy.removeInstance throws during doctor reclaim.
    await writeFile(path.join(root, "tools", "caddy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const doctorRes = await invoke(["doctor", "--json"]);
    expect(doctorRes.code).toBe(1);
    expect(JSON.parse(doctorRes.stdout)).toMatchObject({
      ok: false,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "DEVFN_ATTACH_RECLAIM_FAILED", severity: "error" })]),
    });
  }, 30_000);
});
