import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);
const packageDir = path.resolve(import.meta.dirname, "..");
const cli = path.join(packageDir, "dist", "index.js");
const execute = promisify(execFile);

function holder(script: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { cwd: packageDir, stdio: "ignore" });
  const exited = once(child, "exit");
  // The test may still be waiting for a lock record when spawning fails.
  void exited.catch(() => undefined);
  return { child, exited };
}

async function killHolder({ child, exited }: { child: ChildProcess; exited: Promise<unknown[]> }) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  const [, signal] = await exited;
  return signal;
}

async function devfn(cwd: string, stateDir: string, command: string, timeout: number) {
  const started = performance.now();
  const result = await execute(process.execPath, [cli, command, "--trust", "--json", "--state-dir", stateDir], { cwd, timeout })
    .then(({ stdout }) => ({ code: 0, stdout }), (error: unknown) => {
      const failed = error as { code?: unknown; stdout?: string };
      if (typeof failed.code !== "number" || !failed.stdout) throw error;
      return { code: failed.code, stdout: failed.stdout };
    });
  return { code: result.code, value: JSON.parse(result.stdout), elapsed: performance.now() - started };
}

async function project(proxy = false) {
  const cwd = tempDir("devfn-killed-lock-");
  await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "killed-lock-fixture" }, ports: { web: {} },
    processes: { web: { adapter: "command", command: [process.execPath, "-e", "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1')"], ports: ["web"] } },
    profiles: { default: { processes: ["web"], proxy } } }));
  const stateDir = path.join(cwd, "state");
  await mkdir(stateDir, { mode: 0o700 });
  return { cwd, stateDir };
}

const recordedPid = async (record: string): Promise<number | undefined> => {
  try { return (JSON.parse(await readFile(record, "utf8")) as { pid: number }).pid; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
};

const registryHolder = `
  import { FilePortRegistry } from "@devfn/ports";
  const registry = new FilePortRegistry(process.argv[1] + "/registry.json");
  setInterval(() => undefined, 1_000);
  await registry.transaction(async () => await new Promise(() => undefined));`;

const proxyHolder = `
  import { CaddyProxyController } from "@devfn/proxy";
  await new CaddyProxyController(process.argv[1]).routes();`;

it.skipIf(process.platform === "win32").each([
  { lock: "registry.json.lock", script: registryHolder, timeout: 10_000, proxy: false },
  { lock: "proxy.lock", script: proxyHolder, timeout: 30_000, proxy: true },
])("starts within the $lock timeout after killing its holder", async ({ lock, script, timeout, proxy }) => {
  const { cwd, stateDir } = await project(proxy);
  // Stall the proxy controller while it reads routes under proxy.lock.
  const routes = path.join(stateDir, "proxy-routes.json");
  if (proxy) await execute("mkfifo", [routes], { timeout: 5_000 });
  const running = holder(script, stateDir);
  try {
    const owner = path.join(stateDir, lock, "owner.json");
    expect(running.child.pid).toBeDefined();
    await expect.poll(() => recordedPid(owner), { timeout: 5_000 }).toBe(running.child.pid);
    expect(await killHolder(running)).toBe("SIGKILL");
    if (proxy) await unlink(routes);
    // The empty proxy profile still takes proxy.lock, without starting Caddy.
    const up = await devfn(cwd, stateDir, "up", timeout);
    try {
      expect(up, JSON.stringify(up.value)).toMatchObject({ code: 0, value: { state: "ready" } });
      expect(up.elapsed).toBeLessThan(timeout);
      expect(await recordedPid(owner)).toBeUndefined();
    } finally {
      if (up.code === 0) expect((await devfn(cwd, stateDir, "down", 15_000)).code).toBe(0);
    }
  } finally { await killHolder(running); }
}, 60_000);

it.skipIf(process.platform === "win32")("trusts within ten seconds after killing the trust ticket holder", async () => {
  const { cwd, stateDir } = await project();
  // Stall trustProject inside the lock, reading a manifest that no one writes.
  const manifest = path.join(cwd, "stalled.json");
  await execute("mkfifo", [manifest], { timeout: 5_000 });
  const running = holder(`
    import { trustProject } from "@devfn/config";
    await trustProject(process.argv[1], process.argv[2], process.argv[3]);`, cwd, manifest, stateDir);
  try {
    const lock = path.join(stateDir, "trust.lock");
    const entries = async () => await readdir(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    await expect.poll(async () => (await entries()).map((name) => path.extname(name)), { timeout: 5_000 }).toEqual([".ticket"]);
    const [ticket] = await entries();
    expect(await recordedPid(path.join(lock, ticket))).toBe(running.child.pid);
    expect(await killHolder(running)).toBe("SIGKILL");
    const status = await devfn(cwd, stateDir, "status", 10_000);
    expect(status, JSON.stringify(status.value)).toMatchObject({ code: 0, value: { ok: true } });
    expect(status.elapsed).toBeLessThan(10_000);
    expect(await entries()).toEqual([]);
  } finally { await killHolder(running); }
}, 30_000);

it.skipIf(process.platform === "win32").each([
  { lock: "registry.json.lock", proxy: false, processTimeout: 30_000 },
  { lock: "proxy.lock", proxy: true, processTimeout: 100_000 },
])("reports the lock basename and PID when up times out behind a live $lock holder", async ({ lock, proxy, processTimeout }) => {
  const { cwd, stateDir } = await project(proxy);
  // Holding only proxy.lock lets the proxy case pass preflight and fail
  // inside startup, where DevFn wraps the timeout with cleanup details.
  const running = holder(`
    import { withFileLock } from "@devfn/ports";
    setInterval(() => undefined, 1_000);
    await withFileLock(process.argv[1], async () => await new Promise(() => undefined));`, path.join(stateDir, lock));
  let up: Awaited<ReturnType<typeof devfn>> | undefined;
  try {
    const owner = path.join(stateDir, lock, "owner.json");
    expect(running.child.pid).toBeDefined();
    await expect.poll(() => recordedPid(owner), { timeout: 5_000 }).toBe(running.child.pid);
    // Allow time outside the lock wait for startup, cleanup and JSON output.
    up = await devfn(cwd, stateDir, "up", processTimeout);
    const causeCode = "DEVFN_REGISTRY_LOCK_TIMEOUT";
    const lockDetails = { lock, holderPid: running.child.pid, holderState: "live" };
    const expectedError = proxy
      ? { code: "DEVFN_START_FAILED", details: { causeCode, causeDetails: lockDetails, cleanup: { stoppedProcesses: ["web"] } } }
      : { code: causeCode, details: lockDetails };
    expect(up).toMatchObject({ code: 1, value: { error: expectedError } });
    expect(up.value.error.message).toContain(lock);
    expect(up.value.error.message).not.toContain(stateDir);
    expect(await recordedPid(owner)).toBe(running.child.pid);
  } finally {
    await killHolder(running);
    if (up?.code === 0 || up?.value.error?.code === "DEVFN_START_FAILED") expect((await devfn(cwd, stateDir, "down", 15_000)).code).toBe(0);
  }
}, 130_000);
