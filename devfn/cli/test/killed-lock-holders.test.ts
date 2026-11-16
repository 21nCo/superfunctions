import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

import { runCli } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

// Removed after each test, together with any process still running from them.
const tempDir = temporaryDirectories(afterEach);
const packageDir = path.resolve(import.meta.dirname, "..");
const REGISTRY_LOCK_TIMEOUT_MS = 10_000;
const PROXY_LOCK_TIMEOUT_MS = 30_000;
const TRUST_DEADLINE_MS = 10_000;

/**
 * Run a DevFn command in another process that takes a lock through DevFn's
 * own code and holds it: the script prints "held" once it holds the lock.
 */
async function holder(script: string, ...args: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `${script}\nsetInterval(() => undefined, 1_000);`, ...args], { cwd: packageDir, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("held")) resolve(); });
    child.once("exit", (code) => reject(new Error(`The lock holder exited (${code}) before holding its lock: ${stderr}`)));
  });
  return child;
}

async function killed(child: ChildProcess): Promise<void> {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
}

async function devfn(cwd: string, stateDir: string, ...args: string[]): Promise<{ code: number; value: Record<string, any>; elapsed: number }> {
  let output = "";
  const started = Date.now();
  const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { output += text; }, stderr: () => undefined });
  return { code, value: JSON.parse(output) as Record<string, any>, elapsed: Date.now() - started };
}

async function project(): Promise<{ cwd: string; stateDir: string }> {
  const cwd = tempDir("devfn-killed-lock-");
  await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "killed-lock-fixture" }, ports: { web: {} },
    processes: { web: { adapter: "command", command: [process.execPath, "-e", "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1')"], ports: ["web"] } },
    profiles: { default: { processes: ["web"] } } }));
  const stateDir = path.join(cwd, "state");
  await mkdir(stateDir, { mode: 0o700 });
  return { cwd, stateDir };
}

const recordedPid = async (lock: string) => (JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8")) as { pid: number }).pid;

it("starts within the registry lock timeout after a command holding the registry lock was killed", async () => {
  const { cwd, stateDir } = await project();
  // The transaction holds the routing lock and registry.json.lock.
  const child = await holder(`
    import { FilePortRegistry } from "@devfn/ports";
    const registry = new FilePortRegistry(process.argv[1] + "/registry.json");
    registry.transaction(async () => { process.stdout.write("held\\n"); await new Promise(() => undefined); });`, stateDir);
  expect(await recordedPid(path.join(stateDir, "registry.json.lock"))).toBe(child.pid);
  await killed(child);
  const up = await devfn(cwd, stateDir, "up");
  expect(up, JSON.stringify(up.value)).toMatchObject({ code: 0, value: { state: "ready" } });
  expect(up.elapsed).toBeLessThan(REGISTRY_LOCK_TIMEOUT_MS);
  expect((await devfn(cwd, stateDir, "down")).code).toBe(0);
}, 60_000);

it("takes proxy.lock over within the proxy lock timeout after a command holding it was killed", async () => {
  const { cwd, stateDir } = await project();
  await writeFile(path.join(cwd, "credentials.json"), "{}", { mode: 0o600 });
  const child = await holder(`
    import { withFileLock } from "@devfn/ports";
    withFileLock(process.argv[1] + "/proxy.lock", async () => { process.stdout.write("held\\n"); await new Promise(() => undefined); });`, stateDir);
  expect(await recordedPid(path.join(stateDir, "proxy.lock"))).toBe(child.pid);
  await killed(child);
  // Registering a tunnel binding takes proxy.lock.
  const register = await devfn(cwd, stateDir, "tunnel", "register", "preview", "--domain", "tunnel.example.test", "--account-id", "a".repeat(32), "--zone-id", "b".repeat(32),
    "--tunnel-id", "00000000-0000-4000-8000-000000000001", "--credentials-file", "credentials.json", "--api-token-env", "DEVFN_FIXTURE_TOKEN", "--nonproduction");
  expect(register, JSON.stringify(register.value)).toMatchObject({ code: 0, value: { binding: { name: "preview" } } });
  expect(register.elapsed).toBeLessThan(PROXY_LOCK_TIMEOUT_MS);
  expect(await readdir(stateDir)).not.toContain("proxy.lock");
}, 60_000);

it("trusts within the trust deadline after a command holding the trust lock was killed", async () => {
  const { cwd, stateDir } = await project();
  // The holder stalls inside the trust lock, reading a manifest that is a FIFO no one writes.
  const manifest = path.join(cwd, "stalled.json");
  await promisify(execFile)("mkfifo", [manifest]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { trustProject } from "@devfn/config";
    await trustProject(process.argv[1], process.argv[2], process.argv[3]);`, cwd, manifest, stateDir], { cwd: packageDir, stdio: "ignore" });
  try {
    const lock = path.join(stateDir, "trust.lock");
    const entries = async () => await readdir(lock).catch(() => [] as string[]);
    await expect.poll(async () => (await entries()).filter((name) => name.endsWith(".ticket")).length, { timeout: 10_000 }).toBe(1);
    await expect.poll(async () => (await entries()).some((name) => name.endsWith(".choosing")), { timeout: 10_000 }).toBe(false);
    await killed(child);
    const status = await devfn(cwd, stateDir, "status");
    expect(status, JSON.stringify(status.value)).toMatchObject({ code: 0, value: { ok: true } });
    expect(status.elapsed).toBeLessThan(TRUST_DEADLINE_MS);
    expect(await entries()).toEqual([]);
  } finally { if (child.exitCode === null && child.signalCode === null) await killed(child); }
}, 60_000);

it("still times out behind a live holder and names the lock, its holder and live", async () => {
  const { cwd, stateDir } = await project();
  const child = await holder(`
    import { withFileLock } from "@devfn/ports";
    withFileLock(process.argv[1] + "/registry.json.lock", async () => { process.stdout.write("held\\n"); await new Promise(() => undefined); });`, stateDir);
  try {
    const up = await devfn(cwd, stateDir, "up");
    expect(up).toMatchObject({ code: 1, value: { error: { code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: child.pid, holderState: "live" } } } });
    expect(up.value.error.message).toContain("registry.json.lock");
    expect(up.value.error.message).not.toContain(stateDir);
    expect(await recordedPid(path.join(stateDir, "registry.json.lock"))).toBe(child.pid);
  } finally { await killed(child); }
}, 60_000);
