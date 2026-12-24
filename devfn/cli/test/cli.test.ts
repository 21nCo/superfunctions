import { readFileSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilePortRegistry, isPortAvailable } from "@devfn/ports";
import { processBirthSignature, processExists, validateDevFnConfig } from "@devfn/config";
import { DevFnOrchestrator, readReceipt, resolveInstanceIdentity, writeReceipt } from "@devfn/core";
import { runCli } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

// Removed after each test, whether it passes, fails or times out.
const tempDir = temporaryDirectories(afterEach);

// Runs once, right after the CLI's own lstat of `path` or right after resolveContainedPath returns `path`, to plant an
// entry while init runs (CLI-24). With `noFollow` false the POSIX CLI sees no O_NOFOLLOW. Opens for writing
// of a path ending in `readOnlyMount` fail with EROFS, as on a read-only mount.
const fsHook = vi.hoisted(() => {
  const hook = { call: "lstat" as "lstat" | "resolveContainedPath", path: "", run: undefined as undefined | (() => Promise<void>), noFollow: true, readOnlyMount: undefined as string | undefined };
  async function fire(call: typeof hook.call, target: unknown) {
    const run = hook.run;
    if (run === undefined || hook.call !== call || String(target) !== hook.path) return;
    hook.run = undefined;
    await run();
  }
  return Object.assign(hook, { fire });
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    try {
      return await actual.lstat(...args);
    } finally {
      await fsHook.fire("lstat", args[0]);
    }
  }) as typeof actual.lstat;
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const [target, flags] = args;
    const writes = typeof flags === "number" && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) !== 0;
    if (writes && fsHook.readOnlyMount !== undefined && String(target).endsWith(fsHook.readOnlyMount)) {
      throw Object.assign(new Error(`EROFS: read-only file system, open '${String(target)}'`), { code: "EROFS" });
    }
    return actual.open(...args);
  }) as typeof actual.open;
  // The real constants are frozen, so a copy with a getter stands in for them.
  const constants = { ...actual.constants, get O_NOFOLLOW() { return fsHook.noFollow ? actual.constants.O_NOFOLLOW : undefined; } };
  return { ...actual, constants, lstat, open, default: { ...actual, constants, lstat, open } };
});

vi.mock("@devfn/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/config")>();
  const resolveContainedPath: typeof actual.resolveContainedPath = async (...args) => {
    const resolved = await actual.resolveContainedPath(...args);
    await fsHook.fire("resolveContainedPath", resolved);
    return resolved;
  };
  return { ...actual, resolveContainedPath };
});

afterEach(() => {
  Object.assign(fsHook, { run: undefined, noFollow: true, readOnlyMount: undefined });
});

// File permission cases need POSIX modes and a user that they apply to.
const posixNonRoot = process.platform !== "win32" && process.getuid?.() !== 0;

