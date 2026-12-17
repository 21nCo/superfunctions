import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);
const cli = path.join(path.resolve(import.meta.dirname, ".."), "dist", "index.js");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A process that records its PID and never serves its port, so readiness waits out its (long) deadline. */
const neverReady = (pidFile: string, shutdownTimeoutMs = 2_000) => ({ adapter: "command", command: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => undefined, 1000);`],
  ports: ["web"], shutdownTimeoutMs, health: { type: "tcp", port: "web", timeoutMs: 120_000 } });
const ready = { adapter: "command", command: [process.execPath, "-e", "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1')"], ports: ["web"] };

async function project(web: unknown) {
  const cwd = tempDir("devfn-interrupt-");
  const stateDir = path.join(cwd, "state");
  await mkdir(stateDir, { mode: 0o700 });
  const configure = async (value: unknown) => await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "interrupt-fixture" }, ports: { web: {} },
    processes: { web: value }, profiles: { default: { processes: ["web"] } } }));
  await configure(web);
  return { cwd, stateDir, configure };
}

interface Result { code: number | null; signal: NodeJS.Signals | null; value: Record<string, any>; elapsed: number }

function devfn(cwd: string, stateDir: string, ...args: string[]) {
  const started = performance.now();
  const child = spawn(process.execPath, [cli, ...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const done = once(child, "exit").then(([code, signal]): Result => ({ code, signal, value: output.trim() ? JSON.parse(output) : {}, elapsed: performance.now() - started }));
  void done.catch(() => undefined);
  return { child, done };
}
const run = async (cwd: string, stateDir: string, ...args: string[]) => await devfn(cwd, stateDir, ...args).done;

async function pidOf(file: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text) return Number(text);
    await sleep(100);
  }
  throw new Error(`${file} never appeared`);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function expectCleanStart(cwd: string, stateDir: string, pid: number) {
  expect(alive(pid), "the never-ready process is gone").toBe(false);
  expect((await run(cwd, stateDir, "ports")).value.allocations, "no lease remains").toEqual([]);
  const status = await run(cwd, stateDir, "status");
  expect(status.value).toMatchObject({ state: "failed" });
  expect(status.value.routes ?? []).toEqual([]);
}

/** The runtime's stable receipt, found beside its process logs. */
async function receiptOf(cwd: string, stateDir: string, ...args: string[]): Promise<Record<string, any>> {
  const status = await run(cwd, stateDir, "status", ...args);
  return JSON.parse(await readFile(path.join(path.dirname(status.value.processes[0].logPath), "..", "receipt.json"), "utf8"));
}

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("rolls back an up interrupted by %s during the readiness wait, and the next up starts at once", async (signal) => {
  const pidFile = path.join(tempDir("devfn-interrupt-pid-"), "pid");
  const { cwd, stateDir, configure } = await project(neverReady(pidFile));
  const running = devfn(cwd, stateDir, "up");
  const pid = await pidOf(pidFile);
  await sleep(300);
  const interrupted = performance.now();
  running.child.kill(signal);
  const result = await running.done;
  expect(performance.now() - interrupted, "exits within the shutdown timeout plus 5 s").toBeLessThan(7_000);
  expect(result.code).toBe(1);
  expect(result.value).toMatchObject({ ok: false, error: { code: "DEVFN_START_INTERRUPTED", details: { signal, cleanup: { errors: [] } } } });
  await expectCleanStart(cwd, stateDir, pid);
  expect(await receiptOf(cwd, stateDir)).toMatchObject({ state: "failed", error: { code: "DEVFN_START_INTERRUPTED" } });
  await configure(ready);
  const next = await run(cwd, stateDir, "up");
  expect(next.value).toMatchObject({ ok: true, state: "ready" });
  await run(cwd, stateDir, "down");
}, 60_000);

it.skipIf(process.platform === "win32")("fails up --timeout with DEVFN_START_TIMEOUT and the same cleanup", async () => {
  const pidFile = path.join(tempDir("devfn-interrupt-pid-"), "pid");
  const { cwd, stateDir, configure } = await project(neverReady(pidFile));
  const result = await run(cwd, stateDir, "up", "--timeout", "2");
  const pid = await pidOf(pidFile);
  expect(result.elapsed).toBeLessThan(2_000 + 2_000 + 8_000);
  expect(result.code).toBe(1);
  expect(result.value).toMatchObject({ ok: false, error: { code: "DEVFN_START_TIMEOUT", details: { timeoutSeconds: 2, cleanup: { errors: [] } } } });
  await expectCleanStart(cwd, stateDir, pid);
  expect(await receiptOf(cwd, stateDir)).toMatchObject({ state: "failed", error: { code: "DEVFN_START_TIMEOUT" } });
  await configure(ready);
  expect((await run(cwd, stateDir, "up")).value).toMatchObject({ ok: true, state: "ready" });
  await run(cwd, stateDir, "down");
}, 60_000);

it.skipIf(process.platform === "win32")("interrupts a named runtime without touching the default runtime", async () => {
  const pidFile = path.join(tempDir("devfn-interrupt-pid-"), "pid");
  const { cwd, stateDir, configure } = await project(ready);
  const first = await run(cwd, stateDir, "up");
  expect(first.value).toMatchObject({ ok: true, state: "ready" });
  const defaultPid = first.value.processes[0].pid as number;
  await configure(neverReady(pidFile));
  const running = devfn(cwd, stateDir, "up", "--runtime", "side");
  const pid = await pidOf(pidFile);
  await sleep(300);
  running.child.kill("SIGTERM");
  expect((await running.done).value).toMatchObject({ ok: false, error: { code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGTERM" } } });
  expect(alive(pid)).toBe(false);
  expect((await run(cwd, stateDir, "status", "--runtime", "side")).value).toMatchObject({ state: "failed" });
  // The default runtime keeps its process and leases; its manifest digest differs now, so only its process and lease are compared.
  expect(alive(defaultPid)).toBe(true);
  const kept = (await run(cwd, stateDir, "status")).value;
  expect(kept.processes[0]).toMatchObject({ pid: defaultPid, state: "running" });
  expect(kept.allocations).toMatchObject([{ state: "active" }]);
  await configure(ready);
  await run(cwd, stateDir, "down");
}, 60_000);

it.skipIf(process.platform === "win32")("records that a restart interrupted after the old runtime stopped did not restore it", async () => {
  const pidFile = path.join(tempDir("devfn-interrupt-pid-"), "pid");
  const { cwd, stateDir, configure } = await project(ready);
  expect((await run(cwd, stateDir, "up")).value).toMatchObject({ ok: true, state: "ready" });
  await configure(neverReady(pidFile));
  const running = devfn(cwd, stateDir, "restart");
  const pid = await pidOf(pidFile);
  await sleep(300);
  running.child.kill("SIGTERM");
  const result = await running.done;
  expect(result.value).toMatchObject({ ok: false, error: { code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGTERM", priorStopped: true } } });
  expect(result.value.error.message).toContain("was not restarted");
  expect(alive(pid)).toBe(false);
  const receipt = await receiptOf(cwd, stateDir);
  expect(receipt).toMatchObject({ state: "failed", error: { code: "DEVFN_START_INTERRUPTED" } });
  expect(receipt.error.message).toContain("not restored");
  await configure(ready);
  expect((await run(cwd, stateDir, "up")).value).toMatchObject({ ok: true, state: "ready" });
  await run(cwd, stateDir, "down");
}, 60_000);

it("rejects --timeout for commands other than up and restart and non-positive values", async () => {
  const { cwd, stateDir } = await project(ready);
  expect((await run(cwd, stateDir, "status", "--timeout", "5")).value).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_INVALID" } });
  for (const value of ["0", "-1", "abc", "1e3"]) expect((await run(cwd, stateDir, "up", "--timeout", value)).value, value).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_INVALID" } });
});

it.skipIf(process.platform === "win32")("exits promptly after --timeout although a command health probe hangs", async () => {
  const { cwd, stateDir } = await project({ adapter: "command", command: [process.execPath, "-e", "setInterval(() => undefined, 1000)"], ports: ["web"], shutdownTimeoutMs: 1_000,
    health: { type: "command", command: ["sleep", "30"], timeoutMs: 120_000 } });
  const result = await run(cwd, stateDir, "up", "--timeout", "2");
  expect(result.value).toMatchObject({ ok: false, error: { code: "DEVFN_START_TIMEOUT" } });
  expect(result.value.error.message).toContain("What it started was rolled back.");
  expect(result.elapsed).toBeLessThan(10_000);
}, 60_000);