async function runInit(cwd: string): Promise<{ code: number; error?: { code: string; message: string } }> {
  let stdout = "";
  const code = await runCli(["init", "--yes", "--json"], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
  return { code, error: JSON.parse(stdout).error };
}

/**
 * A sample repository and a disposable file outside it. An `existing` outside target holds "outside\n", an `unopenable`
 * one too but with mode 0; a `dangling` one does not exist. `plant(name)` links `name` in the repository to that target.
 */
async function initLinkFixture(kind: "existing" | "unopenable" | "dangling" = "existing") {
  const cwd = tempDir("devfn-init-");
  const outside = path.join(tempDir("devfn-outside-"), "target");
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
  if (kind !== "dangling") await writeFile(outside, "outside\n", { encoding: "utf8", mode: kind === "unopenable" ? 0 : 0o666 });
  return {
    cwd,
    plant: (name: string) => symlink(outside, path.join(cwd, name)),
    async expectOutsideUntouched() {
      if (kind === "unopenable") await chmod(outside, 0o600);
      if (kind !== "dangling") expect(await readFile(outside, "utf8")).toBe("outside\n");
      else await expect(access(outside)).rejects.toMatchObject({ code: "ENOENT" });
    },
  };
}

async function withListenerTools<T>(action: () => Promise<T>): Promise<T> {
  const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-tools-"));
  if (process.platform !== "win32") await symlink("/bin/ps", path.join(toolsDir, "ps"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = toolsDir;
    return await action();
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(toolsDir, { recursive: true, force: true });
  }
}

/** The JSON fields these tests read from a CLI result. */
interface CliResult { error?: { message: string }; state?: string; invocationId?: string; allocations?: Array<{ port: number }> }

describe("devfn CLI", () => {
  it("prints its package version for --version", async () => {
    let output = "";
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(await runCli(["--version"], { stdout: (text) => { output += text; }, stderr: () => undefined })).toBe(0);
    expect(output).toBe(`${manifest.version}\n`);
    let json = "";
    expect(await runCli(["--version", "--json"], { stdout: (text) => { json += text; }, stderr: () => undefined })).toBe(0);
    expect(JSON.parse(json)).toEqual({ ok: true, version: manifest.version });
  });

  it("reports the OAuth relay and refuses to start it for a domain this repository has not registered", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-oauth-relay-cli-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-oauth-relay-state-"));
    try {
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, profiles: { default: {} } }));
      const run = async (...args: string[]) => {
        let output = "";
        const code = await runCli(["oauth-relay", ...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { output += text; }, stderr: () => undefined });
        return { code, result: JSON.parse(output) as Record<string, unknown> };
      };
      expect(await run("status")).toEqual({ code: 0, result: { ok: true, relay: { running: false, routeActive: false, tickets: { valid: true, pending: 0 } } } });
      expect(await run("start", "dev.example.test")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_DOMAIN_UNREGISTERED" } } });
      expect(await run("start")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID" } } });
      // A malformed host label is refused as input, before any machine state is read.
      expect(await run("start", "dev.example.test", "--host", "Bad_Label")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_OAUTH_RELAY_REJECTED" } } });
      expect(await run("stop", "dev.example.test")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID" } } });
      expect(await run("restart")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID" } } });
      expect(await run("stop")).toEqual({ code: 0, result: { ok: true, stopped: false, routeRemoved: false } });
      // status and stop need no project: they run outside any repository, or after it is gone.
      await rm(path.join(cwd, "devfn.config.json"));
      expect(await run("status")).toMatchObject({ code: 0, result: { ok: true, relay: { running: false } } });
      expect(await run("stop")).toEqual({ code: 0, result: { ok: true, stopped: false, routeRemoved: false } });
      expect(await run("start", "dev.example.test")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_CONFIG_NOT_FOUND" } } });
    } finally { await rm(cwd, { recursive: true, force: true }); await rm(stateDir, { recursive: true, force: true }); }
  });

  it("rejects extra domains list arguments without reading machine state", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-domain-list-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-domain-state-"));
    try {
      // Reading this malformed registry would fail with another error.
      await writeFile(path.join(stateDir, "domains.json"), "{");
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, profiles: { default: {} } }));
      let output = "";
      expect(await runCli(["domains", "list", "typo", "--trust", "--json", "--state-dir", stateDir],
        { cwd, stdout: (text) => { output += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(output)).toMatchObject({ error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("no arguments") } });
    } finally { await rm(cwd, { recursive: true, force: true }); await rm(stateDir, { recursive: true, force: true }); }
  });

  it("rejects unavailable DNS-01 registration without changing machine state", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-domain-cli-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-domain-state-"));
    try {
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, profiles: { default: {} } }));
      let output = "";
      expect(await runCli(["domains", "register", "dev.example.test", "--tls", "dns-01", "--trust", "--json", "--state-dir", stateDir],
        { cwd, stdout: (text) => { output += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(output)).toMatchObject({ error: { code: "DEVFN_RUNTIME_INVALID" } });
      await expect(access(path.join(stateDir, "domains.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(cwd, { recursive: true, force: true }); await rm(stateDir, { recursive: true, force: true }); }
  });

  it("accepts --rerun-task only for starts and rejects an unknown task before any state exists", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-rerun-cli-"));
    const stateDir = path.join(cwd, "state");
    try {
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" },
        processes: { setup: { adapter: "command", command: ["node", "-e", "0"], task: {} } }, profiles: { default: { processes: ["setup"] } } }));
      const run = async (args: string[]) => {
        let stdout = "";
        const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
        return { code, value: JSON.parse(stdout) as { error?: { code: string; message: string } } };
      };
      // Commands dispatched before the manifest loads reject it as well.
      for (const command of [["status"], ["help"], ["init"], ["domains", "list"], ["oauth-relay", "status"]]) {
        expect(await run([...command, "--rerun-task", "setup"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: "--rerun-task applies only to up and restart." } } });
      }
      expect(await run(["up", "--rerun-task"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: "--rerun-task requires a value." } } });
      expect(await run(["up", "--rerun-task", "other"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("names no task") } } });
      // Trust is recorded, but no lifecycle, lease or task state.
      for (const created of ["registry.json", "tasks", "runtime-id"]) await expect(access(path.join(stateDir, created))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(path.join(cwd, ".devfn"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it("accepts --name only for starts and checks its shape before any state exists", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-name-cli-"));
    const stateDir = path.join(cwd, "state");
    try {
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, ports: { app: {}, api: {} },
        processes: { app: { adapter: "command", command: ["node", "-e", "0"], ports: ["app", "api"] } },
        profiles: { default: { processes: ["app"], proxy: true } }, hostnames: { app: { target: "app" }, api: { target: "api" } } }));
      const run = async (args: string[]) => {
        let stdout = "";
        const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
        return { code, value: JSON.parse(stdout) as { error?: { code: string; message: string } } };
      };
      for (const command of [["status"], ["down"], ["url"], ["help"], ["domains", "list"]]) {
        expect(await run([...command, "--name", "rhombus"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: "--name applies only to up and restart." } } });
      }
      expect(await run(["up", "--name"])).toMatchObject({ code: 1, value: { error: { message: "--name requires a value." } } });
      expect(await run(["up", "--name", "=rhombus"])).toMatchObject({ code: 1, value: { error: { message: "--name takes <name> or <route>=<name>." } } });
      expect(await run(["up", "--name", "app="])).toMatchObject({ code: 1, value: { error: { message: "--name takes <name> or <route>=<name>." } } });
      expect(await run(["up", "--name", "app=one", "--name", "app=two"])).toMatchObject({ code: 1, value: { error: { message: "--name names route app more than once." } } });
      // Two local routes: a bare name is ambiguous, and an invalid or unknown one is refused.
      expect(await run(["up", "--name", "rhombus"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("Use --name <route>=<name>") } } });
      expect(await run(["up", "--name", "app=Rhombus"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("lowercase DNS labels") } } });
      expect(await run(["up", "--name", "web=rhombus"])).toMatchObject({ code: 1, value: { error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("web is not a local route") } } });
      for (const created of ["registry.json", "proxy-routes.json"]) await expect(access(path.join(stateDir, created))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(path.join(cwd, ".devfn"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it("intercepts SIGINT, SIGTERM and SIGHUP for the whole of an up or restart, and keeps their default behavior for every other command", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-signal-cli-"));
    const stateDir = path.join(cwd, "state");
    const baseline = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM"), SIGHUP: process.listeners("SIGHUP") };
    const added = (signal: "SIGINT" | "SIGTERM" | "SIGHUP") => process.listeners(signal).filter((listener) => !baseline[signal].includes(listener));
    // Samples the listeners DevFn added while a start runs.
    const watch = () => {
      const seen = { max: 0 };
      const timer = setInterval(() => { seen.max = Math.max(seen.max, added("SIGINT").length + added("SIGTERM").length + added("SIGHUP").length); }, 5);
      return { seen, stop: () => clearInterval(timer) };
    };
    const run = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as { state?: string; error?: { code: string; details?: { causeCode?: string } } } };
    };
    try {
      // The daemon becomes ready only after a delay, so readiness is a long start phase.
      const server = "setTimeout(() => require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1'), 1500)";
      const task = "require('fs').writeFileSync('task.pid', String(process.pid)); setTimeout(() => {}, 60000)";
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "signal-fixture" }, ports: { web: {} },
        processes: {
          setup: { adapter: "command", command: [process.execPath, "-e", task], task: {} },
          web: { adapter: "command", command: [process.execPath, "-e", server], ports: ["web"], health: { type: "http", port: "web", timeoutMs: 10_000 } },
          gated: { adapter: "command", command: [process.execPath, "-e", "setTimeout(() => {}, 60000)"], dependsOn: ["setup"] },
        },
        profiles: { default: { processes: ["web"] }, tasks: { processes: ["gated"] } } }));
      const plain = watch();
      try { expect(await run(["up"])).toMatchObject({ code: 0, value: { state: "ready" } }); }
      finally { plain.stop(); }
      // One listener per signal for the whole start, also while it only waits for readiness.
      expect(plain.seen.max).toBe(3);
      expect(added("SIGINT")).toHaveLength(0);
      const stopping = watch();
      try { expect(await run(["down"])).toMatchObject({ code: 0 }); }
      finally { stopping.stop(); }
      expect(stopping.seen.max).toBe(0);

      const tasked = watch();
      const started = run(["up", "--profile", "tasks"]);
      while (!await access(path.join(cwd, "task.pid")).then(() => true, () => false)) await new Promise((resolve) => setTimeout(resolve, 20));
      // While the task runs, one listener per signal routes it to cancellation.
      expect(added("SIGINT")).toHaveLength(1);
      expect(added("SIGTERM")).toHaveLength(1);
      expect(added("SIGHUP")).toHaveLength(1);
      for (const listener of added("SIGINT")) (listener as (signal: NodeJS.Signals) => void)("SIGINT");
      // The first signal releases all three, so a following one ends DevFn at once while the task is being stopped.
      expect(added("SIGINT")).toHaveLength(0);
      expect(added("SIGTERM")).toHaveLength(0);
      expect(added("SIGHUP")).toHaveLength(0);
      const cancelled = await started;
      tasked.stop();
      expect(cancelled).toMatchObject({ code: 1, value: { error: { code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGINT" } } } });
      expect(added("SIGINT")).toHaveLength(0);
      expect(added("SIGTERM")).toHaveLength(0);
      // A cancelled child that exited but is not reaped yet (a zombie) runs nothing.
      expect(processExists(Number(readFileSync(path.join(cwd, "task.pid"), "utf8")))).toBe(false);
    } finally {
      await runCli(["down", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: () => undefined, stderr: () => undefined }).catch(() => undefined);
      await rm(cwd, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects invalid tail counts before command dispatch", async () => {
    for (const value of ["nope", "-1", "1.5", "9007199254740992"]) {
      let stdout = "";
      expect(await runCli(["logs", "--tail", value, "--json"], { stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ error: { code: "DEVFN_RUNTIME_INVALID", message: "--tail must be a non-negative integer." } });
    }
  });

  it("previews detection before init writes", async () => {
    const cwd = tempDir("devfn-init-");
    await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample", scripts: { dev: "node server.js" } }), "utf8");
    let stdout = "";
    expect(await runCli(["init", "--json"], { cwd, stdout: (text) => { stdout += text; } })).toBe(0);
    const output = JSON.parse(stdout) as { written: boolean; preview: string };
    expect(output.written).toBe(false);
    expect(output.preview).toContain("export default");
  });

  it("writes a manifest only with explicit confirmation and adds the runtime ignore", async () => {
    const cwd = tempDir("devfn-init-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample", scripts: { dev: "node server.js" } }), "utf8");
    expect(await runCli(["init", "--yes", "--json"], { cwd, stdout: () => undefined })).toBe(0);
    expect(await readFile(path.join(cwd, "devfn.config.ts"), "utf8")).toContain("sample");
    expect(await readFile(path.join(cwd, ".gitignore"), "utf8")).toContain(".devfn/");
    let stdout = "";
    expect(await runCli(["status", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(0);
    expect(JSON.parse(stdout).state).toBe("stopped");
  }, 60_000);

  it("rejects non-TypeScript init targets", async () => {
    const cwd = tempDir("devfn-init-");
    await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
    let stdout = "";
    expect(await runCli(["init", "--yes", "--config", "devfn.config.json", "--json"], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_CONFIG_INVALID");
    await expect(access(path.join(cwd, "devfn.config.json"))).rejects.toMatchObject({ code: "ENOENT" });
    stdout = "";
    expect(await runCli(["init", "--yes", "--config", "devfn.config.TS", "--json"], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(0);
    await expect(access(path.join(cwd, "devfn.config.TS"))).resolves.toBeUndefined();
  });

  it("restricts init manifests to the repository root", async () => {
    const cwd = tempDir("devfn-init-");
    await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
    let stdout = "";
    expect(await runCli(["init", "--yes", "--config", "config/devfn.config.ts", "--json"], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
    expect(JSON.parse(stdout).error.message).toContain("repository root");
    await expect(access(path.join(cwd, "config", "devfn.config.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back the generated manifest when the runtime ignore cannot be written", async () => {
    const cwd = tempDir("devfn-init-");
    await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample" }), "utf8");
    await mkdir(path.join(cwd, ".gitignore"));
    expect(await runCli(["init", "--yes", "--json"], { cwd, stdout: () => undefined, stderr: () => undefined })).toBe(1);
    await expect(access(path.join(cwd, "devfn.config.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // The runtime ignore is updated through one descriptor (CLI-24); a regular file keeps its inode and gets one entry.
  it.each<[string | undefined, string]>([
    [undefined, ".devfn/\n"],
    ["node_modules", "node_modules\n.devfn/\n"],
    ["dist\r\n.devfn/\r\n", "dist\r\n.devfn/\r\n"],
  ])("updates a regular runtime ignore file in place (seeded %j)", async (seed, expected) => {
    const { cwd } = await initLinkFixture();
    const ignorePath = path.join(cwd, ".gitignore");
    if (seed !== undefined) await writeFile(ignorePath, seed, "utf8");
    const before = seed === undefined ? undefined : await lstat(ignorePath);
    expect(await runCli(["init", "--yes", "--json"], { cwd, stdout: () => undefined, stderr: () => undefined })).toBe(0);
    expect(await readFile(ignorePath, "utf8")).toBe(expected);
    if (before !== undefined) expect((await lstat(ignorePath)).ino).toBe(before.ino);
  });

  // A dangling link reads as missing to the manifest lookup; init must still refuse it rather than create its target, both
  // when the checkout supplies the link and when it appears after the precheck, before the write. A .gitignore link the
  // checkout supplies fails its containment check; one swapped in after that check is refused too, also without
  // O_NOFOLLOW on POSIX, and the manifest is rolled back (CLI-24).
  type LinkName = "devfn.config.ts" | ".gitignore";
  type LinkKind = "existing" | "unopenable" | "dangling";
  type LinkWhen = "before init" | "after the precheck" | "after its containment check";
  type NoFollow = "O_NOFOLLOW" | "no O_NOFOLLOW";
  async function expectInitRefusesLink(name: LinkName, kind: LinkKind, when: LinkWhen, noFollow: NoFollow, code = "DEVFN_CONFIG_INVALID") {
    const { cwd, plant, expectOutsideUntouched } = await initLinkFixture(kind);
    fsHook.noFollow = noFollow === "O_NOFOLLOW";
    if (when === "before init") await plant(name);
    else if (when === "after the precheck") Object.assign(fsHook, { call: "lstat", path: path.join(cwd, name), run: () => plant(name) });
    // The contained path is under the repository's real path.
    else Object.assign(fsHook, { call: "resolveContainedPath", path: path.join(await realpath(cwd), name), run: () => plant(name) });
    expect(await runInit(cwd)).toMatchObject({ code: 1, error: { code } });
    expect(fsHook.run).toBeUndefined();
    await expectOutsideUntouched();
    expect((await lstat(path.join(cwd, name))).isSymbolicLink()).toBe(true);
    const other = name === ".gitignore" ? "devfn.config.ts" : ".gitignore";
    await expect(access(path.join(cwd, other))).rejects.toMatchObject({ code: "ENOENT" });
  }

  it.each<[LinkName, LinkKind, LinkWhen, NoFollow, string?]>([
    ["devfn.config.ts", "existing", "before init", "O_NOFOLLOW"],
    ["devfn.config.ts", "dangling", "before init", "O_NOFOLLOW"],
    ["devfn.config.ts", "existing", "after the precheck", "O_NOFOLLOW"],
    ["devfn.config.ts", "dangling", "after the precheck", "O_NOFOLLOW"],
    [".gitignore", "existing", "before init", "O_NOFOLLOW", "DEVFN_CONFIG_PATH_ESCAPE"],
    [".gitignore", "existing", "after its containment check", "O_NOFOLLOW"],
    [".gitignore", "dangling", "after its containment check", "O_NOFOLLOW"],
    [".gitignore", "existing", "after its containment check", "no O_NOFOLLOW"],
    [".gitignore", "dangling", "after its containment check", "no O_NOFOLLOW"],
  ])("refuses a %s link (%s, planted %s, %s) and leaves the outside target untouched", expectInitRefusesLink);

  it.skipIf(process.platform !== "win32").each(["granted", "denied", "unavailable"])("rolls back only the manifest it created on Windows (write grant: %s)", async (grant) => {
    const { cwd } = await initLinkFixture();
    const manifest = path.join(cwd, "devfn.config.ts");
    const moved = path.join(cwd, "moved.ts");
    const ignorePath = path.join(await realpath(cwd), ".gitignore");
    await mkdir(ignorePath);
    let generated = "";
    Object.assign(fsHook, { call: "resolveContainedPath", path: ignorePath, run: async () => {
      generated = await readFile(manifest, "utf8");
      await rename(manifest, moved);
      await writeFile(manifest, "replacement\n", { flag: "wx" });
    } });
    const has = vi.fn((scope: string, name: string) => {
      if (scope !== "fs.write" || path.basename(name) !== "moved.ts") return true;
      if (grant === "unavailable") throw new Error("test permission check unavailable");
      return grant === "granted";
    });
    const permission = Object.getOwnPropertyDescriptor(process, "permission");
    Object.defineProperty(process, "permission", { configurable: true, value: { has } });
    try {
      expect(await runInit(cwd)).toEqual({ code: 1, error: {
        code: "DEVFN_CONFIG_INVALID",
        message: ".gitignore is a link or other entry that is not a regular file; init will not update it.",
      } });
    } finally {
      if (permission === undefined) Reflect.deleteProperty(process, "permission");
      else Object.defineProperty(process, "permission", permission);
    }
    expect(has).toHaveBeenCalledWith("fs.write", expect.stringMatching(/\\moved\.ts$/i));
    expect(await readFile(manifest, "utf8")).toBe("replacement\n");
    if (grant === "granted") await expect(access(moved)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(moved, "utf8")).toBe(generated);
  });

  // Without O_NOFOLLOW the open follows the link and fails on the target's mode before any identity check.
  it.skipIf(!posixNonRoot).each<[LinkName, LinkKind, LinkWhen, NoFollow]>([
    [".gitignore", "unopenable", "after its containment check", "O_NOFOLLOW"],
    [".gitignore", "unopenable", "after its containment check", "no O_NOFOLLOW"],
  ])("refuses a %s link (%s, planted %s, %s) and leaves the outside target untouched", expectInitRefusesLink);

  // A read-only runtime ignore (by mode or on a read-only mount) that already lists .devfn/ needs no write; one that does
  // not fails with its permission error, as before, and the manifest is rolled back.
  type ReadOnly = "mode 0444" | "read-only mount";
  type ReadOnlyRow = [ReadOnly, string, number, { code: string; message: string } | undefined];
  async function expectReadOnlyIgnore(...[readOnly, seed, exitCode, error]: ReadOnlyRow) {
    const { cwd } = await initLinkFixture();
    const ignorePath = path.join(cwd, ".gitignore");
    await writeFile(ignorePath, seed, { encoding: "utf8", mode: readOnly === "mode 0444" ? 0o444 : 0o644 });
    if (readOnly === "read-only mount") fsHook.readOnlyMount = path.sep + ".gitignore";
    const result = await runInit(cwd).finally(() => readOnly === "mode 0444" ? chmod(ignorePath, 0o644) : undefined);
    expect(result.code).toBe(exitCode);
    expect(result.error).toEqual(error);
    expect(await readFile(ignorePath, "utf8")).toBe(seed);
    const manifest = access(path.join(cwd, "devfn.config.ts"));
    await (exitCode === 0 ? expect(manifest).resolves.toBeUndefined() : expect(manifest).rejects.toMatchObject({ code: "ENOENT" }));
  }

  it.skipIf(process.platform !== "win32" && !posixNonRoot).each<ReadOnlyRow>([
    ["mode 0444", "dist\n.devfn/\n", 0, undefined],
    ["mode 0444", "dist\n", 1, { code: "DEVFN_FAILED", message: expect.stringContaining(process.platform === "win32" ? "EPERM" : "EACCES") }],
  ])("handles a read-only runtime ignore (%s, seeded %j)", expectReadOnlyIgnore);

  it.skipIf(process.platform === "win32").each<ReadOnlyRow>([
    ["read-only mount", "dist\n.devfn/\n", 0, undefined],
    ["read-only mount", "dist\n", 1, { code: "DEVFN_FAILED", message: expect.stringContaining("EROFS") }],
  ])("handles a read-only runtime ignore (%s, seeded %j)", expectReadOnlyIgnore);

  it("prints bare URLs and a readable status in text mode, with a top-level ok in every JSON result", async () => {
    const cwd = tempDir("devfn-scriptable-");
    const stateDir = tempDir("devfn-scriptable-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import http from 'node:http'; http.createServer((_q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1,
      project: { id: "scriptable" },
      ports: { app: { range: [44301, 44400], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    const invoke = async (args: string[], json = false) => {
      let stdout = ""; let stderr = "";
      const code = await runCli([...args, ...(json ? ["--json"] : []), "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
      return { code, stdout, stderr };
    };
    try {
      for (const runtime of [[], ["--runtime", "review"]]) {
        const up = await invoke(["up", "--trust", ...runtime], true);
        expect(JSON.parse(up.stdout)).toMatchObject({ ok: true, state: "ready" });
        const url = await invoke(["url", "app", ...runtime]);
        expect(url.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\n$/);
        const all = await invoke(["url", ...runtime]);
        expect(all.stdout.split("\n").filter(Boolean)).toEqual(url.stdout.trim().split("\n"));
        expect(all.stderr).toBe("");
        expect((JSON.parse((await invoke(["status", ...runtime], true)).stdout).allocations as Array<{ state: string }>).map((item) => item.state)).toEqual(["active"]);
        const status = await invoke(["status", ...runtime]);
        expect(status.stdout).not.toContain("{");
        expect(status.stdout.split("\n")).toEqual([`runtime ${runtime[1] ?? "default"}: ready (profile default)`, "process app: running", `url app: ${url.stdout.trim()}`, ""]);
        for (const command of ["status", "url", "ports", "runtimes", "doctor"]) {
          expect(JSON.parse((await invoke([command, ...(command === "ports" || command === "runtimes" ? [] : runtime)], true)).stdout)).toMatchObject({ ok: expect.any(Boolean) });
        }
        expect(JSON.parse((await invoke(["logs", ...runtime], true)).stdout)).toMatchObject({ ok: true, runtime: runtime[1] ?? null, logs: { app: expect.stringContaining("ready") } });
        expect(JSON.parse((await invoke(["restart", ...runtime], true)).stdout)).toMatchObject({ ok: true, state: "ready" });
        expect(JSON.parse((await invoke(["down", ...runtime], true)).stdout)).toMatchObject({ ok: true, state: "stopped" });
        expect((JSON.parse((await invoke(["status", ...runtime], true)).stdout).allocations as Array<{ state: string }>).every((item) => item.state === "released")).toBe(true);
        expect((await invoke(["status", ...runtime])).stdout).toMatch(new RegExp(`^runtime ${runtime[1] ?? "default"}: stopped`));
      }
      for (const command of [["domains", "list"], ["tunnel", "list"]]) expect(JSON.parse((await invoke(command, true)).stdout)).toMatchObject({ ok: true });
    } finally {
      await invoke(["down"]).catch(() => undefined);
      await invoke(["down", "--runtime", "review"]).catch(() => undefined);
    }
  }, 40_000);

  it("runs the local up, status, url, and down lifecycle with JSON receipts", async () => {
    const cwd = tempDir("devfn-lifecycle-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import http from 'node:http'; const server = http.createServer((_request, response) => { response.writeHead(200); response.end('ok'); }); server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1,
      project: { id: "fixture" },
      ports: { app: { range: [44200, 44300], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");

    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, unknown> };
    };

    try {
      const up = await invoke(["up", "--trust"]);
      expect(up.code, JSON.stringify(up.value)).toBe(0);
      expect(up.value.state).toBe("ready");
      const status = await invoke(["status"]);
      expect(status.value.state).toBe("ready");
      const url = await invoke(["url"]);
      expect((url.value.urls as Record<string, string>).app).toMatch(/^http:\/\/127\.0\.0\.1:/);
      expect(((await invoke(["logs"])).value.logs as Record<string, string>).app).toContain("ready");
      expect(((await invoke(["logs", "--tail", "0"])).value.logs as Record<string, string>).app).toBe("");
      expect((await invoke(["logs"])).value).toMatchObject({ ok: true, runtime: null });
      const wrongStateDir = tempDir("devfn-wrong-state-");
      let wrongOutput = "";
      expect(await runCli(["down", "--trust", "--json", "--state-dir", wrongStateDir], { cwd, stdout: (text) => { wrongOutput += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(wrongOutput).error.message).toContain("same --state-dir");
      const down = await invoke(["down"]);
      expect(down.value).toMatchObject({ ok: true, state: "stopped" });
      expect((await invoke(["url"])).value.urls).toEqual({});
    } finally {
      await invoke(["down"]).catch(() => undefined);
    }
  }, 15_000);

  it("keeps status ready and url printing when only an allowlisted shell variable differs from up", async () => {
    const cwd = tempDir("devfn-env-drift-");
    const stateDir = tempDir("devfn-state-");
    const exitMarker = path.join(cwd, "exit-now");
    const variable = "PREVIEW_TEST_FLAG";
    const value = "test-preview-flag-value";
    await writeFile(path.join(cwd, "server.mjs"), "import { existsSync } from 'node:fs'; import http from 'node:http'; http.createServer((_request, response) => { response.writeHead(200); response.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1'); setInterval(() => { if (existsSync(process.env.EXIT_FILE)) process.exit(0); }, 25);\n", "utf8");
    const config = {
      version: 1, project: { id: "env-drift" }, ports: { app: { range: [44810, 44900], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], env: { EXIT_FILE: exitMarker }, envAllowlist: [variable], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    };
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify(config), "utf8");
    const invoke = async (args: string[], json = true) => {
      let stdout = "";
      const code = await runCli([...args, ...(json ? ["--json"] : []), "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, stdout, value: json ? JSON.parse(stdout) as Record<string, unknown> : {} };
    };
    const previous = process.env[variable];
    try {
      process.env[variable] = value;
      const up = await invoke(["up", "--trust"]);
      expect(up.code, JSON.stringify(up.value)).toBe(0);
      expect(up.value).not.toHaveProperty("startupEnvironment");
      const recordedUrl = (up.value.urls as Record<string, string>).app;
      expect(recordedUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
      const receipt = await readReceipt(validateDevFnConfig(config), cwd, (await resolveInstanceIdentity(config.project.id, cwd)).instanceId);
      expect(receipt?.startupEnvironment?.nodes.app.variables).toHaveProperty(variable);
      expect(JSON.stringify(receipt)).not.toContain(value);

      delete process.env[variable];
      const drifted = await invoke(["status"]);
      expect(drifted.value).toMatchObject({ ok: true, state: "ready", urls: { app: recordedUrl }, environmentChanged: [{ name: "app", variables: [variable] }] });
      expect(drifted.stdout).not.toContain(value);
      const text = await invoke(["status"], false);
      expect(text.code).toBe(0);
      expect(text.stdout).toContain(`process app: environment differs from start (${variable}); restarting this runtime applies this shell's values`);
      expect(text.stdout).toContain(`url app: ${recordedUrl}`);
      expect(text.stdout).not.toContain(value);
      expect((await invoke(["url"], false)).stdout).toBe(`${recordedUrl}\n`);
      expect((await invoke(["url", "app"])).value).toMatchObject({ ok: true, url: recordedUrl });

      process.env[variable] = value;
      const restored = await invoke(["status"]);
      expect(restored.value).toMatchObject({ ok: true, state: "ready", urls: { app: recordedUrl } });
      expect(restored.value).not.toHaveProperty("environmentChanged");

      // up still treats a changed environment as a changed lifecycle.
      delete process.env[variable];
      expect((await invoke(["up"])).value.error).toMatchObject({ code: "DEVFN_RUNTIME_DRIFT" });
      const replaced = await invoke(["restart"]);
      expect(replaced.code, JSON.stringify(replaced.value)).toBe(0);
      expect(replaced.value.invocationId).not.toBe(up.value.invocationId);
      expect((await invoke(["status"])).value).not.toHaveProperty("environmentChanged");

      // A real failure is still degraded, whatever the shell environment.
      process.env[variable] = value;
      expect((await invoke(["status"])).value).toMatchObject({ state: "ready", environmentChanged: [{ name: "app", variables: [variable] }] });
      await writeFile(exitMarker, "exit\n");
      let status = await invoke(["status"]);
      for (let attempt = 0; attempt < 100 && status.value.state !== "degraded"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        status = await invoke(["status"]);
      }
      expect(status.value).toMatchObject({ ok: false, state: "degraded", urls: {} });
      expect(status.value).not.toHaveProperty("environmentChanged");
      const down = await invoke(["down"]);
      expect(down.value).toMatchObject({ state: "stopped" });
      expect(down.value).not.toHaveProperty("startupEnvironment");
    } finally {
      if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
      await invoke(["down"]).catch(() => undefined);
    }
  }, 30_000);

  it("validates a changed registered domain before restart stops a ready service", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-restart-domain-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-restart-state-"));
    const manifest = path.join(cwd, "devfn.config.json");
    const base = { version: 1, project: { id: "restart-fixture" }, ports: { app: {} },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"], proxy: false } } };
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as CliResult };
    };
    try {
      await writeFile(path.join(cwd, "server.mjs"), "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_APP), '127.0.0.1');\n");
      await writeFile(manifest, JSON.stringify(base));
      const first = await invoke(["up"]);
      expect(first.code, JSON.stringify(first.value)).toBe(0);
      const port = first.value.allocations![0].port;
      await writeFile(manifest, JSON.stringify({ ...base, profiles: { default: { processes: ["app"], proxy: true } },
        hostnames: { app: { target: "app", domain: "unregistered.example.test" } } }));
      const failed = await invoke(["restart"]);
      expect(failed.code).toBe(1);
      expect(failed.value.error?.message).toContain("not registered");
      await writeFile(manifest, JSON.stringify(base));
      const status = await invoke(["status"]);
      expect(status.value.state).toBe("ready");
      const identity = await resolveInstanceIdentity(base.project.id, cwd);
      expect((await readReceipt(validateDevFnConfig(base), cwd, identity.instanceId))?.invocationId).toBe(first.value.invocationId);
      expect(await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text())).toBe("ready");
      const restarted = await invoke(["restart"]);
      expect(restarted.code, JSON.stringify(restarted.value)).toBe(0);
      expect(restarted.value.invocationId).not.toBe(first.value.invocationId);
      expect(restarted.value.state).toBe("ready");
      expect(restarted.value.allocations?.[0].port).toBe(port);
    } finally {
      await writeFile(manifest, JSON.stringify(base));
      await invoke(["down"]).catch(() => undefined);
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 25_000);

  it("restarts a live process whose configured readiness has degraded", async () => {
    const cwd = tempDir("devfn-readiness-recovery-");
    const stateDir = tempDir("devfn-state-");
    const closeMarker = path.join(cwd, "close-listener");
    await writeFile(path.join(cwd, "server.mjs"), "import { existsSync, unlinkSync } from 'node:fs'; import http from 'node:http'; const server = http.createServer((_request, response) => { response.writeHead(200); response.end('ok'); }); server.listen(Number(process.env.PORT), '127.0.0.1'); setInterval(() => { if (existsSync(process.env.CLOSE_FILE)) { unlinkSync(process.env.CLOSE_FILE); server.close(); } }, 25);\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "readiness-recovery" }, ports: { app: { range: [44710, 44800], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], env: { CLOSE_FILE: closeMarker }, ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, unknown> };
    };
    try {
      expect((await invoke(["up", "--trust"])).code).toBe(0);
      await writeFile(closeMarker, "close\n");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const status = await invoke(["status"]);
        if (status.value.state === "degraded") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect((await invoke(["status"])).value.state).toBe("degraded");
      expect((await invoke(["up"])).value.error).toMatchObject({ code: "DEVFN_RUNTIME_NOT_READY" });
      const restarted = await invoke(["restart"]);
      expect(restarted.code, JSON.stringify(restarted.value)).toBe(0);
      expect(restarted.value.state).toBe("ready");
      expect((await invoke(["status"])).value.state).toBe("ready");
    } finally { await invoke(["down"]).catch(() => undefined); }
  }, 20_000);

  it("recovers a stale receipt without stopping a reused PID", async () => {
    const cwd = tempDir("devfn-reused-receipt-");
    const stateDir = tempDir("devfn-state-");
    const config = { version: 1 as const, project: { id: "reused-receipt" }, profiles: { default: {} } };
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify(config), "utf8");
    const identity = await resolveInstanceIdentity(config.project.id, cwd);
    const runtimeDir = path.join(cwd, ".devfn", "instances", identity.instanceId);
    const canonicalStateDir = await realpath(stateDir);
    const now = new Date().toISOString();
    await writeReceipt({
      version: 1, projectId: config.project.id, instanceId: identity.instanceId, invocationId: "stale-invocation", profile: "default", state: "ready",
      root: cwd, runtimeDir, stateDir: canonicalStateDir, startedAt: now, updatedAt: now, allocations: [],
      processes: [{ name: "stale", pid: process.pid, birthSignature: `${(await processBirthSignature(process.pid))!.split(":")[0]}:different-process`, command: [process.execPath], cwd, logPath: path.join(runtimeDir, "stale.log"), startedAt: now }],
      services: [], startedNodes: [{ name: "stale", kind: "process" }], routes: [], urls: {}, environmentOutputs: [],
    });
    let stdout = "";
    expect(await runCli(["restart", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined }), stdout).toBe(0);
    expect(JSON.parse(stdout).state).toBe("ready");
  });

  it("keeps port leases when unjournaled proxy cleanup fails", async () => {
    const cwd = tempDir("devfn-proxy-cleanup-");
    const stateDir = tempDir("devfn-state-");
    const config = { version: 1 as const, project: { id: "proxy-cleanup" }, profiles: { default: {} } };
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify(config), "utf8");
    const identity = await resolveInstanceIdentity(config.project.id, cwd);
    const runtimeDir = path.join(cwd, ".devfn", "instances", identity.instanceId);
    const canonicalStateDir = await realpath(stateDir);
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const allocations = await registry.reserve({
      projectId: config.project.id, instanceId: identity.instanceId, invocationId: "stale-invocation", profile: "default",
      requests: [{ name: "app", spec: { range: [44910, 45000] } }],
    });
    await registry.markActive("stale-invocation");
    const now = new Date().toISOString();
    await writeReceipt({
      version: 1, projectId: config.project.id, instanceId: identity.instanceId, invocationId: "stale-invocation", profile: "default", state: "ready",
      root: cwd, runtimeDir, stateDir: canonicalStateDir, startedAt: now, updatedAt: now, allocations,
      processes: [], services: [], startedNodes: [], routes: [], urls: {}, environmentOutputs: [],
    });
    await writeFile(path.join(stateDir, "proxy-routes.json"), "{not-json");
    let stdout = "";
    expect(await runCli(["restart", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_RUNTIME_INVALID");
    expect((await registry.read()).allocations.find((item) => item.invocationId === "stale-invocation")?.state).toBe("active");
  });

  it("previews public tunnel URLs, refuses a binding without the nonproduction assertion and keeps tunnel profiles behind --allow-public", async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-tunnel-cli-")));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-tunnel-state-"));
    try {
      await writeFile(path.join(cwd, "credentials.json"), "{}", { mode: 0o600 });
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, ports: { web: {} },
        processes: { web: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"], ports: ["web"] } },
        profiles: { default: { processes: ["web"], proxy: true, tunnel: { binding: "preview", routes: ["web"] } } }, hostnames: { web: { target: "web", path: "/app" } } }));
      const run = async (...args: string[]) => {
        let output = "";
        const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { output += text; }, stderr: () => undefined });
        return { code, result: JSON.parse(output) as Record<string, any> };
      };
      const fields = ["--domain", "tunnel.example.test", "--account-id", "a".repeat(32), "--zone-id", "b".repeat(32), "--tunnel-id", "00000000-0000-4000-8000-000000000001",
        "--credentials-file", "credentials.json", "--api-token-env", "DEVFN_FIXTURE_TOKEN"];
      expect(await run("tunnel", "register", "preview", ...fields)).toMatchObject({ code: 1, result: { error: { message: expect.stringContaining("--nonproduction") } } });
      expect(await run("tunnel", "urls")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID" } } });
      expect(await run("tunnel", "register", "preview", ...fields, "--nonproduction")).toMatchObject({ code: 0, result: { binding: { name: "preview", nonproduction: true } } });
      const urls = await run("tunnel", "urls");
      expect(urls.result).toEqual({ ok: true, binding: "preview", timing: "pre-start", urls: { web: expect.stringMatching(/^https:\/\/web-[a-z0-9-]+\.tunnel\.example\.test\/app$/) } });
      expect(JSON.stringify(await run("tunnel", "list"))).not.toContain("DEVFN_FIXTURE_TOKEN=");
      // Credential references are variable names, shown so the operator knows what a binding reads.
      expect(await run("tunnel", "list")).toMatchObject({ result: { bindings: [{ name: "preview", cloudflare: { apiTokenEnv: "DEVFN_FIXTURE_TOKEN" } }] } });
      expect(await run("up")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED" } } });
      expect(await run("tunnel", "recover", "preview")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED" } } });
      expect(await run("tunnel", "status", "preview")).toEqual({ code: 0, result: { ok: true, tunnel: { binding: "preview", connector: "stopped", hostnames: [], routed: [], urls: {}, pending: false, retired: 0, outstanding: [],
        capabilities: { provider: "cloudflare", urlTiming: "pre-start", dns: "devfn-records", gaps: [expect.stringContaining("edge certificates")] } } } });
      // ports gc still collects other released leases while it reports an orphan whose DNS removal fails (no API token in this shell).
      const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
      await registry.reserve({ projectId: "other", instanceId: "released-owner", invocationId: "released", profile: "default", requests: [{ name: "api", spec: {} }] });
      await registry.release({ invocationId: "released" });
      const orphan = "web-orphan-0123456789abcdef0123.tunnel.example.test";
      await mkdir(path.join(stateDir, "tunnels", "preview"), { recursive: true, mode: 0o700 });
      await writeFile(path.join(stateDir, "tunnels", "preview", "state.json"), JSON.stringify({ version: 1, binding: "preview", hostnames: [{ hostname: orphan, ownerId: "orphan-owner", publishedAt: "2026-01-01T00:00:00.000Z" }], retired: [], residue: [] }));
      await mkdir(path.join(stateDir, "tunnel-owners"));
      await writeFile(path.join(stateDir, "tunnel-owners", "orphan-owner.json"), JSON.stringify({ version: 1, bindings: ["preview"] }));
      expect(await run("ports", "gc")).toMatchObject({ code: 1, result: { error: { details: { recovered: ["orphan-owner"], removed: 1, failures: [expect.stringContaining("public DNS removal is not confirmed"), expect.stringContaining("DEVFN_FIXTURE_TOKEN is unset")] } } } });
      expect((await registry.read()).allocations).toEqual([]);
      expect(await run("tunnel", "status", "preview")).toMatchObject({ result: { tunnel: { hostnames: [], outstanding: [{ ownerId: "orphan-owner", detail: `${orphan}: public DNS removal is not confirmed` }] } } });
      expect(await run("tunnel", "unregister", "preview")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_TUNNEL_IN_USE" } } });
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("registers ngrok bindings by endpoint kind and reports when their public URLs are known", async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-ngrok-cli-")));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-ngrok-state-"));
    try {
      const write = async (tunnel: Record<string, unknown>) => await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "fixture" }, ports: { web: {} },
        processes: { web: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"], ports: ["web"] } },
        profiles: { default: { processes: ["web"], proxy: true, tunnel } }, hostnames: { web: { target: "web" }, "session-id": { target: "web" } } }));
      await write({ binding: "share", routes: ["web", "session-id"] });
      const run = async (...args: string[]) => {
        let output = "";
        const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { output += text; }, stderr: () => undefined });
        return { code, result: JSON.parse(output) as Record<string, any> };
      };
      const invalid = { code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID" } } };
      expect(await run("tunnel", "register", "share", "--provider", "ngrok", "--authtoken-env", "NGROK_AUTHTOKEN", "--domain", "ngrok.example.test", "--nonproduction")).toMatchObject(invalid);
      expect(await run("tunnel", "register", "share", "--provider", "ngrok", "--authtoken-env", "NGROK_AUTHTOKEN", "--domain", "ngrok.example.test", "--api-key-env", "NGROK_API_KEY", "--credentials-file", "x", "--nonproduction")).toMatchObject(invalid);
      expect(await run("tunnel", "register", "eph", "--provider", "ngrok", "--authtoken-env", "NGROK_AUTHTOKEN", "--ephemeral", "--domain", "ngrok.example.test", "--nonproduction")).toMatchObject(invalid);
      expect(await run("tunnel", "register", "share", "--provider", "other", "--nonproduction")).toMatchObject(invalid);
      expect(await run("tunnel", "register", "share", "--provider", "ngrok", "--authtoken-env", "NGROK_AUTHTOKEN", "--domain", "ngrok.example.test", "--api-key-env", "NGROK_API_KEY", "--nonproduction"))
        .toMatchObject({ code: 0, result: { binding: { name: "share", provider: "ngrok", domain: "ngrok.example.test", ngrok: { endpoints: "reserved", authtokenEnv: "NGROK_AUTHTOKEN", apiKeyEnv: "NGROK_API_KEY" } } } });
      expect(await run("tunnel", "register", "eph", "--provider", "ngrok", "--authtoken-env", "NGROK_AUTHTOKEN", "--ephemeral", "--nonproduction"))
        .toMatchObject({ code: 0, result: { binding: { name: "eph", domain: "eph.ngrok.devfn.internal", ngrok: { endpoints: "ephemeral" } } } });
      // URL map keys are route names or hostnames, never secret field names, even when they read like one.
      expect((await run("tunnel", "urls")).result).toEqual({ ok: true, binding: "share", timing: "pre-start", urls: { web: expect.stringMatching(/^https:\/\/web-[a-z0-9-]+\.ngrok\.example\.test$/),
        "session-id": expect.stringMatching(/^https:\/\/session-id-[a-z0-9-]+\.ngrok\.example\.test$/) } });
      // An ephemeral binding must be selected explicitly; its URLs are reported as assigned after start, never guessed.
      await write({ binding: "eph", routes: ["web"] });
      expect(await run("tunnel", "urls")).toMatchObject({ code: 1, result: { error: { message: expect.stringContaining("tunnel.ephemeral: true") } } });
      await write({ binding: "eph", routes: ["web"], ephemeral: true });
      expect((await run("tunnel", "urls")).result).toEqual({ ok: true, binding: "eph", timing: "post-start", urls: {}, assignedAfterStart: ["web"] });
      expect(await run("up")).toMatchObject({ code: 1, result: { error: { code: "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED" } } });
      expect((await run("tunnel", "status", "eph")).result.tunnel.capabilities).toMatchObject({ provider: "ngrok", urlTiming: "post-start", dns: "connector-only",
        gaps: expect.arrayContaining([expect.stringContaining("cannot satisfy pre-start references")]) });
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("shows lifecycle URL map entries whose route names read like secret fields", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-url-keys-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-url-keys-state-"));
    await writeFile(path.join(cwd, "server.mjs"), "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_SESSION_ID), '127.0.0.1');\n");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "url-keys" }, ports: { "session-id": {} },
      processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["session-id"], health: { type: "http", port: "session-id", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["web"] } } }));
    const invoke = async (command: string) => {
      let stdout = "";
      const code = await runCli([command, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, any> };
    };
    // A tunnel's public URLs need a running connector, which the core suites provide; here status reports fixture URLs for the same routes.
    const status = DevFnOrchestrator.prototype.status;
    const spy = vi.spyOn(DevFnOrchestrator.prototype, "status").mockImplementation(async function (this: DevFnOrchestrator, input) {
      return { ...await status.call(this, input), publicUrls: { "session-id": "https://assigned-1-0.ngrok-free.app", web: "https://assigned-1-1.ngrok-free.app" }, publicUrlsChanged: true, names: { "session-id": "local.example.test" }, sessionToken: "fixture-secret" } as never;
    });
    try {
      const up = await invoke("up");
      expect(up.code, JSON.stringify(up.value)).toBe(0);
      expect(up.value.urls).toEqual({ "session-id": expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/) });
      const result = await invoke("status");
      expect(result.value).toMatchObject({ state: "ready", urls: up.value.urls, publicUrlsChanged: true,
        publicUrls: { "session-id": "https://assigned-1-0.ngrok-free.app", web: "https://assigned-1-1.ngrok-free.app" }, names: { "session-id": "local.example.test" } });
      // Only map keys are data: secret-named fields elsewhere stay redacted.
      expect(result.value.sessionToken).toBe("[REDACTED]");
    } finally {
      spy.mockRestore();
      await invoke("down").catch(() => undefined);
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("shows resource plan provenance in up and restart JSON without secret values", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-resource-receipt-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-resource-receipt-state-"));
    await writeFile(path.join(cwd, "server.mjs"), "import { createServer } from 'node:http'; createServer((_request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');\n");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "resource-receipt" }, ports: { web: { env: "PORT" } },
      processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], resources: ["auth-token", "login"],
        envAllowlist: ["AUTH_TOKEN_PASSWORD"], secretEnv: ["AUTH_TOKEN_PASSWORD"], health: { type: "http", port: "web", timeoutMs: 5000 } } },
      resources: {
        "auth-token": { kind: "cache", defaultTarget: "remote", targets: { remote: { url: "redis://cache.example.test:6379", secrets: { password: "AUTH_TOKEN_PASSWORD" } } } },
        login: { kind: "browser", cookies: ["session"] },
      },
      profiles: { default: { processes: ["web"] } } }));
    const secret = `cache-${Date.now()}-password`;
    const original = process.env.AUTH_TOKEN_PASSWORD;
    process.env.AUTH_TOKEN_PASSWORD = secret;
    const invoke = async (command: string) => {
      let stdout = "";
      const code = await runCli([command, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, stdout, value: JSON.parse(stdout) as Record<string, any> };
    };
    // A secret-named field outside the plan still goes through the shared redaction.
    const up = DevFnOrchestrator.prototype.up;
    const spy = vi.spyOn(DevFnOrchestrator.prototype, "up").mockImplementation(async function (this: DevFnOrchestrator, input) {
      return { ...await up.call(this, input), sessionToken: "fixture-secret" } as never;
    });
    try {
      for (const command of ["up", "restart"]) {
        // Each command waits for the fixture's HTTP health check before returning its JSON.
        const result = await invoke(command);
        expect(result.code, `${command}: ${result.stdout}`).toBe(0);
        expect(result.stdout).not.toContain(secret);
        expect(result.value.sessionToken).toBe("[REDACTED]");
        const plan = result.value.resources;
        expect(plan.ownerToken).toMatch(/^o[0-9a-f]+$/);
        const cache = plan.resources["auth-token"];
        expect(cache).toMatchObject({ kind: "cache", consumers: ["web"], remote: { url: "redis://cache.example.test:6379" },
          target: { name: "remote", location: "remote", selectedBy: "defaultTarget", field: "resources.auth-token.defaultTarget" },
          secrets: [{ name: "password", env: "AUTH_TOKEN_PASSWORD", field: "resources.auth-token.targets.remote.secrets.password", present: true }] });
        expect(cache.values.DEVFN_RESOURCE_AUTH_TOKEN_URL).toEqual({ value: "redis://cache.example.test:6379", source: "manifest", field: "resources.auth-token.targets.remote.url" });
        expect(plan.resources.login.values.DEVFN_RESOURCE_LOGIN_COOKIE_SESSION).toEqual({ value: `login_${plan.ownerToken}_session`, source: "namespace", field: "resources.login" });
      }
    } finally {
      spy.mockRestore();
      if (original === undefined) delete process.env.AUTH_TOKEN_PASSWORD;
      else process.env.AUTH_TOKEN_PASSWORD = original;
      await invoke("down").catch(() => undefined);
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("requires a separate confirmation for public exposure", async () => {
    const cwd = tempDir("devfn-public-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1,
      project: { id: "public-fixture" },
      processes: { tunnel: { adapter: "command", exposure: "public", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] } },
      profiles: { oauth: { processes: ["tunnel"] } },
      defaultProfile: "oauth",
    }), "utf8");
    let stdout = "";
    const code = await runCli(["up", "--profile", "oauth", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED");
  });

  it("does not infer HTTP URLs from inactive profile nodes", async () => {
    const cwd = tempDir("devfn-profile-url-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1');\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "profile-url" }, ports: { app: { range: [44600, 44700], env: "PORT" } },
      processes: {
        worker: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } },
        web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 5000 } },
      },
      profiles: { default: { processes: ["worker"] }, web: { processes: ["web"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, unknown> };
    };
    try {
      expect((await invoke(["up", "--trust"])).code).toBe(0);
      expect((await invoke(["url"])).value.urls).toEqual({});
    } finally { await invoke(["down"]).catch(() => undefined); }
  }, 15_000);

  it("does not infer an HTTP URL from a hostname when proxying is disabled", async () => {
    const cwd = tempDir("devfn-nonproxy-url-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1');\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "nonproxy-url" }, ports: { app: { range: [44810, 44900], env: "PORT" } },
      processes: { worker: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["worker"], proxy: false } }, hostnames: { app: { target: "app", profiles: ["default"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, unknown> };
    };
    try {
      expect((await invoke(["up", "--trust"])).code).toBe(0);
      expect((await invoke(["url"])).value.urls).toEqual({});
    } finally { await invoke(["down"]).catch(() => undefined); }
  }, 15_000);

  it("matches exact-port diagnostics by protocol", async () => {
    const cwd = tempDir("devfn-doctor-");
    const stateDir = tempDir("devfn-state-");
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP test server did not receive a port.");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "udp-doctor" }, ports: { udp: { preferred: address.port, exact: true, protocol: "udp" } },
      processes: { worker: { adapter: "command", command: [process.execPath, "-e", "process.exit(0)"], ports: ["udp"] } }, profiles: { default: { processes: ["worker"] } },
    }), "utf8");
    let stdout = "";
    try {
      expect(await runCli(["doctor", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined }), stdout).toBe(0);
      const diagnostics = JSON.parse(stdout).diagnostics as Array<{ code: string }>;
      expect(diagnostics.some((item) => item.code === "DEVFN_EXACT_PORT_OCCUPIED")).toBe(false);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("does not report the running instance's exact port as a doctor conflict", async () => {
    const cwd = tempDir("devfn-doctor-owned-");
    const stateDir = tempDir("devfn-state-");
    const probe = createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("TCP test server did not receive a port.");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1');\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "doctor-owned" }, ports: { app: { preferred: address.port, exact: true, env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as { diagnostics?: Array<{ code: string }> } };
    };
    try {
      expect((await invoke(["up", "--trust"])).code).toBe(0);
      const registry = JSON.parse(await readFile(path.join(stateDir, "registry.json"), "utf8")) as { allocations: Array<{ state: string; process?: { pid: number } }> };
      expect(registry.allocations[0], JSON.stringify(registry)).toMatchObject({ state: "active", process: { pid: expect.any(Number) } });
      const doctor = await invoke(["doctor"]);
      expect(doctor.code, JSON.stringify(doctor.value)).toBe(0);
      expect(doctor.value.diagnostics?.some((item) => item.code === "DEVFN_EXACT_PORT_OCCUPIED")).toBe(false);
      if (process.platform !== "win32") {
        await withListenerTools(async () => {
          const unavailable = await invoke(["doctor"]);
          expect(unavailable.code, JSON.stringify(unavailable.value)).toBe(0);
          expect(unavailable.value.diagnostics?.some((item) => item.code === "DEVFN_LISTENER_INSPECTION_UNAVAILABLE")).toBe(true);
        });
      }
    } finally { await invoke(["down"]).catch(() => undefined); }
  }, 15_000);

  it("fails closed when local TCP listener ownership cannot be inspected", async () => {
    if (process.platform === "win32") return;
    const cwd = tempDir("devfn-listener-tools-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; net.createServer().listen(Number(process.env.PORT), '127.0.0.1');\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "listener-tools" }, ports: { app: { range: [45300, 45400], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    let stdout = "";
    await withListenerTools(async () => {
      expect(await runCli(["doctor", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(stdout).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "DEVFN_LISTENER_INSPECTION_UNAVAILABLE", severity: "error" })]));
      stdout = "";
      expect(await runCli(["up", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
      expect(JSON.parse(stdout).error.message).toContain("could not be inspected");
    });
  }, 15_000);

  it("preflights both listener protocols for portless local processes", async () => {
    if (process.platform === "win32") return;
    const cwd = tempDir("devfn-portless-listener-tools-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "portless-listener-tools" },
      processes: { app: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    let stdout = "";
    await withListenerTools(async () => {
      expect(await runCli(["doctor", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
      const diagnostics = JSON.parse(stdout).diagnostics.filter((item: { code: string }) => item.code === "DEVFN_LISTENER_INSPECTION_UNAVAILABLE");
      expect(diagnostics).toHaveLength(2);
      expect(diagnostics.map((item: { message: string }) => item.message)).toEqual(expect.arrayContaining([expect.stringContaining("TCP"), expect.stringContaining("UDP")]));
    });
  }, 15_000);

  it("waits for an unprobed process to bind its declared port", async () => {
    const cwd = tempDir("devfn-slow-listener-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; setTimeout(() => net.createServer().listen(Number(process.env.PORT), '127.0.0.1'), 900);\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "slow-listener" }, ports: { app: { range: [45410, 45500], env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"] } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as Record<string, unknown> };
    };
    try {
      const up = await invoke(["up", "--trust"]);
      expect(up.code, JSON.stringify(up.value)).toBe(0);
      expect(up.value.state).toBe("ready");
      const allocation = (up.value.allocations as Array<{ port: number }>)[0];
      expect(await isPortAvailable(allocation.port)).toBe(false);
    }
    finally { await invoke(["down"]).catch(() => undefined); }
  }, 15_000);

  it("reports an unrelated listener that replaces a recorded exact-port owner", async () => {
    const cwd = tempDir("devfn-doctor-replaced-");
    const stateDir = tempDir("devfn-state-");
    const probe = createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("TCP test server did not receive a port.");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const closeMarker = path.join(cwd, "close-listener");
    await writeFile(path.join(cwd, "server.mjs"), "import { existsSync } from 'node:fs'; import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1'); setInterval(() => { if (existsSync(process.env.CLOSE_FILE)) server.close(); }, 25);\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1, project: { id: "doctor-replaced" }, ports: { app: { preferred: address.port, exact: true, env: "PORT" } },
      processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], env: { CLOSE_FILE: closeMarker }, ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } } },
      profiles: { default: { processes: ["app"] } },
    }), "utf8");
    const invoke = async (args: string[]) => {
      let stdout = "";
      const code = await runCli([...args, "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
      return { code, value: JSON.parse(stdout) as { diagnostics?: Array<{ code: string }> } };
    };
    const replacement = createServer();
    try {
      expect((await invoke(["up", "--trust"])).code).toBe(0);
      await writeFile(closeMarker, "close\n");
      for (let attempt = 0; attempt < 100 && !await isPortAvailable(address.port); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await isPortAvailable(address.port)).toBe(true);
      await new Promise<void>((resolve, reject) => { replacement.once("error", reject); replacement.listen(address.port, "127.0.0.1", resolve); });
      const doctor = await invoke(["doctor"]);
      expect(doctor.code).toBe(1);
      expect(doctor.value.diagnostics?.some((item) => item.code === "DEVFN_EXACT_PORT_OCCUPIED"), JSON.stringify(doctor.value)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => replacement.close(() => resolve()));
      await invoke(["down"]).catch(() => undefined);
    }
  }, 15_000);

  it("does not execute an untrusted TypeScript manifest", async () => {
    const cwd = tempDir("devfn-trust-");
    const stateDir = tempDir("devfn-state-");
    const marker = path.join(cwd, "executed.txt");
    await writeFile(path.join(cwd, "devfn.config.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed"); export default { version: 1, project: { id: "unsafe" }, profiles: { default: {} } };\n`, "utf8");
    let stdout = "";
    const code = await runCli(["status", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_MANIFEST_UNTRUSTED");
    expect(JSON.parse(stdout).error.message).toContain("is not trusted");
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    stdout = "";
    const trustedCode = await runCli(["status", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
    expect(trustedCode).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_CONFIG_INVALID");
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires positive Docker ownership when an occupied container port cannot be inspected", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devfn-doctor-docker-unknown-"));
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-state-"));
    const probe = createServer();
    const occupied = createServer();
    try {
      await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("TCP probe did not receive a port.");
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
        version: 1, project: { id: "docker-ownership-fixture" }, ports: { api: { preferred: address.port, exact: true } },
        services: { api: { adapter: "compose", service: "api", ports: { api: 8080 } } },
        profiles: { default: { services: ["api"] } },
      }));
      const owner = (await resolveInstanceIdentity("docker-ownership-fixture", cwd)).instanceId;
      const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
      await registry.reserve({ projectId: "docker-ownership-fixture", instanceId: owner, invocationId: "fixture-invocation", profile: "default",
        requests: [{ name: "api", spec: { preferred: address.port, exact: true } }] });
      await registry.markActive("fixture-invocation", { api: { container: { id: "fixture-container" } } });
      await new Promise<void>((resolve, reject) => { occupied.once("error", reject); occupied.listen(address.port, "127.0.0.1", resolve); });
      await withListenerTools(async () => {
        let stdout = "";
        await runCli(["doctor", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
        const result = JSON.parse(stdout) as { diagnostics: Array<{ code: string; severity: string; message: string }> };
        expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({
          code: "DEVFN_LISTENER_INSPECTION_UNAVAILABLE", severity: "error", message: expect.stringContaining("Docker listener ownership"),
        })]));
      });
    } finally {
      if (probe.listening) await new Promise<void>((resolve) => probe.close(() => resolve()));
      if (occupied.listening) await new Promise<void>((resolve) => occupied.close(() => resolve()));
      await rm(cwd, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("does not load an untrusted JSON manifest", async () => {
    const cwd = tempDir("devfn-json-trust-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "unsafe-json" }, profiles: { default: {} } }), "utf8");
    let stdout = "";
    const code = await runCli(["status", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_MANIFEST_UNTRUSTED");
  });

  it("rejects unsupported ports actions", async () => {
    const cwd = tempDir("devfn-ports-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({ version: 1, project: { id: "ports" }, profiles: { default: {} } }), "utf8");
    let stdout = "";
    const code = await runCli(["ports", "wat", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined });
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_RUNTIME_INVALID");
  });

  it("rolls back a ready dependency when a later process fails", async () => {
    const cwd = tempDir("devfn-rollback-");
    const stateDir = tempDir("devfn-state-");
    await writeFile(path.join(cwd, "server.mjs"), "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1');\n", "utf8");
    await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
      version: 1,
      project: { id: "rollback" },
      ports: { app: { range: [44400, 44500], env: "PORT" } },
      processes: {
        app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } },
        fail: { adapter: "command", command: [process.execPath, "-e", "process.exit(2)"], dependsOn: ["app"] },
      },
      profiles: { default: { processes: ["fail"] } },
    }), "utf8");
    let stdout = "";
    expect(await runCli(["up", "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe("DEVFN_START_FAILED");
    const instance = (await readdir(path.join(cwd, ".devfn", "instances")))[0];
    const receipt = JSON.parse(await readFile(path.join(cwd, ".devfn", "instances", instance, "receipt.json"), "utf8")) as { state: string; cleanup: { stoppedProcesses: string[]; releasedPorts: boolean } };
    expect(receipt.state).toBe("failed");
    expect(receipt.cleanup.stoppedProcesses, JSON.stringify(receipt)).toContain("app");
    expect(receipt.cleanup.releasedPorts).toBe(true);
    stdout = "";
    expect(await runCli(["status", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: () => undefined })).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, state: "failed" });
  }, 15_000);
});
