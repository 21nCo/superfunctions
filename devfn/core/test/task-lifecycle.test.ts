import { execFile, spawn } from "node:child_process";
import { renameSync, symlinkSync } from "node:fs";
import fs, { cp, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { ComposeController, composeProjectName } from "@devfn/compose";
import { validateDevFnConfig, type TaskSpec } from "@devfn/config";
import { FilePortRegistry, withFileLock } from "@devfn/ports";
import { processBirthSignature, ProcessError, processExists, ProcessSupervisor, type ProcessRunResult, type RunProcessInput } from "@devfn/processes";
import { describe, expect, it, vi } from "vitest";

import { createPlan, DevFnError, DevFnOrchestrator, planResources, readReceipt, readTaskJournal, resolveEndpointTemplates, resolveInstanceIdentity, runtimeDirectory, taskInputRevision, taskScope, type TaskJournal } from "../src/index.js";
import { preflightTasks, runTask, type RunTaskContext } from "../src/tasks.js";

const execFileAsync = promisify(execFile);
// Lets a test act right after a receipt write, as a signal arriving during that write would.
const receiptWrites = vi.hoisted(() => ({ after: undefined as ((receipt: { state: string }) => void) | undefined }));
vi.mock("../src/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime.js")>();
  return { ...actual, writeReceipt: async (...args: Parameters<typeof actual.writeReceipt>) => { await actual.writeReceipt(...args); receiptWrites.after?.(args[0]); } };
});
const exists = async (file: string) => await stat(file).then(() => true, () => false);
// An exited child its parent has not reaped yet (a zombie) runs nothing, so it is not alive.
const alive = (pid: number) => processExists(pid);

/** Model a group that answers probe 0 after stop while another PID vanishes mid-scan. */
function injectPostStopProcError(code: string) {
  const { readFile, readdir } = fs;
  const kill = process.kill;
  const stop = ProcessSupervisor.prototype.stop;
  const unrelatedPid = "2147483647"; // Outside Linux's allocatable PID range.
  let stoppedPid: number | undefined;
  let reads = 0;
  const stopSpy = vi.spyOn(ProcessSupervisor.prototype, "stop").mockImplementation(async function (this: ProcessSupervisor, managed, timeout) {
    await stop.call(this, managed, timeout);
    if (managed.name === "web") stoppedPid = managed.pid;
  });
  const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
    stoppedPid !== undefined && pid === -stoppedPid && signal === 0 ? true : kill(pid, signal));
  const listSpy = vi.spyOn(fs, "readdir").mockImplementation((async (file, options) => {
    if (stoppedPid !== undefined && file === "/proc") return [unrelatedPid];
    return await readdir(file, options);
  }) as typeof fs.readdir);
  const readSpy = vi.spyOn(fs, "readFile").mockImplementation((async (file, options) => {
    if (stoppedPid !== undefined && file === "/proc/self/mountinfo") return "22 1 0:5 / /proc rw - proc proc rw";
    if (stoppedPid !== undefined && file === `/proc/${unrelatedPid}/stat`) {
      reads += 1;
      throw Object.assign(new Error("stat unavailable"), { code });
    }
    return await readFile(file, options);
  }) as typeof fs.readFile);
  syncBuiltinESMExports();

  return {
    get reads() { return reads; },
    restore() {
      stopSpy.mockRestore();
      killSpy.mockRestore();
      listSpy.mockRestore();
      readSpy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

// An application-neutral setup task: it records each run, then follows
// behavior.json, which is deliberately not one of its inputs.
const taskScript = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const behavior = JSON.parse(readFileSync("behavior.json", "utf8"));
appendFileSync("runs.log", JSON.stringify({ pid: process.pid, migrations: readFileSync("migrations/001.sql", "utf8").trim(), token: process.env.SETUP_TOKEN ?? null, api: process.env.DEVFN_RESOURCE_API_URL ?? null }) + "\\n");
console.log("setup with " + (process.env.SETUP_TOKEN ?? "none"));
writeFileSync("task.pid", String(process.pid));
const remaining = behavior.failTimes ?? 0;
if (remaining > 0) { writeFileSync("behavior.json", JSON.stringify({ ...behavior, failTimes: remaining - 1 })); process.exit(7); }
await new Promise((resolve) => setTimeout(resolve, behavior.sleepMs ?? 0));
if (behavior.exit) process.exit(behavior.exit);
writeFileSync("migrated", "1");
`;

// The dependent refuses to serve without the task's marker, and leaves
// evidence that it started at all.
const serverScript = `import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
writeFileSync("web-started", String(Date.now()));
if (!existsSync("migrated")) process.exit(3);
const server = createServer((request, response) => { response.writeHead(200); response.end("ok"); });
server.listen(Number(process.env.DEVFN_PORT_WEB), "127.0.0.1");
`;

async function fixture(name: string, task: Partial<TaskSpec> = {}, behavior: Record<string, unknown> = {}, profileEnvironment?: Record<string, string>, selected = ["web"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), `devfn-task-${name}-`));
  await mkdir(path.join(root, "migrations"));
  await writeFile(path.join(root, "migrations", "001.sql"), "create table one;\n");
  await writeFile(path.join(root, "task.mjs"), taskScript);
  await writeFile(path.join(root, "server.mjs"), serverScript);
  await writeFile(path.join(root, "behavior.json"), JSON.stringify(behavior));
  const config = validateDevFnConfig({ version: 1, project: { id: `task-${name}` }, ports: { web: {} },
    processes: {
      migrate: { adapter: "command", command: [process.execPath, "task.mjs"], envAllowlist: ["SETUP_TOKEN"], secretEnv: ["SETUP_TOKEN"],
        task: { inputs: ["migrations"], ...task } },
      web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], dependsOn: ["migrate"], health: { type: "http", port: "web", timeoutMs: 10_000 } },
    },
    profiles: { default: { processes: selected, ...(profileEnvironment ? { environment: profileEnvironment } : {}) } } });
  const stateDir = path.join(root, "state");
  const orchestrator = new DevFnOrchestrator();
  const identity = await resolveInstanceIdentity(config.project.id, root);
  const journal = async (): Promise<TaskJournal | undefined> => await readTaskJournal(stateDir, taskScope(config, identity.instanceId, { name: "migrate", kind: "process" }).key);
  const runs = async () => (await readFile(path.join(root, "runs.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; migrations: string; token: string | null });
  const reset = async (next: Record<string, unknown>) => {
    await writeFile(path.join(root, "behavior.json"), JSON.stringify(next));
    await rm(path.join(root, "web-started"), { force: true });
  };
  const cleanup = async () => {
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  };
  return { root, config, stateDir, orchestrator, identity, journal, runs, reset, cleanup };
}

describe("finite process runs", () => {
  it("runs a finite command only after its identity is recorded and stops its group on timeout", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-run-"));
    const runtimeDir = path.join(root, "runtime");
    const supervisor = new ProcessSupervisor();
    const base = { root, runtimeDir, environment: { PATH: process.env.PATH ?? "" }, timeoutMs: 30_000 };
    try {
      // A failed recording keeps the gate closed: the command never runs.
      await expect(supervisor.run({ ...base, name: "unrecorded", command: [process.execPath, "-e", "require('fs').writeFileSync('ran', '1')"],
        onStarted: async () => { throw new Error("journal unavailable"); } })).rejects.toThrow("journal unavailable");
      expect(await exists(path.join(root, "ran"))).toBe(false);
      expect(await supervisor.run({ ...base, name: "exits", command: [process.execPath, "-e", "process.exit(6)"] })).toMatchObject({ outcome: "failed", exitCode: 6 });
      expect(await supervisor.run({ ...base, name: "succeeds", command: [process.execPath, "-e", "0"] })).toMatchObject({ outcome: "succeeded", exitCode: 0 });
      // A timeout stops the command and what it started in its group.
      const result = await supervisor.run({ ...base, name: "hangs", timeoutMs: 5_000, command: [process.execPath, "-e",
        "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); require('fs').writeFileSync('child.pid', String(c.pid)); setTimeout(() => {}, 60000)"] });
      expect(result).toMatchObject({ outcome: "timed-out", exitCode: null });
      expect(result.stopError).toBeUndefined();
      expect(processExists(Number(await readFile(path.join(root, "child.pid"), "utf8")))).toBe(false);
      expect(processExists(result.process.pid)).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it("ends a run when its command exits although a descendant still holds its output, and stops that descendant", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-run-drain-"));
    try {
      const started = Date.now();
      const result = await new ProcessSupervisor().run({ name: "lingers", root, runtimeDir: path.join(root, "runtime"), environment: { PATH: process.env.PATH ?? "" }, timeoutMs: 20_000,
        command: [process.execPath, "-e", "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); require('fs').writeFileSync('child.pid', String(c.pid)); console.log('done'); process.exit(0)"] });
      expect(result).toMatchObject({ outcome: "succeeded", exitCode: 0 });
      expect(result.stopError).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(processExists(Number(await readFile(path.join(root, "child.pid"), "utf8")))).toBe(false);
      expect(await readFile(result.process.logPath, "utf8")).toContain("done");
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);
});

describe("task input revisions", () => {
  const manifest = (mutate: (value: any) => void = () => undefined) => {
    const value: any = { version: 1, project: { id: "revision" }, ports: { api: {} },
      processes: {
        "api-server": { adapter: "command", command: ["node", "api.mjs"], ports: ["api"] },
        migrate: { adapter: "command", command: ["node", "migrate.mjs"], resources: ["api", "db", "events"], dependsOn: ["api-server"], task: {} },
      },
      resources: {
        api: { kind: "service", defaultTarget: "local", targets: { local: { node: "api-server", port: "api", scheme: "http" } } },
        db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app" }, targets: { remote: { url: "postgres://db.example.test:5432" } } },
        events: { kind: "broker", defaultTarget: "remote", topics: ["orders"], consumerGroup: "workers", targets: { remote: { url: "kafka://broker.example.test:9092" } } },
      },
      profiles: { default: { processes: ["migrate"], environment: { SEED_MODE: "minimal" } } } };
    mutate(value);
    return validateDevFnConfig(value);
  };
  const revision = async (config: ReturnType<typeof manifest>, port = 4100) => {
    const plan = createPlan(config);
    const resources = planResources({ config, plan, ownerId: "owner-a", runtimeId: "a".repeat(32), ports: { api: port }, platform: "linux" });
    return await taskInputRevision(config, os.tmpdir(), { name: "migrate", kind: "process" }, plan.profile, resources);
  };

  it("bounds an input directory's entries as it reads them, and counts entries alike either side of the bound", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "devfn-task-input-budget-")));
    const config = validateDevFnConfig({ version: 1, project: { id: "budget" }, processes: { migrate: { adapter: "command", command: ["node", "migrate.mjs"], task: { inputs: ["seeds"] } } },
      profiles: { default: { processes: ["migrate"] } } });
    const digest = async () => await taskInputRevision(config, root, { name: "migrate", kind: "process" }, "default");
    try {
      await mkdir(path.join(root, "seeds"));
      for (let index = 0; index < 9_999; index += 500) await Promise.all(Array.from({ length: Math.min(500, 9_999 - index) }, async (_, offset) => await writeFile(path.join(root, "seeds", `${index + offset}.sql`), "")));
      // The directory and its 9,999 files are 10,000 entries: within the budget, and digested alike each time.
      const within = await digest();
      expect(await digest()).toBe(within);
      await writeFile(path.join(root, "seeds", "extra.sql"), "");
      await expect(digest()).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("more than 10000 entries") });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it("covers the profile environment and the resource values a task receives, but not leased ports", async () => {
    const base = await revision(manifest());
    expect(await revision(manifest(), 4200)).toBe(base);
    for (const change of [
      (value: any) => { value.profiles.default.environment.SEED_MODE = "full"; },
      (value: any) => { value.resources.db.namespace.database = "reports"; },
      (value: any) => { value.resources.events.topics = ["orders", "refunds"]; },
      (value: any) => { value.resources.events.consumerGroup = "importers"; },
    ]) expect(await revision(manifest(change))).not.toBe(base);
  });

  it("counts the selected profile only for a task whose command, script, env, profile environment or Compose definition names DEVFN_PROFILE", async () => {
    const byProfile = async (config: ReturnType<typeof manifest>, node: { name: string; kind: "process" | "service" } = { name: "migrate", kind: "process" }, root = os.tmpdir()) =>
      await Promise.all(["default", "other"].map(async (name) => {
        const plan = createPlan(config, name);
        const resources = planResources({ config, plan, ownerId: "owner-a", runtimeId: "a".repeat(32), ports: { api: 4100 }, platform: "linux", composeNetworks: { seed: ["default"], plain: ["default"] } });
        const resolved = resolveEndpointTemplates({ config, plan, ownerId: "owner-a", ports: { api: 4100 }, composeNetworks: { seed: ["default"], plain: ["default"] }, resources });
        return await taskInputRevision(config, root, node, plan.profile, resources, resolved.nodes[node.name].environment);
      }));
    const profiled = (mutate: (value: any) => void = () => undefined) => manifest((value) => { mutate(value); value.profiles.other = structuredClone(value.profiles.default); });
    // Two profiles with identical written inputs: a task that never names the profile keeps one revision.
    const [plain, plainOther] = await byProfile(profiled());
    expect(plainOther).toBe(plain);
    for (const mutate of [
      (value: any) => { value.processes.migrate.command.push("{{env.DEVFN_PROFILE}}"); },
      (value: any) => { Object.assign(value.processes.migrate, { adapter: "npm", command: undefined, script: "seed:{{env.DEVFN_PROFILE}}" }); },
      (value: any) => { value.processes.migrate.env = { TENANT: "{{env.DEVFN_PROFILE}}" }; },
      (value: any) => { value.profiles.default.environment.TAG = "seed-{{env.DEVFN_PROFILE}}"; },
    ]) {
      const [first, second] = await byProfile(profiled(mutate));
      expect(second).not.toBe(first);
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-profile-"));
    try {
      await writeFile(path.join(root, "compose.yaml"), ["services:", "  seed:", "    image: busybox", "    environment:", "      P: $" + "{DEVFN_PROFILE}", "  plain:", "    image: busybox", "    environment:", "      P: fixed", ""].join("\n"));
      const config = validateDevFnConfig({ version: 1, project: { id: "revision-profile" },
        services: { seed: { adapter: "compose", service: "seed", task: {} }, plain: { adapter: "compose", service: "plain", task: {} } },
        profiles: { default: { services: ["seed", "plain"] }, other: { services: ["seed", "plain"] } } });
      const [seed, seedOther] = await byProfile(config as ReturnType<typeof manifest>, { name: "seed", kind: "service" }, root);
      expect(seedOther).not.toBe(seed);
      const [fixed, fixedOther] = await byProfile(config as ReturnType<typeof manifest>, { name: "plain", kind: "service" }, root);
      expect(fixedOther).toBe(fixed);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 120_000);

  it("selects a Compose task's sources with the keys its profile declares, as startup does, and still rejects an undeclared host value", async () => {
    const revisionIn = async (files: Record<string, string>, environment?: Record<string, string>) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-declared-"));
      try {
        for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, name), content);
        const config = validateDevFnConfig({ version: 1, project: { id: "revision-declared" }, services: { seed: { adapter: "compose", service: "seed", task: {} } },
          profiles: { default: { services: ["seed"], ...(environment ? { environment } : {}) } } }) as ReturnType<typeof manifest>;
        const plan = createPlan(config, "default");
        const resources = planResources({ config, plan, ownerId: "owner-a", runtimeId: "a".repeat(32), ports: {}, platform: "linux", composeNetworks: { seed: ["default"] } });
        const resolved = resolveEndpointTemplates({ config, plan, ownerId: "owner-a", ports: {}, composeNetworks: { seed: ["default"] }, resources });
        return await taskInputRevision(config, root, { name: "seed", kind: "service" }, plan.profile, resources, resolved.nodes.seed.environment);
      } finally { await rm(root, { recursive: true, force: true }); }
    };
    const service = (...lines: string[]) => ({ "compose.yaml": ["services:", "  seed:", "    image: busybox", ...lines, ""].join("\n"), "fixture-user.env": "SEED=1\n" });
    // A profile-declared inherited key is explicit in the definition, an env_file path and a selected volume source, as at startup; its value counts, and it is equal in every worktree.
    for (const files of [service("    environment:", "      SETUP_USER: $" + "{USER}"), service("    env_file: ./$" + "{USER}.env"), service("    volumes: [ \"./$" + "{USER}:/seed\" ]")]) {
      const first = await revisionIn(files, { USER: "fixture-user" });
      expect(await revisionIn(files, { USER: "fixture-user" })).toBe(first);
      if (!files["compose.yaml"].includes("env_file")) expect(await revisionIn(files, { USER: "other-user" })).not.toBe(first);
      // Without the declaration the same source interpolates an inherited host value and is still rejected.
      await expect(revisionIn(files)).rejects.toThrow(/inherited host value|undeclared host|env_file provenance/);
    }
  }, 120_000);

  it("counts a secret channel by name only, in the node and the profile environment", async () => {
    const secret = (where: "env" | "profile", value: string, key = "SEED_VALUE", mode = "minimal") => manifest((config) => {
      Object.assign(config.processes.migrate, { envAllowlist: [key], secretEnv: [key] });
      if (where === "env") config.processes.migrate.env = { [key]: value, SEED_LEVEL: mode };
      else config.profiles.default.environment = { [key]: value, SEED_LEVEL: mode };
    });
    for (const where of ["env", "profile"] as const) {
      const base = await revision(secret(where, "one"));
      // A rotated secret never reruns a task; a changed setting or secret name does.
      expect(await revision(secret(where, "two")), where).toBe(base);
      expect(await revision(secret(where, "one", "SEED_VALUE", "full")), where).not.toBe(base);
      expect(await revision(secret(where, "one", "SEED_OTHER")), where).not.toBe(base);
    }
  });

  it("masks only secret-channel and credential values of a Compose task's sources, never service names or other fields", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-compose-"));
    const config = validateDevFnConfig({ version: 1, project: { id: "revision-compose" },
      services: {
        auth: { adapter: "compose", service: "auth", envAllowlist: ["SEED_KEY"], secretEnv: ["SEED_KEY"], task: {} },
        "token-init": { adapter: "compose", service: "token-init", task: {} },
      }, profiles: { default: { services: ["auth", "token-init"] } } });
    const values = { key: "k-1", password: "p-1", token: "t-1", mode: "minimal", command: "migrate", image: "busybox:1", other: "a" };
    const source = (value: typeof values, comment = "") => [
      `services:${comment}`,
      "  auth:", `    image: ${value.image}`, "    environment:", `      SEED_KEY: ${value.key}`, `      DB_PASSWORD: ${value.password}`, `      SEED_MODE: ${value.mode}`,
      `    command: [sh, -c, '${value.command}']`,
      "  token-init:", `    image: ${value.image}`, "    environment:", `      - API_TOKEN=${value.token}`, `      - SEED_MODE=${value.mode}`,
      `    command: [sh, -c, '${value.command}']`,
      "  unrelated:", `    image: busybox`, `    command: [echo, '${value.other}']`, ""].join("\n");
    const revisions = async (value: typeof values, comment?: string) => {
      await writeFile(path.join(root, "compose.yaml"), source(value, comment));
      return [await taskInputRevision(config, root, { name: "auth", kind: "service" }, "default"),
        await taskInputRevision(config, root, { name: "token-init", kind: "service" }, "default")];
    };
    try {
      const base = await revisions(values);
      // Rotated literal credentials (map and list entries), formatting and other services are not a changed input.
      expect(await revisions({ ...values, key: "k-2", password: "p-2", token: "t-2", other: "b" }, " # rotated")).toEqual(base);
      // A service whose name looks like a credential is hashed like any other.
      for (const change of [{ mode: "full" }, { command: "migrate --all" }, { image: "busybox:2" }]) {
        const changed = await revisions({ ...values, ...change });
        expect(changed[0]).not.toBe(base[0]);
        expect(changed[1]).not.toBe(base[1]);
      }
      await writeFile(path.join(root, "compose.yaml"), "services: [unclosed\n");
      await expect(taskInputRevision(config, root, { name: "auth", kind: "service" }, "default")).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 180_000);

  it("follows a Compose task's included, extended and env files, masking their credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-compose-sources-"));
    const config = validateDevFnConfig({ version: 1, project: { id: "revision-compose-sources" },
      services: { seed: { adapter: "compose", service: "seed", task: {} } }, profiles: { default: { services: ["seed"] } } });
    const files = { base: "migrate", included: "busybox:1", envFile: "minimal", envSecret: "s-1", dotenv: "1", dotenvSecret: "d-1" };
    const write = async (value: typeof files) => {
      await mkdir(path.join(root, "setup"), { recursive: true });
      await writeFile(path.join(root, "compose.yaml"), ["include: [setup/included.yaml]", "services: {}", ""].join("\n"));
      await writeFile(path.join(root, "setup", "included.yaml"), ["services:", "  seed:", "    extends: { file: base.yaml, service: base }",
        `    image: \${SEED_IMAGE:-${value.included}}`, "    env_file: [seed.env]", ""].join("\n"));
      await writeFile(path.join(root, "setup", "base.yaml"), ["services:", "  base:", `    command: [sh, -c, '${value.base}']`, ""].join("\n"));
      await writeFile(path.join(root, "setup", "seed.env"), `SEED_MODE=${value.envFile}\nSEED_PASSWORD=${value.envSecret}\n`);
      await writeFile(path.join(root, "setup", ".env"), `SEED_LEVEL=${value.dotenv}\nREGISTRY_TOKEN=${value.dotenvSecret}\n`);
      return await taskInputRevision(config, root, { name: "seed", kind: "service" }, "default");
    };
    try {
      const base = await write(files);
      expect(await write({ ...files, envSecret: "s-2", dotenvSecret: "d-2" })).toBe(base);
      for (const change of [{ base: "migrate --all" }, { included: "busybox:2" }, { envFile: "full" }, { dotenv: "2" }]) {
        expect(await write({ ...files, ...change })).not.toBe(base);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 180_000);

  it("tracks where a Compose task's definition resolves its relative paths, independent of the root's spelling and worktree", async () => {
    const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-provenance-")));
    const root = path.join(parent, "tree");
    const config = validateDevFnConfig({ version: 1, project: { id: "revision-provenance" },
      services: { seed: { adapter: "compose", service: "seed", task: { inputs: ["setup", "nested/setup"] } } }, profiles: { default: { services: ["seed"] } } });
    const seed = ["  seed:", "    image: busybox:1", "    volumes: [./setup:/setup]", "    env_file: [seed.env]", "    command: [sh, /setup/run.sh]", ""];
    const layout = async (files: Record<string, string>) => {
      await rm(root, { recursive: true, force: true });
      for (const directory of ["setup", "nested/setup", "lib"]) await mkdir(path.join(root, directory), { recursive: true });
      for (const directory of ["setup", "nested/setup"]) await writeFile(path.join(root, directory, "run.sh"), "echo seeded\n");
      for (const directory of [".", "nested", "lib"]) {
        await writeFile(path.join(root, directory, "seed.env"), "SEED_MODE=minimal\nSEED_PASSWORD=p-1\n");
        await writeFile(path.join(root, directory, ".env"), "SEED_LEVEL=1\n");
      }
      for (const [file, content] of Object.entries(files)) await writeFile(path.join(root, file), content);
    };
    const revision = async (at = root) => await taskInputRevision(config, at, { name: "seed", kind: "service" }, "default");
    try {
      await layout({ "compose.yaml": ["services:", ...seed].join("\n") });
      const base = await revision();
      // The identical definition in an included file binds nested/setup, not setup.
      await layout({ "compose.yaml": "include: [nested/compose.yaml]\nservices: {}\n", "nested/compose.yaml": ["services:", ...seed].join("\n") });
      const included = await revision();
      expect(included).not.toBe(base);
      // Only the include's project directory changes where its relative paths resolve.
      await layout({ "compose.yaml": "include: [{ path: nested/compose.yaml, project_directory: . }]\nservices: {}\n", "nested/compose.yaml": ["services:", ...seed].join("\n") });
      expect(await revision()).not.toBe(included);
      // An extended definition counts where its file is, too.
      const extended = ["services:", "  seed:", "    extends: { file: lib/base.yaml, service: base }", ""].join("\n");
      await layout({ "compose.yaml": extended, "lib/base.yaml": ["services:", "  base:", ...seed.slice(1)].join("\n") });
      const fromLib = await revision();
      await layout({ "compose.yaml": extended.replace("lib/base.yaml", "base.yaml"), "base.yaml": ["services:", "  base:", ...seed.slice(1)].join("\n") });
      expect(await revision()).not.toBe(fromLib);
      // One source agrees through a symlinked root and in another worktree.
      await layout({ "compose.yaml": "include: [nested/compose.yaml]\nservices: {}\n", "nested/compose.yaml": ["services:", ...seed].join("\n") });
      await symlink(root, path.join(parent, "alias"));
      await cp(root, path.join(parent, "other-worktree"), { recursive: true });
      expect(await revision(path.join(parent, "alias"))).toBe(included);
      expect(await revision(path.join(parent, "other-worktree"))).toBe(included);
    } finally { await rm(parent, { recursive: true, force: true }); }
  }, 180_000);

  it("selects a Compose task's sources with the environment startup selects them with, never hashing an inherited value", async () => {
    const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-selected-")));
    const root = path.join(parent, "tree");
    const previous = process.env.TASK_TEST_SETUP_ROOT;
    const service = (name: string, command: string) => ["services:", `  ${name}:`, "    image: busybox:1", `    command: [sh, -c, '${command}']`, ""].join("\n");
    const write = async (files: Record<string, string>) => {
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
      }
    };
    const manifest = (seed: Record<string, unknown>, environment: Record<string, string> = {}) => validateDevFnConfig({ version: 1, project: { id: "revision-selected" },
      services: { seed: { adapter: "compose", service: "seed", task: {}, ...seed } }, profiles: { default: { services: ["seed"], environment } } });
    const revision = async (config: ReturnType<typeof manifest>, at = root, environment?: Record<string, string>) =>
      await taskInputRevision(config, at, { name: "seed", kind: "service" }, "default", undefined, environment);
    try {
      await write({ "compose.yaml": "include: [\"${SETUP_SOURCE}\"]\nservices: {}\n", "setup/a.yaml": service("seed", "migrate"), "setup/b.yaml": service("seed", "migrate") });
      // Selected by the profile environment, and by the manifest environment.
      for (const config of [manifest({}, { SETUP_SOURCE: "setup/a.yaml" }), manifest({ env: { SETUP_SOURCE: "setup/a.yaml" } })]) {
        const base = await revision(config);
        await write({ "setup/b.yaml": service("seed", "migrate --all") });
        expect(await revision(config)).toBe(base);
        await write({ "setup/a.yaml": service("seed", "migrate --all") });
        expect(await revision(config)).not.toBe(base);
        await write({ "setup/a.yaml": service("seed", "migrate"), "setup/b.yaml": service("seed", "migrate") });
      }
      // The resolved startup environment selects, here through a resolved manifest template.
      const templated = manifest({ env: { SETUP_SOURCE: "{{env.SETUP_FILE}}" } }, { SETUP_FILE: "setup/a.yaml" });
      const resolved = await revision(templated, root, { SETUP_FILE: "setup/a.yaml", SETUP_SOURCE: "setup/a.yaml" });
      await write({ "setup/a.yaml": service("seed", "migrate --all") });
      expect(await revision(templated, root, { SETUP_FILE: "setup/a.yaml", SETUP_SOURCE: "setup/a.yaml" })).not.toBe(resolved);
      await write({ "setup/a.yaml": service("seed", "migrate") });
      // An extends file and an env_file path chosen by the environment.
      await write({ "compose.yaml": ["services:", "  seed:", "    extends: { file: \"${SEED_BASE}\", service: base }", "    env_file: [\"${SEED_ENV}\"]", ""].join("\n"),
        "setup/base.yaml": service("base", "migrate"), "setup/seed.env": "SEED_MODE=minimal\nSEED_TOKEN=t-1\n" });
      const chosen = manifest({}, { SEED_BASE: "setup/base.yaml", SEED_ENV: "setup/seed.env" });
      const selected = await revision(chosen);
      await write({ "setup/seed.env": "SEED_MODE=minimal\nSEED_TOKEN=t-2\n" });
      expect(await revision(chosen)).toBe(selected);
      await write({ "setup/seed.env": "SEED_MODE=full\nSEED_TOKEN=t-2\n" });
      expect(await revision(chosen)).not.toBe(selected);
      await write({ "setup/base.yaml": service("base", "migrate --all") });
      const changedBase = await revision(chosen);
      expect(changedBase).not.toBe(selected);
      // An allowlisted host value selects the source; how the host spells the same file is not an input.
      await write({ "compose.yaml": "include: [\"${TASK_TEST_SETUP_ROOT}/setup/a.yaml\"]\nservices: {}\n" });
      await symlink(root, path.join(parent, "alias"));
      const inherited = manifest({ envAllowlist: ["TASK_TEST_SETUP_ROOT"] });
      process.env.TASK_TEST_SETUP_ROOT = root;
      const direct = await revision(inherited);
      process.env.TASK_TEST_SETUP_ROOT = path.join(parent, "alias");
      expect(await revision(inherited)).toBe(direct);
      await write({ "setup/a.yaml": service("seed", "migrate --all") });
      expect(await revision(inherited)).not.toBe(direct);
    } finally {
      if (previous === undefined) delete process.env.TASK_TEST_SETUP_ROOT; else process.env.TASK_TEST_SETUP_ROOT = previous;
      await rm(parent, { recursive: true, force: true });
    }
  }, 180_000);

  it("masks credential build arguments of a Compose task like its credential environment entries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-build-args-"));
    const config = validateDevFnConfig({ version: 1, project: { id: "revision-build-args" },
      services: { seed: { adapter: "compose", service: "seed", task: {} } }, profiles: { default: { services: ["seed"] } } });
    const revision = async (args: string) => {
      await writeFile(path.join(root, "compose.yaml"), ["services:", "  seed:", "    build:", "      context: .", `      args: ${args}`, ""].join("\n"));
      return await taskInputRevision(config, root, { name: "seed", kind: "service" }, "default");
    };
    try {
      const map = await revision("{ NPM_TOKEN: n-1, SEED_MODE: minimal }");
      expect(await revision("{ NPM_TOKEN: n-2, SEED_MODE: minimal }")).toBe(map);
      expect(await revision("{ NPM_TOKEN: n-2, SEED_MODE: full }")).not.toBe(map);
      const list = await revision("[NPM_TOKEN=n-1, SEED_MODE=minimal]");
      expect(await revision("[NPM_TOKEN=n-2, SEED_MODE=minimal]")).toBe(list);
      expect(await revision("[NPM_TOKEN=n-2, SEED_MODE=full]")).not.toBe(list);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 180_000);

  it("counts the resource declarations a Compose task's interpolated references select, and its implicit default network", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-revision-resources-"));
    const config = (environment: Record<string, string> = {}) => validateDevFnConfig({ version: 1, project: { id: "revision-resources" },
      services: { seed: { adapter: "compose", service: "seed", task: {} } }, profiles: { default: { services: ["seed"], environment } } });
    const revision = async (service: string[], declarations: string[], environment?: Record<string, string>) => {
      await writeFile(path.join(root, "compose.yaml"), ["services:", "  seed:", "    image: busybox:1", ...service.map((line) => `    ${line}`), ...declarations, ""].join("\n"));
      return await taskInputRevision(config(environment), root, { name: "seed", kind: "service" }, "default");
    };
    const declared = (kind: string, field: string, selected: string, other = "other-one") => [`${kind}:`, `  data: { ${field}: ${selected} }`, `  other: { ${field}: ${other} }`];
    const selectors = { SETUP_VOLUME: "data", SETUP_NETWORK: "data", SETUP_CONFIG: "data", SETUP_SEED_ITEM: "data" };
    try {
      // Compose reads a selected config's file, as startup does.
      for (const file of ["one", "two", "other-one", "other-two"]) await writeFile(path.join(root, file), `${file}\n`);
      for (const [kind, selector, reference, field] of [
        ["volumes", "SETUP_VOLUME", "volumes: [\"${SETUP_VOLUME}:/data\"]", "name"],
        ["volumes", "SETUP_VOLUME", "volumes: [{ type: volume, source: \"${SETUP_VOLUME}\", target: /data }]", "name"],
        ["networks", "SETUP_NETWORK", "networks: [\"${SETUP_NETWORK}\"]", "name"],
        ["configs", "SETUP_CONFIG", "configs: [{ source: \"${SETUP_CONFIG}\", target: /setup.conf }]", "file"],
        ["secrets", "SETUP_SEED_ITEM", "secrets: [\"${SETUP_SEED_ITEM}\"]", "file"],
      ] as const) {
        const base = await revision([reference], declared(kind, field, "one"), selectors);
        // The declaration the reference selects is an input; an unselected one is not.
        expect(await revision([reference], declared(kind, field, "two"), selectors)).not.toBe(base);
        expect(await revision([reference], declared(kind, field, "one", "other-two"), selectors)).toBe(base);
        // Selecting another declaration is a changed input.
        expect(await revision([reference], declared(kind, field, "one"), { ...selectors, [selector]: "other" })).not.toBe(base);
      }
      // A service declaring neither networks nor network_mode joins the default network.
      const network = (name: string) => ["networks:", `  default: { name: ${name} }`];
      const implicit = await revision([], network("net-one"));
      expect(await revision([], network("net-two"))).not.toBe(implicit);
      const isolated = await revision(["network_mode: none"], network("net-one"));
      expect(await revision(["network_mode: none"], network("net-two"))).toBe(isolated);
      // A reference that cannot be resolved fails before any mutation.
      await expect(revision(["volumes: [\"${SETUP_VOLUME}:/data\"]"], declared("volumes", "name", "one")))
        .rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 180_000);
});

describe("finite setup tasks gate dependents (real local processes)", () => {
  it("starts the dependent only after the task succeeds and keeps a ready lifecycle ready after the task exited", async () => {
    const env = await fixture("success");
    try {
      const receipt = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(receipt.state).toBe("ready");
      // The task process is gone, and its exit 0 never reads as a crashed daemon.
      expect(receipt.processes.map((item) => item.name)).toEqual(["web"]);
      expect(receipt.startedNodes).toEqual([{ name: "web", kind: "process" }]);
      expect(receipt.tasks).toMatchObject([{ name: "migrate", status: "succeeded", reason: "no recorded success", rerun: "on-change", idempotent: false,
        attempts: [{ attempt: 1, outcome: "succeeded", exitCode: 0, effects: "applied" }] }]);
      expect(await env.orchestrator.status({ config: env.config, root: env.root })).toMatchObject({ ok: true, state: "ready",
        tasks: [{ name: "migrate", status: "succeeded", attempts: 1 }] });
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).resolves.toMatchObject({ alreadyRunning: true });
      // An explicit rerun on a ready lifecycle names the replacement that runs it.
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] }))
        .rejects.toMatchObject({ code: "DEVFN_ALREADY_RUNNING", message: expect.stringContaining("devfn restart --rerun-task migrate") });
      expect(await env.runs()).toHaveLength(1);
    } finally { await env.cleanup(); }
  }, 60_000);

  it("blocks dependents on a nonzero exit, then refuses to rerun a non-idempotent task until explicitly asked", async () => {
    const env = await fixture("failure", {}, { exit: 4 });
    try {
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }))
        .rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_FAILED" } });
      expect(await exists(path.join(env.root, "web-started"))).toBe(false);
      const failed = await readReceipt(env.config, env.root, env.identity.instanceId);
      expect(failed).toMatchObject({ state: "failed", processes: [], tasks: [{ name: "migrate", status: "failed",
        attempts: [{ outcome: "failed", exitCode: 4, effects: "unknown" }] }] });
      // Rollback stopped nothing of the task and claims nothing about its effects.
      expect(failed?.error?.message).toMatch(/effects are unknown and were not reverted/);
      expect(failed?.cleanup?.stoppedProcesses).toEqual([]);
      // The next start fails before any mutation: no run, no new receipt.
      await env.reset({});
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
      expect(await env.runs()).toHaveLength(1);
      expect((await readReceipt(env.config, env.root, env.identity.instanceId))?.invocationId).toBe(failed!.invocationId);
      // An explicit rerun runs it and records both attempts.
      const ready = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] });
      expect(ready.tasks).toMatchObject([{ status: "succeeded", reason: "rerun requested" }]);
      expect((await env.journal())?.attempts.map((attempt) => [attempt.outcome, attempt.effects])).toEqual([["failed", "unknown"], ["succeeded", "applied"]]);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("stops a timed-out task with its process group and never starts dependents", async () => {
    const env = await fixture("timeout", { timeoutMs: 1_500 }, { sleepMs: 60_000 });
    try {
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }))
        .rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_TIMEOUT" } });
      const pid = Number(await readFile(path.join(env.root, "task.pid"), "utf8"));
      expect(alive(pid)).toBe(false);
      expect(await exists(path.join(env.root, "web-started"))).toBe(false);
      expect((await env.journal())?.attempts).toMatchObject([{ outcome: "timed-out", effects: "unknown", exitCode: null }]);
    } finally { await env.cleanup(); }
  }, 60_000);

  it("cancels a running task, stops it and rolls back the start without starting dependents", async () => {
    const env = await fixture("cancel", {}, { sleepMs: 60_000 });
    const controller = new AbortController();
    try {
      const started = env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, signal: controller.signal });
      const observed = started.catch((error: unknown) => error);
      while (!await exists(path.join(env.root, "task.pid"))) await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      expect(await observed).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_CANCELLED" } });
      expect(alive(Number(await readFile(path.join(env.root, "task.pid"), "utf8")))).toBe(false);
      expect(await exists(path.join(env.root, "web-started"))).toBe(false);
      expect(await readReceipt(env.config, env.root, env.identity.instanceId)).toMatchObject({ state: "failed", tasks: [{ status: "cancelled",
        attempts: [{ outcome: "cancelled", effects: "unknown" }] }] });
    } finally { await env.cleanup(); }
  }, 60_000);

  it.each([
    { name: "activation cancellation releases its lease", during: "activation" },
    { name: "ready-receipt cancellation releases its lease", during: "ready-receipt" },
    { name: "uncancelled startup reaches ready", during: "none" },
    ...(process.platform === "linux" ? [
      { name: "ESRCH during activation releases the lease", during: "activation", scanError: "ESRCH" },
      { name: "ESRCH during the ready write releases the lease", during: "ready-receipt", scanError: "ESRCH" },
      { name: "EACCES during activation retains the lease", during: "activation", scanError: "EACCES" },
    ] : []),
  ])("settles startup: $name", async ({ during, scanError }) => {
    const env = await fixture(`commit-${during}`);
    const controller = new AbortController();
    const markActive = FilePortRegistry.prototype.markActive;
    const fault = scanError ? injectPostStopProcError(scanError) : undefined;
    try {
      if (during === "activation") FilePortRegistry.prototype.markActive = async function (...args) { controller.abort(); return await markActive.apply(this, args); };
      if (during === "ready-receipt") receiptWrites.after = (receipt) => { if (receipt.state === "ready") controller.abort(); };
      const outcome = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, signal: controller.signal }).catch((error: unknown) => error);
      const receipt = await readReceipt(env.config, env.root, env.identity.instanceId);
      const registry = await new FilePortRegistry(path.join(env.stateDir, "registry.json")).read();
      const { invocations, allocations } = registry;
      const invocation = invocations.find((item) => item.id === receipt?.invocationId);
      const lease = allocations.find((item) => item.invocationId === receipt?.invocationId && item.service === "web");
      expect(receipt?.processes.map((item) => item.name)).toEqual(["web"]);
      if (during === "none") {
        expect(outcome).toMatchObject({ state: "ready" });
        expect(receipt?.state).toBe("ready");
        expect(invocation?.state).toBe("ready");
        expect(lease?.state).toBe("active");
        expect(alive(receipt!.processes[0].pid)).toBe(true);
        return;
      }

      if (fault) expect(fault.reads).toBeGreaterThan(0);
      const releasedPorts = scanError !== "EACCES";
      expect(outcome).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_CANCELLED", cleanup: {
        releasedPorts, errors: releasedPorts ? [] : [expect.stringMatching(/did not exit when stopped/)],
      } } });
      expect(receipt).toMatchObject({ state: "failed", error: { code: "DEVFN_CANCELLED" } });
      expect(invocation?.state).toBe(releasedPorts ? "failed" : "ready");
      expect(lease?.state).toBe(releasedPorts ? "released" : "active");
      expect(alive(receipt!.processes[0].pid)).toBe(false);
    } finally {
      FilePortRegistry.prototype.markActive = markActive;
      receiptWrites.after = undefined;
      fault?.restore();
      await env.cleanup();
    }
  }, 90_000);

  it("skips a task whose input revision succeeded, reruns it when an input changes, and retries an idempotent task", async () => {
    const env = await fixture("rerun", { idempotent: true, retries: 1 }, { failTimes: 1 });
    try {
      const first = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(first.tasks).toMatchObject([{ status: "succeeded", attempts: [{ attempt: 1, outcome: "failed", exitCode: 7 }, { attempt: 2, outcome: "succeeded" }] }]);
      // A restart replaces the daemons; the task's revision already succeeded.
      const restarted = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, replace: true });
      expect(restarted.tasks).toMatchObject([{ status: "skipped", reason: "succeeded for this input revision", attempts: [] }]);
      expect(await env.runs()).toHaveLength(2);
      // A changed input makes the ready lifecycle stale; the replacement reruns the task first.
      await writeFile(path.join(env.root, "migrations", "001.sql"), "create table two;\n");
      expect(await env.orchestrator.status({ config: env.config, root: env.root })).toMatchObject({ ok: false, state: "degraded" });
      const changed = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, replace: true });
      expect(changed.tasks).toMatchObject([{ status: "succeeded", reason: "input revision changed" }]);
      expect((await env.runs()).at(-1)?.migrations).toBe("create table two;");
    } finally { await env.cleanup(); }
  }, 90_000);

  it("checks a retried task's log path again before each attempt, refusing a link put there after the first", async () => {
    const env = await fixture("relinked", { idempotent: true, retries: 1 }, { failTimes: 1 });
    const victim = await mkdtemp(path.join(os.tmpdir(), "devfn-task-victim-"));
    try {
      await writeFile(path.join(victim, "migrate.log"), "another runtime's log\n");
      const logs = path.join(runtimeDirectory(env.config, env.root, env.identity.instanceId), "logs");
      // Between the attempts, the task's logs directory becomes a link out of its runtime directory.
      receiptWrites.after = (receipt) => {
        const tasks = (receipt as { tasks?: Array<{ attempts: Array<{ outcome: string }> }> }).tasks;
        if (tasks?.[0]?.attempts.length !== 1 || tasks[0].attempts[0].outcome !== "failed") return;
        receiptWrites.after = undefined;
        renameSync(logs, `${logs}.first`);
        symlinkSync(victim, logs);
      };
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED",
        details: { causeCode: "DEVFN_RUNTIME_INVALID" }, message: expect.stringContaining("symlink to") });
      expect(await readFile(path.join(victim, "migrate.log"), "utf8")).toBe("another runtime's log\n");
      expect(await env.runs()).toHaveLength(1);
      expect(await exists(path.join(env.root, "web-started"))).toBe(false);
    } finally { receiptWrites.after = undefined; await env.cleanup(); await rm(victim, { recursive: true, force: true }); }
  }, 60_000);

  it("reruns an on-change task and blocks a run-once task when the selected profile environment changes", async () => {
    for (const rerun of ["on-change", "once"] as const) {
      const env = await fixture(`profile-${rerun}`, { rerun }, {}, { SEED_MODE: "minimal" });
      try {
        await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
        const changed = validateDevFnConfig({ ...env.config, profiles: { default: { ...env.config.profiles.default, environment: { SEED_MODE: "full" } } } });
        if (rerun === "once") {
          await expect(env.orchestrator.up({ config: changed, root: env.root, stateDir: env.stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
          expect(await env.runs()).toHaveLength(1);
        } else {
          expect((await env.orchestrator.up({ config: changed, root: env.root, stateDir: env.stateDir, replace: true })).tasks).toMatchObject([{ status: "succeeded", reason: "input revision changed" }]);
          expect(await env.runs()).toHaveLength(2);
        }
      } finally { await env.cleanup(); }
    }
  }, 120_000);

  it("reruns an on-change task and blocks a run-once task naming DEVFN_PROFILE after a profile switch, and skips a task that does not name it", async () => {
    for (const [rerun, named] of [["on-change", true], ["once", true], ["once", false]] as const) {
      const env = await fixture(`profile-switch-${rerun}-${named}`, { rerun });
      try {
        const config = structuredClone(env.config);
        if (named) config.processes!.migrate.command!.push("{{env.DEVFN_PROFILE}}");
        config.profiles.other = structuredClone(config.profiles.default);
        await env.orchestrator.up({ config, root: env.root, stateDir: env.stateDir });
        const switched = env.orchestrator.up({ config, root: env.root, stateDir: env.stateDir, profile: "other", replace: true });
        if (!named) {
          expect((await switched).tasks).toMatchObject([{ status: "skipped", reason: "succeeded for this input revision" }]);
          expect(await env.runs()).toHaveLength(1);
        } else if (rerun === "once") {
          await expect(switched).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
          expect(await env.runs()).toHaveLength(1);
        } else {
          expect((await switched).tasks).toMatchObject([{ status: "succeeded", reason: "input revision changed" }]);
          expect(await env.runs()).toHaveLength(2);
        }
      } finally { await env.cleanup(); }
    }
  }, 180_000);

  it("never lets a recorded success mask a later attempt of unknown effect", async () => {
    const env = await fixture("masked", { idempotent: true });
    try {
      await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      await env.orchestrator.down({ config: env.config, root: env.root, stateDir: env.stateDir });
      await env.reset({ exit: 9 });
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] }))
        .rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_FAILED" } });
      await env.reset({});
      // The success is for this revision, but the failed attempt after it may have partly applied: the idempotent task runs again.
      const next = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(next.tasks).toMatchObject([{ status: "succeeded", reason: "an attempt since the last success ended failed with unknown effects" }]);
      expect(await env.runs()).toHaveLength(3);
      expect((await env.journal())?.attempts.map((attempt) => attempt.outcome)).toEqual(["succeeded", "failed", "succeeded"]);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("reruns an unresolved idempotent run-once task only at a revision it already ran, never at a changed one", async () => {
    const env = await fixture("once-unresolved", { rerun: "once", idempotent: true });
    try {
      await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      await env.orchestrator.down({ config: env.config, root: env.root, stateDir: env.stateDir });
      await env.reset({ exit: 9 });
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] })).rejects.toMatchObject({ code: "DEVFN_START_FAILED" });
      await env.reset({});
      // The unresolved attempt does not make a changed input revision run without --rerun-task.
      await writeFile(path.join(env.root, "migrations", "001.sql"), "create table two;\n");
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
      expect(await env.runs()).toHaveLength(2);
      // At the revision it already ran, it reruns to resolve that attempt.
      await writeFile(path.join(env.root, "migrations", "001.sql"), "create table one;\n");
      expect((await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).tasks)
        .toMatchObject([{ status: "succeeded", reason: "an attempt since the last success ended failed with unknown effects" }]);
      expect(await env.runs()).toHaveLength(3);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("refuses a changed input for a run-once task before any mutation", async () => {
    const env = await fixture("once", { rerun: "once" });
    try {
      const first = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      await writeFile(path.join(env.root, "migrations", "001.sql"), "create table two;\n");
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
      // The ready lifecycle was not touched.
      expect(await readReceipt(env.config, env.root, env.identity.instanceId)).toMatchObject({ state: "ready", invocationId: first.invocationId });
      expect(await env.runs()).toHaveLength(1);
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["web"], replace: true })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
      const rerun = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"], replace: true });
      expect(rerun.tasks).toMatchObject([{ status: "succeeded", reason: "rerun requested" }]);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("reruns an on-change task and blocks a run-once task when its artifact directory moves", async () => {
    for (const rerun of ["on-change", "once"] as const) {
      const env = await fixture(`artifacts-${rerun}`, { rerun });
      const moved = (artifacts: "runtime" | "shared", runtimeDir?: string) => validateDevFnConfig({ ...env.config, ...(runtimeDir ? { runtimeDir } : {}),
        processes: { ...env.config.processes, migrate: { ...env.config.processes!.migrate, artifacts } } });
      try {
        await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
        await env.orchestrator.down({ config: env.config, root: env.root, stateDir: env.stateDir });
        for (const [index, config] of [moved("runtime"), moved("runtime", ".devfn-moved")].entries()) {
          if (rerun === "once") {
            await expect(env.orchestrator.up({ config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
            expect(await env.runs()).toHaveLength(1);
            continue;
          }
          // Its earlier success wrote somewhere else, so it runs for the directory it now receives.
          const started = await env.orchestrator.up({ config, root: env.root, stateDir: env.stateDir });
          expect(started.tasks).toMatchObject([{ status: "succeeded" }]);
          expect(await env.runs()).toHaveLength(index + 2);
          await env.orchestrator.down({ config, root: env.root, stateDir: env.stateDir });
        }
      } finally { await env.cleanup(); }
    }
  }, 120_000);

  it("records an interrupted attempt as of unknown effect and never as reverted", async () => {
    const env = await fixture("interrupted");
    try {
      const { key } = taskScope(env.config, env.identity.instanceId, { name: "migrate", kind: "process" });
      const exited = await execFileAsync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
      await mkdir(path.join(env.stateDir, "tasks"), { recursive: true });
      await writeFile(path.join(env.stateDir, "tasks", `${key}.json`), JSON.stringify({ version: 1, task: "migrate", scope: "instance", attempts: [
        { invocationId: "crashed", instanceId: env.identity.instanceId, attempt: 1, inputRevision: "x", startedAt: new Date().toISOString(), outcome: "running", effects: "unknown",
          launcher: { pid: Number(exited.stdout) } }] }));
      // The locked start settles the unfinished attempt, records it interrupted and blocks before any lease, receipt or node.
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
      expect((await env.journal())?.attempts).toMatchObject([{ invocationId: "crashed", outcome: "interrupted", effects: "unknown", stopped: true }]);
      expect(await env.runs()).toHaveLength(0);
      expect(await readReceipt(env.config, env.root, env.identity.instanceId)).toBeNull();
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
    } finally { await env.cleanup(); }
  }, 60_000);

  it("rejects a journal whose attempts or success are incomplete before any decision, explicit reruns too", async () => {
    const env = await fixture("incomplete", { idempotent: true });
    try {
      const { key } = taskScope(env.config, env.identity.instanceId, { name: "migrate", kind: "process" });
      await mkdir(path.join(env.stateDir, "tasks"), { recursive: true });
      const at = new Date().toISOString();
      const base = { invocationId: "i", instanceId: env.identity.instanceId, attempt: 1, inputRevision: "x", startedAt: at, endedAt: at };
      const success = { inputRevision: "x", invocationId: "i", instanceId: env.identity.instanceId, completedAt: at };
      const write = async (journal: Record<string, unknown>) => await writeFile(path.join(env.stateDir, "tasks", `${key}.json`), JSON.stringify({ version: 1, task: "migrate", scope: "instance", ...journal }));
      // Shapes DevFn writes still parse: a success, a stopped failure, an interrupted attempt and a gate-closed one.
      await write({ lastSuccess: success, attempts: [{ ...base, outcome: "succeeded", effects: "applied", stopped: true, launcher: { pid: 1 } },
        { ...base, outcome: "failed", effects: "unknown", stopped: true, launcher: { pid: 1 } }, { ...base, outcome: "interrupted", effects: "unknown", stopped: true, launcher: { pid: 1 } },
        { ...base, outcome: "cancelled", effects: "none", stopped: true }] });
      expect((await env.journal())?.attempts).toHaveLength(4);
      for (const journal of [
        { attempts: [{ ...base, outcome: "succeeded", effects: "applied", stopped: true }] },
        { attempts: [{ ...base, outcome: "failed", effects: "unknown", stopped: false }] },
        { attempts: [{ ...base, outcome: "running", effects: "unknown", launcher: { pid: "1" } }] },
        { attempts: [{ ...base, outcome: "done", effects: "unknown", stopped: true }] },
        { attempts: [{ ...base, outcome: "failed", effects: "reverted", stopped: true }] },
        { lastSuccess: { ...success, inputRevision: 1 }, attempts: [{ ...base, outcome: "succeeded", effects: "applied", stopped: true }] },
      ]) {
        await write(journal);
        await expect(env.journal()).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
        await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID" });
      }
      expect(await env.runs()).toHaveLength(0);
      expect(await readReceipt(env.config, env.root, env.identity.instanceId)).toBeNull();
    } finally { await env.cleanup(); }
  }, 60_000);

  it("stops what an earlier attempt left running before the task runs again, and blocks every start while that cannot be verified", async () => {
    const env = await fixture("leftover", { idempotent: true });
    // A process group an earlier attempt could not be verified to stop.
    const leftover = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    const pid = leftover.pid!;
    const record = async (launcher: { pid: number; birthSignature?: string }) => {
      const { key } = taskScope(env.config, env.identity.instanceId, { name: "migrate", kind: "process" });
      await mkdir(path.join(env.stateDir, "tasks"), { recursive: true });
      await writeFile(path.join(env.stateDir, "tasks", `${key}.json`), JSON.stringify({ version: 1, task: "migrate", scope: "instance", attempts: [
        { invocationId: "unstopped", instanceId: "another", attempt: 1, inputRevision: "x", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
          outcome: "failed", exitCode: 1, effects: "unknown", stopped: false, launcher }] }));
    };
    try {
      // Without a verifiable identity DevFn never signals it, and even an explicit rerun blocks before any mutation.
      await record({ pid });
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, rerunTasks: ["migrate"] })).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
      expect(alive(pid)).toBe(true);
      expect(await env.runs()).toHaveLength(0);
      expect(await readReceipt(env.config, env.root, env.identity.instanceId)).toBeNull();
      // With its recorded identity the leftover group is stopped first; the idempotent task then runs.
      await record({ pid, birthSignature: (await processBirthSignature(pid))! });
      const ready = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(ready.tasks).toMatchObject([{ status: "succeeded", reason: "an attempt since the last success ended failed with unknown effects" }]);
      await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
      expect((await env.journal())?.attempts).toMatchObject([{ invocationId: "unstopped", outcome: "failed", stopped: true }, { outcome: "succeeded", stopped: true }]);
    } finally {
      leftover.kill("SIGKILL");
      await env.cleanup();
    }
  }, 60_000);

  it("decides again under the lifecycle lock, so a start waiting on a failing non-idempotent run never mutates", async () => {
    const env = await fixture("waiter", {}, { sleepMs: 1_500, exit: 4 });
    try {
      const first = env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }).catch((error: unknown) => error);
      while (!await exists(path.join(env.root, "task.pid"))) await new Promise((resolve) => setTimeout(resolve, 20));
      // This start's early preflight sees only a running attempt; it then waits for the first start.
      const waiter = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }).catch((error: unknown) => error);
      expect(await first).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_FAILED" } });
      expect(waiter).toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
      // The receipt is still the first start's: the waiter reserved, recorded and started nothing.
      const receipt = await readReceipt(env.config, env.root, env.identity.instanceId);
      expect(receipt).toMatchObject({ state: "failed", tasks: [{ status: "failed", attempts: [{ invocationId: receipt!.invocationId, exitCode: 4 }] }] });
      expect(await env.runs()).toHaveLength(1);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("keeps a ready lifecycle of only setup tasks ready, so a duplicate start runs nothing", async () => {
    const env = await fixture("task-only", { rerun: "always", idempotent: true }, {}, undefined, ["migrate"]);
    try {
      expect(await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }))
        .toMatchObject({ state: "ready", processes: [], services: [], tasks: [{ status: "succeeded" }] });
      expect(await env.orchestrator.status({ config: env.config, root: env.root })).toMatchObject({ state: "ready" });
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).resolves.toMatchObject({ alreadyRunning: true });
      expect(await env.runs()).toHaveLength(1);
      // Only an explicit replacement runs the always task again.
      expect((await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, replace: true })).tasks).toMatchObject([{ status: "succeeded", reason: "rerun always" }]);
      expect(await env.runs()).toHaveLength(2);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("never counts what DevFn writes under the repository as a task input", async () => {
    for (const layout of [{ inputs: ["."], state: "state" }, { inputs: ["data"], state: "data/state", runtimeDir: "data/rt", environmentOutputs: [{ path: "data/app.env" }] }]) {
      const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-own-state-"));
      const outside = await mkdtemp(path.join(os.tmpdir(), "devfn-task-own-runs-"));
      const stateDir = path.join(root, layout.state);
      await mkdir(path.join(root, "data"));
      await writeFile(path.join(root, "data", "seed.sql"), "one\n");
      const manifest = (inputs: string[]) => validateDevFnConfig({ version: 1, project: { id: "own-state" }, ...(layout.runtimeDir ? { runtimeDir: layout.runtimeDir } : {}),
        ...(layout.environmentOutputs ? { environmentOutputs: layout.environmentOutputs } : {}),
        processes: { seed: { adapter: "command", command: [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(outside, "runs.log"))}, "x\\n")`], task: { inputs } } },
        profiles: { default: { processes: ["seed"] } } });
      const config = manifest(layout.inputs);
      const orchestrator = new DevFnOrchestrator();
      const runs = async () => (await readFile(path.join(outside, "runs.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
      try {
        expect(await orchestrator.up({ config, root, stateDir })).toMatchObject({ state: "ready", tasks: [{ status: "succeeded" }] });
        // The receipt, task log, journal, lock and environment outputs DevFn just wrote change no revision.
        expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready" });
        await expect(orchestrator.up({ config, root, stateDir })).resolves.toMatchObject({ alreadyRunning: true });
        expect((await orchestrator.up({ config, root, stateDir, replace: true })).tasks).toMatchObject([{ status: "skipped", reason: "succeeded for this input revision" }]);
        expect(await runs()).toBe(1);
        // A user source in the same input still does.
        await writeFile(path.join(root, "data", "seed.sql"), "two\n");
        expect(await orchestrator.status({ config, root })).toMatchObject({ ok: false, state: "degraded" });
        // An input that names DevFn's own state is rejected before any mutation.
        for (const own of [path.join(layout.runtimeDir ?? ".devfn", "instances"), layout.state]) {
          await expect(taskInputRevision(manifest([own]), root, { name: "seed", kind: "process" }, "default", undefined, undefined, stateDir))
            .rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("DevFn runtime state") });
        }
      } finally {
        await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    }
  }, 90_000);

  it("never counts a directory DevFn creates only to hold its own state, while user content in or beside it still counts", async () => {
    const layouts = [{ state: ".devfn/state", own: [".devfn/instances/i/pid", ".devfn/receipts/i.json", ".devfn/state/tasks/j.json"], user: [".devfn/notes.txt", "notes.txt"] },
      { runtimeDir: "rt/devfn", environmentOutputs: [{ path: "out/env/app.env" }], state: "st/state", own: ["rt/devfn/instances/i/pid", ".devfn/receipts/i.json", "out/env/app.env", "st/state/tasks/j.json"], user: ["out/user.txt", "rt/notes.txt"] }];
    for (const layout of layouts) {
      const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-own-parents-"));
      const config = validateDevFnConfig({ version: 1, project: { id: "own-parents" }, ...(layout.runtimeDir ? { runtimeDir: layout.runtimeDir } : {}),
        ...(layout.environmentOutputs ? { environmentOutputs: layout.environmentOutputs } : {}),
        processes: { seed: { adapter: "command", command: ["node", "seed.mjs"], task: { inputs: ["."], rerun: "once" } } }, profiles: { default: { processes: ["seed"] } } });
      const revision = async () => await taskInputRevision(config, root, { name: "seed", kind: "process" }, "default", undefined, undefined, path.join(root, layout.state));
      try {
        await writeFile(path.join(root, "seed.mjs"), "1\n");
        const fresh = await revision();
        for (const file of layout.own) {
          await mkdir(path.dirname(path.join(root, file)), { recursive: true });
          await writeFile(path.join(root, file), "devfn\n");
        }
        expect(await revision()).toBe(fresh);
        for (const file of layout.user) {
          const before = await revision();
          await mkdir(path.dirname(path.join(root, file)), { recursive: true });
          await writeFile(path.join(root, file), "user\n");
          expect(await revision()).not.toBe(before);
        }
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  });

  it("never counts DevFn state reached through a symlinked ancestor of an input, while user content still counts and a leaf symlink stays a link", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-alias-state-"));
    const config = (inputs: string[]) => validateDevFnConfig({ version: 1, project: { id: "alias-state" }, runtimeDir: "real/data/rt", environmentOutputs: [{ path: "real/data/out/app.env" }],
      processes: { seed: { adapter: "command", command: ["node", "seed.mjs"], task: { inputs, rerun: "once" } } }, profiles: { default: { processes: ["seed"] } } });
    const revision = async (inputs: string[]) => await taskInputRevision(config(inputs), root, { name: "seed", kind: "process" }, "default", undefined, undefined, path.join(root, "real", "data", "state"));
    const write = async (file: string, content: string) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    };
    try {
      await write("real/data/seed.sql", "create table one;\n");
      await write(".devfn/user.txt", "user\n");
      await symlink("real", path.join(root, "alias"));
      await symlink(".", path.join(root, "loop"));
      const fresh = { alias: await revision(["alias/data"]), loop: await revision(["loop/.devfn"]), leaf: await revision(["alias"]) };
      // A state dir, a custom runtime dir and environment outputs under the aliased input, and the default receipts reached through a link to the root.
      for (const [file, content] of [["real/data/state/tasks/seed.json", "{}"], ["real/data/rt/instances/i/pid", "1"], ["real/data/out/app.env", "A=1"], [".devfn/receipts/i.json", "{}"], ["real/data/state/tasks/seed.json", "{\"rewritten\":true}"]]) {
        await write(file, content);
        expect({ alias: await revision(["alias/data"]), loop: await revision(["loop/.devfn"]) }).toEqual({ alias: fresh.alias, loop: fresh.loop });
      }
      await write("real/data/seed.sql", "create table two;\n");
      expect(await revision(["alias/data"])).not.toBe(fresh.alias);
      await write(".devfn/notes.txt", "user\n");
      expect(await revision(["loop/.devfn"])).not.toBe(fresh.loop);
      // A leaf symlink input is hashed as a link: its target's content is not followed, its target is.
      expect(await revision(["alias"])).toBe(fresh.leaf);
      await rm(path.join(root, "alias"));
      await symlink("real/data", path.join(root, "alias"));
      expect(await revision(["alias"])).not.toBe(fresh.leaf);
      await expect(revision(["alias/state"])).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("is DevFn runtime state") });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("lets a start waiting on a failed first start rerun an unresolved idempotent task, as documented", async () => {
    const env = await fixture("waiter-idempotent", { idempotent: true }, { sleepMs: 1_500, exit: 4 });
    try {
      const first = env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir }).catch((error: unknown) => error);
      while (!await exists(path.join(env.root, "task.pid"))) await new Promise((resolve) => setTimeout(resolve, 20));
      // The first attempt already read its behavior; the waiter's attempt succeeds.
      await writeFile(path.join(env.root, "behavior.json"), "{}");
      const waiter = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(await first).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_FAILED" } });
      expect(waiter).toMatchObject({ state: "ready", tasks: [{ status: "succeeded", reason: "an attempt since the last success ended failed with unknown effects" }] });
      expect(await env.runs()).toHaveLength(2);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("runs a never-succeeded run-once task at a changed revision, as on its first start", async () => {
    const env = await fixture("once-never", { rerun: "once", idempotent: true }, { exit: 9 });
    try {
      await expect(env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED" });
      await env.reset({});
      await writeFile(path.join(env.root, "migrations", "001.sql"), "create table two;\n");
      expect((await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir })).tasks).toMatchObject([{ status: "succeeded" }]);
      expect((await env.runs()).map((run) => run.migrations)).toEqual(["create table one;", "create table two;"]);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("runs a task once for duplicate concurrent starts and keeps secrets out of logs, receipts and journals", async () => {
    const env = await fixture("concurrent");
    const previous = process.env.SETUP_TOKEN;
    process.env.SETUP_TOKEN = "setup-secret-value-123";
    try {
      const start = { config: env.config, root: env.root, stateDir: env.stateDir };
      const releaseTask = Promise.withResolvers<void>();
      const ownerFile = path.join(await realpath(env.root), ".devfn", "receipts", "outputs", `lifecycle-${env.identity.instanceId}.lock`, "owner.json");
      let contended = false;
      const first = env.orchestrator.up({ ...start, whileTaskRuns: async (run) => {
        const [result] = await Promise.all([run(), releaseTask.promise]);
        return result;
      } });
      const duplicate = (async () => {
        await expect.poll(() => exists(path.join(env.root, "task.pid")), { timeout: 20_000 }).toBe(true);
        const originalRead = fs.readFile;
        const readSpy = vi.spyOn(fs, "readFile").mockImplementation((async (file, options) => {
          const result = await originalRead(file, options);
          // The lock reads its current owner after the duplicate's mkdir fails with EEXIST.
          if (typeof file === "string" && path.normalize(file) === ownerFile) {
            contended = true;
            releaseTask.resolve();
          }
          return result;
        }) as typeof fs.readFile);
        try {
          syncBuiltinESMExports();
          return await env.orchestrator.up(start);
        } finally {
          readSpy.mockRestore();
          syncBuiltinESMExports();
        }
      })().finally(releaseTask.resolve);
      const outcomes = await Promise.allSettled([first, duplicate]);
      // Both return the one lifecycle; only one of them started it.
      const receipts = outcomes.map((item) => {
        if (item.status === "fulfilled") return item.value;
        const error: unknown = item.reason;
        if (!(error instanceof DevFnError) || error.details?.causeCode === undefined) throw error;
        throw new Error(`${error.code} (causeCode: ${error.details.causeCode}): ${error.message}`, { cause: error });
      });
      expect(contended, "Duplicate start did not encounter the held lifecycle lock").toBe(true);
      expect(new Set(receipts.map((item) => item.invocationId)).size).toBe(1);
      expect(receipts.filter((item) => item.alreadyRunning)).toHaveLength(1);
      expect(await env.runs()).toHaveLength(1);
      expect((await env.runs())[0].token).toBe("setup-secret-value-123");
      const receipt = await readReceipt(env.config, env.root, env.identity.instanceId);
      const log = await readFile(receipt!.tasks![0].logPath!, "utf8");
      expect(log).toContain("setup with [REDACTED]");
      const logs = await env.orchestrator.logs({ config: env.config, root: env.root, name: "migrate" });
      for (const text of [log, logs.migrate, JSON.stringify(receipt), JSON.stringify(await env.journal())]) expect(text).not.toContain("setup-secret-value-123");
      // A rotated secret is not a changed input revision.
      process.env.SETUP_TOKEN = "rotated-secret-value-456";
      const restarted = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir, replace: true });
      expect(restarted.tasks).toMatchObject([{ status: "skipped" }]);
    } finally {
      if (previous === undefined) delete process.env.SETUP_TOKEN; else process.env.SETUP_TOKEN = previous;
      await env.cleanup();
    }
  }, 90_000);
});

describe("tasks consuming targets shared across worktrees (real local processes)", () => {
  // Two worktrees of one project sharing a state directory, as on one machine.
  const worktrees = async (name: string, resources: Record<string, unknown>, consumed: string[], task: Partial<TaskSpec> = {},
    extra: { migrate?: Record<string, unknown>; environment?: Record<string, string> } = {}) => {
    const base = await mkdtemp(path.join(os.tmpdir(), `devfn-task-${name}-`));
    const stateDir = path.join(base, "state");
    const config = validateDevFnConfig({ version: 1, project: { id: `task-${name}` }, ports: { web: { env: "WEB_PORT" } },
      processes: {
        // An undefined key in extra.migrate removes it.
        migrate: Object.fromEntries(Object.entries({ adapter: "command", command: [process.execPath, "task.mjs"], resources: consumed, task: { inputs: ["migrations"], ...task }, ...extra.migrate })
          .filter(([, value]) => value !== undefined)),
        web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], dependsOn: ["migrate"], health: { type: "http", port: "web", timeoutMs: 10_000 } },
      },
      resources, profiles: { default: { processes: ["web"], ...(extra.environment ? { environment: extra.environment } : {}) } } });
    const roots: string[] = [];
    for (const worktree of ["a", "b"]) {
      const root = path.join(base, worktree);
      await mkdir(path.join(root, "migrations"), { recursive: true });
      await writeFile(path.join(root, "migrations", "001.sql"), "create table one;\n");
      await writeFile(path.join(root, "task.mjs"), taskScript);
      await writeFile(path.join(root, "server.mjs"), serverScript);
      await writeFile(path.join(root, "behavior.json"), JSON.stringify({ sleepMs: 1_000 }));
      // What a task did to a shared target is visible from every worktree.
      await writeFile(path.join(root, "migrated"), "1");
      roots.push(root);
    }
    const orchestrator = new DevFnOrchestrator();
    const runs = async () => (await Promise.all(roots.map(async (root) => (await readFile(path.join(root, "runs.log"), "utf8").catch(() => "")).split("\n").filter(Boolean)))).flat();
    const cleanup = async () => {
      for (const root of roots) await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    };
    return { config, roots, stateDir, orchestrator, runs, cleanup };
  };

  it("runs a non-idempotent task consuming a remote service once for every worktree, also for concurrent starts", async () => {
    const env = await worktrees("remote-service", { api: { kind: "service", defaultTarget: "remote", targets: { remote: { url: "https://api.example.test" } } } }, ["api"]);
    try {
      const started = await Promise.all(env.roots.map(async (root) => await env.orchestrator.up({ config: env.config, root, stateDir: env.stateDir })));
      expect(started.map((receipt) => receipt.state)).toEqual(["ready", "ready"]);
      expect(started.map((receipt) => receipt.tasks![0].status).sort()).toEqual(["skipped", "succeeded"]);
      expect(await env.runs()).toHaveLength(1);
      // A later start in either worktree decides from the same record.
      const restarted = await env.orchestrator.up({ config: env.config, root: env.roots[1], stateDir: env.stateDir, replace: true });
      expect(restarted.tasks).toMatchObject([{ status: "skipped", reason: "succeeded for this input revision" }]);
      expect(await env.runs()).toHaveLength(1);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("rejects per-runtime artifacts for a task that runs once for every worktree, before any mutation", async () => {
    const env = await worktrees("shared-artifacts", { api: { kind: "service", defaultTarget: "remote", targets: { remote: { url: "https://api.example.test" } } } }, ["api"], {}, { migrate: { artifacts: "runtime" } });
    try {
      await expect(env.orchestrator.up({ config: env.config, root: env.roots[0], stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID", details: { task: "migrate", shared: ["api"] } });
      expect(await env.runs()).toHaveLength(0);
      expect(await exists(env.stateDir)).toBe(false);
    } finally { await env.cleanup(); }
  }, 60_000);

  it("rejects a task mixing shared and per-instance targets in every worktree before any mutation", async () => {
    const resources = {
      db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } },
      cache: { kind: "cache", defaultTarget: "remote", targets: { remote: { url: "redis://cache.example.test:6379" } } },
    };
    for (const task of [{}, { idempotent: true }]) {
      const env = await worktrees("mixed", resources, ["db", "cache"], task);
      try {
        const outcomes = await Promise.all(env.roots.map(async (root) => await env.orchestrator.up({ config: env.config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
        for (const outcome of outcomes) {
          expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", details: { task: "migrate", shared: ["db"], instance: ["cache"] } });
        }
        expect(await env.runs()).toHaveLength(0);
        expect(await exists(env.stateDir)).toBe(false);
      } finally { await env.cleanup(); }
    }
  }, 90_000);

  it("rejects a shared-scope task's reference to a per-worktree generated value in its env, argv, script or profile environment, in every worktree before any mutation", async () => {
    const db = { db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } } };
    const cases: Array<[Parameters<typeof worktrees>[4], string]> = [
      [{ migrate: { env: { TENANT: "{{env.DEVFN_INSTANCE_ID}}" } } }, "processes.migrate.env: task migrate completes once for every worktree, so it cannot reference DEVFN_INSTANCE_ID"],
      [{ migrate: { command: [process.execPath, "task.mjs", "{{env.DEVFN_URL_WEB}}"] } }, "processes.migrate.command: task migrate completes once for every worktree, so it cannot reference DEVFN_URL_WEB"],
      [{ migrate: { adapter: "npm", command: undefined, script: "migrate:{{env.WEB_PORT}}" } }, "processes.migrate.script: task migrate completes once for every worktree, so it cannot reference WEB_PORT"],
      [{ environment: { WEB: "{{env.DEVFN_PORT_WEB}}" } }, "profiles.default.environment.WEB: task migrate completes once for every worktree, so it cannot reference DEVFN_PORT_WEB, which differs per worktree. Move WEB from the profile environment"],
      [{ migrate: { env: { PROFILE: "{{env.DEVFN_PROFILE}}" } } }, "cannot reference DEVFN_PROFILE"],
    ];
    for (const [extra, message] of cases) {
      const env = await worktrees("shared-instance-value", db, ["db"], {}, extra);
      try {
        const outcomes = await Promise.all(env.roots.map(async (root) => await env.orchestrator.up({ config: env.config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
        for (const outcome of outcomes) expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining(message) });
        expect(await env.runs()).toHaveLength(0);
        expect(await exists(env.stateDir)).toBe(false);
      } finally { await env.cleanup(); }
    }
  }, 120_000);

  it("withholds every per-worktree generated value from a shared-scope task, while an instance-scope task and other nodes keep receiving and referencing them", () => {
    const config = validateDevFnConfig({ version: 1, project: { id: "task-shared-generated" }, ports: { web: { env: "WEB_PORT" } },
      processes: {
        migrate: { adapter: "command", command: ["node", "task.mjs"], resources: ["db"], env: { PROJECT: "{{env.DEVFN_PROJECT_ID}}", DB: "{{env.DEVFN_RESOURCE_DB_URL}}" }, task: {} },
        local: { adapter: "command", command: ["node", "task.mjs", "{{env.DEVFN_URL_WEB}}"], env: { TENANT: "{{env.DEVFN_INSTANCE_ID}}", PORT: "{{env.WEB_PORT}}" }, task: {} },
        web: { adapter: "command", command: ["node", "server.mjs"], ports: ["web"], dependsOn: ["migrate", "local"], env: { TENANT: "{{env.DEVFN_INSTANCE_ID}}" }, health: { type: "http", port: "web" } },
      },
      services: { seed: { adapter: "compose", service: "seed", resources: ["db"], task: {} } },
      resources: { db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } } },
      profiles: { default: { processes: ["web"], services: ["seed"] } } });
    const plan = createPlan(config);
    const composeNetworks = { seed: ["default"] };
    const input = { config, plan, ownerId: "owner-a", ports: { web: 4100 }, composeNetworks, resources: planResources({ config, plan, ownerId: "owner-a", ports: { web: 4100 }, platform: "linux", composeNetworks }) };
    const resolved = resolveEndpointTemplates(input);
    const perWorktree = (values: Record<string, string>) => Object.keys(values).filter((key) => /^DEVFN_(INSTANCE_ID|PROFILE|PORT_|URL_|PUBLIC_URL_)/.test(key) || key === "WEB_PORT");
    for (const name of ["migrate", "seed"]) {
      expect(perWorktree(resolved.nodes[name].generated!)).toEqual([]);
      expect(perWorktree(resolved.nodes[name].environment)).toEqual([]);
    }
    expect(resolved.nodes.migrate.generated).toMatchObject({ DEVFN_PROJECT_ID: "task-shared-generated", DEVFN_RESOURCE_DB_URL: expect.stringContaining("db.example.test") });
    expect(resolved.nodes.migrate.environment).toMatchObject({ PROJECT: "task-shared-generated", DB: expect.stringContaining("db.example.test") });
    expect(resolved.nodes.local.generated).toMatchObject({ DEVFN_INSTANCE_ID: "owner-a", DEVFN_PORT_WEB: "4100", WEB_PORT: "4100", DEVFN_URL_WEB: "http://127.0.0.1:4100" });
    expect(resolved.nodes.local.environment).toMatchObject({ TENANT: "owner-a", PORT: "4100" });
    expect(resolved.nodes.local.command).toContain("http://127.0.0.1:4100");
    expect(resolved.nodes.web.environment).toMatchObject({ TENANT: "owner-a", DEVFN_PORT_WEB: "4100" });
    // A shared-scope Compose task's interpolation of a per-worktree value fails like any other reference.
    expect(() => resolveEndpointTemplates({ ...input, composeReferences: { seed: new Set(["DEVFN_INSTANCE_ID"]) } })).toThrow(expect.objectContaining({ code: "DEVFN_RUNTIME_INVALID",
      message: expect.stringContaining("services.seed.compose: task seed completes once for every worktree, so it cannot reference DEVFN_INSTANCE_ID") }));
  });

  it("treats browser state isolated per worktree as per-instance, and shared browser state as the same in every worktree", async () => {
    const api = { kind: "service", defaultTarget: "remote", targets: { remote: { url: "https://api.example.test" } } };
    for (const namespace of [{ namespace: { sharing: "isolated" } }, {}]) {
      const env = await worktrees("browser-isolated", { api, session: { kind: "browser", cookies: ["sid"], ...namespace } }, ["api", "session"]);
      try {
        const outcomes = await Promise.all(env.roots.map(async (root) => await env.orchestrator.up({ config: env.config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
        for (const outcome of outcomes) expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", details: { task: "migrate", shared: ["api"], instance: ["session"] } });
        expect(await env.runs()).toHaveLength(0);
        expect(await exists(env.stateDir)).toBe(false);
      } finally { await env.cleanup(); }
    }
    const env = await worktrees("browser-shared", { api, session: { kind: "browser", cookies: ["sid"], namespace: { sharing: "shared" } } }, ["api", "session"]);
    try {
      // An early rejection must not start cleanup while the other worktree is still starting.
      const outcomes = await Promise.allSettled(env.roots.map((root) => env.orchestrator.up({ config: env.config, root, stateDir: env.stateDir })));
      const started = outcomes.map((outcome) => {
        if (outcome.status === "rejected") throw outcome.reason;
        return outcome.value;
      });
      const tasks = started.map((receipt) => receipt.tasks![0]);
      expect(tasks.map(({ status }) => status).sort()).toEqual(["skipped", "succeeded"]);
      expect(new Set(tasks.map(({ inputRevision }) => inputRevision)).size).toBe(1);
      expect(await env.runs()).toHaveLength(1);
    } finally { await env.cleanup(); }
  }, 90_000);

  it("gives a shared-scope task the same scope and input revision in every worktree, for every resource kind", async () => {
    const remote = (url: string) => ({ defaultTarget: "remote", targets: { remote: { url } } });
    const resources: Record<string, unknown> = {
      api: { kind: "service", ...remote("https://api.example.test") },
      db: { kind: "database", namespace: { level: "schema", database: "app", sharing: "shared" }, ...remote("postgres://db.example.test:5432") },
      cache: { kind: "cache", namespace: { sharing: "shared" }, ...remote("redis://cache.example.test:6379") },
      objects: { kind: "object-store", namespace: { sharing: "shared" }, ...remote("https://objects.example.test/bucket") },
      events: { kind: "broker", topics: ["orders"], consumerGroup: "workers", namespace: { sharing: "shared" }, ...remote("kafka://broker.example.test:9092") },
      session: { kind: "browser", cookies: ["sid"], storageKeys: ["draft"], namespace: { sharing: "shared" } },
    };
    const config = validateDevFnConfig({ version: 1, project: { id: "task-shared-kinds" },
      processes: { migrate: { adapter: "command", command: ["node", "task.mjs"], resources: Object.keys(resources), task: { inputs: ["migrations"] } } },
      resources, profiles: { default: { processes: ["migrate"] } } });
    const base = await mkdtemp(path.join(os.tmpdir(), "devfn-task-shared-kinds-"));
    try {
      const outcomes = [];
      for (const worktree of ["a", "b"]) {
        const root = path.join(base, worktree);
        await mkdir(path.join(root, "migrations"), { recursive: true });
        await writeFile(path.join(root, "migrations", "001.sql"), "create table one;\n");
        const plan = createPlan(config);
        const planned = planResources({ config, plan, ownerId: `owner-${worktree}`, runtimeId: worktree.repeat(32), ports: {}, platform: "linux" });
        const node = { name: "migrate", kind: "process" } as const;
        outcomes.push({ scope: taskScope(config, `instance-${worktree}`, node, planned), revision: await taskInputRevision(config, root, node, plan.profile, planned) });
      }
      expect(outcomes[0].scope.scope).toBe("shared");
      expect(outcomes[1]).toEqual(outcomes[0]);
    } finally { await rm(base, { recursive: true, force: true }); }
  });

  it("decides a run-once task over a whole worktree alike whether or not DevFn has initialized that worktree", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "devfn-task-shared-tree-"));
    const stateDir = path.join(base, "state");
    const config = validateDevFnConfig({ version: 1, project: { id: "task-shared-tree" },
      processes: { seed: { adapter: "command", command: [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(base, "runs.log"))}, "x\\n")`], resources: ["db"], task: { inputs: ["."], rerun: "once" } } },
      resources: { db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } } },
      profiles: { default: { processes: ["seed"] } } });
    const [a, b] = ["a", "b"].map((worktree) => path.join(base, worktree));
    const orchestrator = new DevFnOrchestrator();
    try {
      for (const root of [a, b]) {
        await mkdir(path.join(root, "migrations"), { recursive: true });
        await writeFile(path.join(root, "migrations", "001.sql"), "create table one;\n");
      }
      // Initialized a records the success; fresh b, and a again, decide from it.
      const started = [await orchestrator.up({ config, root: a, stateDir }), await orchestrator.up({ config, root: b, stateDir }), await orchestrator.up({ config, root: a, stateDir, replace: true })];
      expect(started.map((receipt) => receipt.tasks![0].status)).toEqual(["succeeded", "skipped", "skipped"]);
      expect(new Set(started.map((receipt) => receipt.tasks![0].inputRevision)).size).toBe(1);
      expect((await readFile(path.join(base, "runs.log"), "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
    } finally {
      for (const root of [a, b]) await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    }
  }, 90_000);

  // A Compose task runs in each worktree's own project, so a volume Compose names after that project is different state per worktree.
  const composeWorktrees = async (name: string, volume: string, consumed: string[], service: string[] = []) => {
    const base = await mkdtemp(path.join(os.tmpdir(), `devfn-task-${name}-`));
    const config = validateDevFnConfig({ version: 1, project: { id: `task-${name}` },
      services: { seed: { adapter: "compose", service: "seed", resources: consumed, task: {} } },
      resources: { db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } } },
      profiles: { default: { services: ["seed"] } } });
    const roots = ["a", "b"].map((worktree) => path.join(base, worktree));
    for (const root of roots) {
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, "compose.yaml"), ["services:", "  seed:", "    image: busybox", "    volumes: [\"data:/data\"]",
        "    command: [sh, -c, 'touch /data/seeded && echo seeded']", ...service, "volumes:", `  data: ${volume}`, ""].join("\n"));
    }
    return { base, config, roots, stateDir: path.join(base, "state") };
  };
  const revisions = async (env: Awaited<ReturnType<typeof composeWorktrees>>) => await Promise.all(env.roots.map(async (root, index) => {
    const plan = createPlan(env.config);
    const planned = planResources({ config: env.config, plan, ownerId: `owner-${index}`, runtimeId: String(index).repeat(32), ports: {}, platform: "linux" });
    const node = { name: "seed", kind: "service" } as const;
    return { scope: taskScope(env.config, `instance-${index}`, node, planned).scope, revision: await taskInputRevision(env.config, root, node, plan.profile, planned) };
  }));

  it("rejects a shared-scope Compose task using any value derived from its per-worktree project name, in every worktree before any mutation", async () => {
    const project = "$" + "{COMPOSE_PROJECT_NAME}";
    const cases: Array<[string, string[], string]> = [["{}", [], "volume data"], [`{ name: "${project}-data" }`, [], "volume data"], [`{ name: "data-${project}" }`, [], "volume data"],
      [`{ external: true, name: "${project}-x" }`, [], "volume data"], ["{ name: devfn-task-fixture-data }", ["    environment:", `      TARGET_DB: "${project}"`], "definition"],
      // Every selected config and secret the task observes counts: its content and the variable it reads.
      ["{ name: devfn-task-fixture-data }", ["    configs: [settings]", "configs:", "  settings:", `    content: "target=${project}"`], "config settings"],
      ["{ name: devfn-task-fixture-data }", ["    configs: [settings]", "configs:", "  settings:", `    environment: "SETTINGS_${project}"`], "config settings"],
      ["{ name: devfn-task-fixture-data }", ["    secrets: [token]", "secrets:", "  token:", `    environment: "TOKEN_${project}"`], "secret token"]];
    for (const [volume, service, part] of cases) {
      const env = await composeWorktrees("compose-project-volume", volume, ["db"], service);
      try {
        const outcomes = await Promise.all(env.roots.map(async (root) => await new DevFnOrchestrator().up({ config: env.config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
        for (const outcome of outcomes) {
          expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining(`services.seed.file: Compose ${part} depends on the per-worktree Compose project name, but this task's completion is shared across worktrees`) });
        }
        expect(await exists(env.stateDir)).toBe(false);
      } finally { await rm(env.base, { recursive: true, force: true }); }
    }
  }, 240_000);

  it("rejects a shared-scope Compose task interpolating a per-worktree generated value, in every worktree before any mutation", async () => {
    const env = await composeWorktrees("compose-instance-value", "{ name: devfn-task-fixture-data }", ["db"], ["    environment:", "      TENANT: \"$" + "{DEVFN_INSTANCE_ID}\""]);
    try {
      const outcomes = await Promise.all(env.roots.map(async (root) => await new DevFnOrchestrator().up({ config: env.config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("services.seed.compose: task seed completes once for every worktree, so it cannot reference DEVFN_INSTANCE_ID") });
      }
      expect(await exists(env.stateDir)).toBe(false);
    } finally { await rm(env.base, { recursive: true, force: true }); }
  }, 120_000);

  it("keeps a shared-scope Compose task using an external or explicitly named volume shared, and an instance-scope one using a project volume per worktree", async () => {
    // Literal configs and secrets stay shared: Compose names their objects after the project itself, as it does the default network.
    const literal = ["    configs: [settings]", "    secrets: [token]", "configs:", "  settings:", "    content: target=app", "secrets:", "  token:", "    file: ./token.txt"];
    for (const [volume, service] of [["{ external: true }", []], ["{ name: devfn-task-fixture-data }", []], ["{ name: devfn-task-fixture-data }", literal]] as const) {
      const env = await composeWorktrees("compose-shared-volume", volume, ["db"], [...service]);
      try {
        const [a, b] = await revisions(env);
        expect(a.scope).toBe("shared");
        expect(b).toEqual(a);
      } finally { await rm(env.base, { recursive: true, force: true }); }
    }
    const env = await composeWorktrees("compose-instance-volume", "{}", []);
    try {
      expect((await revisions(env)).map((item) => item.scope)).toEqual(["instance", "instance"]);
    } finally { await rm(env.base, { recursive: true, force: true }); }
  }, 180_000);

  it("gives a Compose task whose selected resources use leased values one input revision before and after the lease, while other values still count", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-compose-lease-"));
    try {
      const config = validateDevFnConfig({ version: 1, project: { id: "task-compose-lease" }, ports: { web: { env: "WEB_PORT" }, redis: {} },
        processes: { web: { adapter: "command", command: ["node", "server.mjs"], ports: ["web"] }, redis: { adapter: "command", command: ["redis-server"], ports: ["redis"] } },
        services: { seed: { adapter: "compose", service: "seed", resources: ["cache"], task: { rerun: "once" },
          env: { UPSTREAM: "http://host.docker.internal:{{env.DEVFN_PORT_WEB}}", ALIASED: "{{env.UPSTREAM}}/{{env.WEB_PORT}}", CACHE: "{{env.DEVFN_RESOURCE_CACHE_URL}}" } } },
        resources: { cache: { kind: "cache", defaultTarget: "local", targets: { local: { node: "redis", port: "redis", scheme: "redis" } } } },
        profiles: { default: { processes: ["web", "redis"], services: ["seed"] } } });
      const compose = (label: string) => ["services:", "  seed:", "    image: busybox", "    configs: [settings]", "    volumes: [\"data:/data\"]",
        "configs:", "  settings:", "    content: \"upstream=$" + "{UPSTREAM} aliased=$" + "{ALIASED} cache=$" + "{CACHE}\"",
        "volumes:", "  data:", "    labels:", `      marker: "${label}-$` + "{UPSTREAM}\"", ""].join("\n");
      const plan = createPlan(config);
      const node = { name: "seed", kind: "service" } as const;
      // The decision resolves every port as 1 before any lease; the run and later reuse checks resolve the leased ports.
      const revision = async (ports: Record<string, number>) => {
        const composeNetworks = { seed: ["default"] };
        const resources = planResources({ config, plan, ownerId: "owner-a", ports, platform: "darwin", composeNetworks });
        const resolved = resolveEndpointTemplates({ config, plan, ownerId: "owner-a", ports, composeNetworks, resources });
        return await taskInputRevision(config, root, node, plan.profile, resources, resolved.nodes.seed.environment);
      };
      await writeFile(path.join(root, "compose.yaml"), compose("one"));
      const preflight = await revision({ web: 1, redis: 1 });
      expect(await revision({ web: 4100, redis: 4107 })).toBe(preflight);
      expect(await revision({ web: 4200, redis: 4207 })).toBe(preflight);
      // A value that is not leased still counts, in the resource and in the env the resource reads.
      await writeFile(path.join(root, "compose.yaml"), compose("two"));
      expect(await revision({ web: 4100, redis: 4107 })).not.toBe(preflight);
      // A leased value is masked only as written: the env written around it counts.
      await writeFile(path.join(root, "compose.yaml"), compose("one"));
      config.services!.seed.env!.UPSTREAM = "http://other.example.test:{{env.DEVFN_PORT_WEB}}";
      expect(await revision({ web: 4100, redis: 4107 })).not.toBe(preflight);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 120_000);

  it.skipIf(process.env.DEVFN_REAL_COMPOSE !== "1")("runs a shared-scope Compose task with an explicitly named volume once for every worktree, and an instance-scope one in each", async () => {
    const volume = `devfn-task-shared-volume-${process.pid}`;
    for (const [consumed, statuses] of [[["db"], ["succeeded", "skipped"]], [[], ["succeeded", "succeeded"]]] as const) {
      const env = await composeWorktrees(`compose-run-${consumed.length}`, consumed.length ? `{ name: ${volume} }` : "{}", [...consumed]);
      const orchestrator = new DevFnOrchestrator();
      try {
        const started = [];
        for (const root of env.roots) started.push(await orchestrator.up({ config: env.config, root, stateDir: env.stateDir }));
        expect(started.map((receipt) => receipt.tasks![0].status)).toEqual(statuses);
        if (consumed.length) expect(started[1].tasks![0]).toMatchObject({ reason: "succeeded for this input revision", inputRevision: started[0].tasks![0].inputRevision });
      } finally {
        for (const root of env.roots) {
          await orchestrator.down({ config: env.config, root, stateDir: env.stateDir }).catch(() => undefined);
          const project = composeProjectName("devfn", (await resolveInstanceIdentity(env.config.project.id, root)).instanceId);
          await execFileAsync("docker", ["network", "rm", `${project}_default`]).catch(() => undefined);
          await execFileAsync("docker", ["volume", "rm", "-f", `${project}_data`]).catch(() => undefined);
        }
        await rm(env.base, { recursive: true, force: true });
        await execFileAsync("docker", ["volume", "rm", "-f", volume]).catch(() => undefined);
      }
    }
  }, 240_000);
});

describe("tasks observe only the resources they declare", () => {
  const api = { kind: "service", defaultTarget: "a", targets: { a: { url: "https://a.example.test" }, b: { url: "https://b.example.test" } } };
  const manifest = (task: Record<string, unknown> = {}, profiles: Record<string, unknown> = {}) => validateDevFnConfig({ version: 1, project: { id: "task-observed" }, ports: { web: {} },
    processes: {
      migrate: { adapter: "command", command: [process.execPath, "task.mjs"], task: { inputs: ["migrations"] }, ...task },
      web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], dependsOn: ["migrate"], health: { type: "http", port: "web", timeoutMs: 10_000 } },
    },
    // Each profile selects a target of api, so every node but a task that does not declare it receives its values.
    resources: { api }, profiles: { default: { processes: ["web"], resources: { api: "a" } }, b: { processes: ["web"], resources: { api: "b" } }, ...profiles } });
  const roots = async (name: string, count: number) => {
    const base = await mkdtemp(path.join(os.tmpdir(), `devfn-task-${name}-`));
    const created: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const root = path.join(base, String(index));
      await mkdir(path.join(root, "migrations"), { recursive: true });
      await writeFile(path.join(root, "migrations", "001.sql"), "create table one;\n");
      await writeFile(path.join(root, "task.mjs"), taskScript);
      await writeFile(path.join(root, "server.mjs"), serverScript);
      await writeFile(path.join(root, "behavior.json"), "{}");
      await writeFile(path.join(root, "migrated"), "1");
      created.push(root);
    }
    const runs = async () => (await Promise.all(created.map(async (root) => (await readFile(path.join(root, "runs.log"), "utf8").catch(() => "")).split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { api: string | null })))).flat();
    return { base, roots: created, stateDir: path.join(base, "state"), runs };
  };

  it("rejects a reference to an undeclared resource in a task's argv, env or profile environment in every worktree before any mutation", async () => {
    const reference = "{{env.DEVFN_RESOURCE_API_URL}}";
    for (const config of [
      manifest({ command: [process.execPath, "task.mjs", reference] }),
      manifest({ env: { API: reference } }),
      manifest({}, { default: { processes: ["web"], resources: { api: "a" }, environment: { API: reference } } }),
    ]) {
      const env = await roots("undeclared", 2);
      const orchestrator = new DevFnOrchestrator();
      try {
        const outcomes = await Promise.all(env.roots.map(async (root) => await orchestrator.up({ config, root, stateDir: env.stateDir }).catch((error: unknown) => error)));
        for (const outcome of outcomes) {
          expect(outcome).toMatchObject({ code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining("references DEVFN_RESOURCE_API_URL of resource api, which it does not declare") });
        }
        expect(await env.runs()).toHaveLength(0);
        expect(await exists(env.stateDir)).toBe(false);
      } finally {
        for (const root of env.roots) await orchestrator.down({ config, root, stateDir: env.stateDir }).catch(() => undefined);
        await rm(env.base, { recursive: true, force: true });
      }
    }
  }, 90_000);

  it("rejects a Compose task's interpolation of an undeclared resource before any mutation", async () => {
    const env = await roots("undeclared-compose", 1);
    const config = validateDevFnConfig({ version: 1, project: { id: "task-observed-compose" }, services: { seed: { adapter: "compose", service: "seed", task: {} } },
      resources: { api }, profiles: { default: { services: ["seed"], resources: { api: "a" } } } });
    try {
      await writeFile(path.join(env.roots[0], "compose.yaml"), "services:\n  seed:\n    image: busybox\n    environment:\n      API: ${DEVFN_RESOURCE_API_URL}\n");
      await expect(new DevFnOrchestrator().up({ config, root: env.roots[0], stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID",
        message: expect.stringContaining("services.seed.compose: task seed references DEVFN_RESOURCE_API_URL of resource api") });
      expect(await exists(env.stateDir)).toBe(false);
    } finally { await rm(env.base, { recursive: true, force: true }); }
  }, 60_000);

  it("tells a task the profile environment gives an undeclared resource value how to move it, which the task then never receives", async () => {
    const reference = "{{env.DEVFN_RESOURCE_API_URL}}";
    const config = (moved: boolean) => validateDevFnConfig({ version: 1, project: { id: "task-observed-profile" }, ports: { web: {} },
      processes: {
        migrate: { adapter: "command", command: [process.execPath, "task.mjs"], task: { inputs: ["migrations"] } },
        web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], dependsOn: ["migrate"], health: { type: "http", port: "web", timeoutMs: 10_000 },
          ...(moved ? { env: { API: reference } } : {}) },
      },
      resources: { api }, profiles: { default: { processes: ["web"], resources: { api: "a" }, ...(moved ? {} : { environment: { API: reference } }) } } });
    const env = await roots("undeclared-profile", 1);
    const orchestrator = new DevFnOrchestrator();
    try {
      await expect(orchestrator.up({ config: config(false), root: env.roots[0], stateDir: env.stateDir })).rejects.toMatchObject({ code: "DEVFN_RUNTIME_INVALID",
        message: expect.stringContaining("move API from the profile environment to the env of the nodes that use it") });
      expect(await exists(env.stateDir)).toBe(false);
      // The documented way out: the nodes that use it receive it, the task does not.
      const receipt = await orchestrator.up({ config: config(true), root: env.roots[0], stateDir: env.stateDir });
      expect(receipt.tasks).toMatchObject([{ status: "succeeded" }]);
      expect((await env.runs()).map((run) => run.api)).toEqual([null]);
    } finally {
      await orchestrator.down({ config: config(true), root: env.roots[0], stateDir: env.stateDir }).catch(() => undefined);
      await rm(env.base, { recursive: true, force: true });
    }
  }, 90_000);

  it("resolves no undeclared resource value for a native or Compose task, while other native processes keep receiving every selected one", () => {
    const config = validateDevFnConfig({ version: 1, project: { id: "task-observed-values" },
      processes: { migrate: { adapter: "command", command: ["node", "task.mjs"], task: {} }, check: { adapter: "command", command: ["node", "check.mjs"], resources: ["api"], task: {} },
        worker: { adapter: "command", command: ["node", "worker.mjs"] } },
      services: { seed: { adapter: "compose", service: "seed", task: {} } },
      resources: { api }, profiles: { default: { processes: ["migrate", "check", "worker"], services: ["seed"], resources: { api: "a" } } } });
    const plan = createPlan(config);
    const composeNetworks = { seed: ["default"] };
    const resolved = resolveEndpointTemplates({ config, plan, ownerId: "owner-a", ports: {}, composeNetworks,
      resources: planResources({ config, plan, ownerId: "owner-a", ports: {}, platform: "linux", composeNetworks }) });
    expect(resolved.generated.DEVFN_RESOURCE_API_URL).toBe("https://a.example.test");
    for (const name of ["migrate", "seed"]) {
      expect(resolved.nodes[name].environment).not.toHaveProperty("DEVFN_RESOURCE_API_URL");
      expect(Object.keys(resolved.nodes[name].generated!).filter((key) => key.startsWith("DEVFN_RESOURCE_"))).toEqual([]);
    }
    expect(resolved.nodes.check.generated!.DEVFN_RESOURCE_API_URL).toBe("https://a.example.test");
    // A native process that is not a task keeps receiving every selected resource's values, as before tasks existed.
    expect(resolved.nodes.worker.environment.DEVFN_RESOURCE_API_URL).toBe("https://a.example.test");
    expect(resolved.nodes.worker.generated).toBeUndefined();
  });

  it("gives a task no undeclared resource value, and reruns a task declaring the resource when its target changes", async () => {
    const env = await roots("observed", 1);
    const root = env.roots[0];
    const orchestrator = new DevFnOrchestrator();
    const undeclared = manifest();
    const declared = manifest({ resources: ["api"] });
    try {
      // The undeclared target never reaches the task, so the skip after a target switch observes nothing changed.
      expect((await orchestrator.up({ config: undeclared, root, stateDir: env.stateDir })).tasks).toMatchObject([{ status: "succeeded" }]);
      expect((await orchestrator.up({ config: undeclared, root, stateDir: env.stateDir, profile: "b", replace: true })).tasks).toMatchObject([{ status: "skipped" }]);
      expect((await env.runs()).map((run) => run.api)).toEqual([null]);
      await orchestrator.down({ config: undeclared, root, stateDir: env.stateDir });
      expect((await orchestrator.up({ config: declared, root, stateDir: env.stateDir })).tasks).toMatchObject([{ status: "succeeded" }]);
      expect((await orchestrator.up({ config: declared, root, stateDir: env.stateDir, profile: "b", replace: true })).tasks).toMatchObject([{ status: "succeeded" }]);
      expect((await env.runs()).map((run) => run.api)).toEqual([null, "https://a.example.test", "https://b.example.test"]);
    } finally {
      await orchestrator.down({ config: declared, root, stateDir: env.stateDir }).catch(() => undefined);
      await rm(env.base, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("task scope locks", () => {
  it("takes over a scope lock whose holder is verified dead well within a short task's wait", async () => {
    const env = await fixture("dead-holder", { timeoutMs: 2_000 });
    try {
      const { key } = taskScope(env.config, env.identity.instanceId, { name: "migrate", kind: "process" });
      // A DevFn that died while holding the lock, a few seconds after taking it.
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      const birthSignature = await processBirthSignature(holder.pid!);
      holder.kill("SIGKILL");
      while (alive(holder.pid!)) await new Promise((resolve) => setTimeout(resolve, 20));
      const lock = path.join(env.stateDir, "tasks", `${key}.lock`);
      await mkdir(lock, { recursive: true });
      await writeFile(path.join(lock, "owner.json"), JSON.stringify({ token: "dead", pid: holder.pid, birthSignature, createdAt: new Date(Date.now() - 15_000).toISOString() }));
      const started = Date.now();
      const receipt = await env.orchestrator.up({ config: env.config, root: env.root, stateDir: env.stateDir });
      expect(receipt.tasks).toMatchObject([{ name: "migrate", status: "succeeded" }]);
      // The waiter's timeout is 2 s + 60 s; the default 300 s staleness would have made it time out instead.
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(await exists(lock)).toBe(false);
    } finally { await env.cleanup(); }
  }, 120_000);
  it("decides and records a task from the input revision under its scope lock, so a change made while another start held it counts, in either worktree of a shared scope", async () => {
    const config = (rerun: TaskSpec["rerun"]) => validateDevFnConfig({ version: 1, project: { id: "task-lock-revision" },
      processes: { migrate: { adapter: "command", command: [process.execPath, "-e", "0"], resources: ["api"], task: { inputs: ["seed.sql"], rerun } } },
      resources: { api: { kind: "service", defaultTarget: "remote", targets: { remote: { url: "https://api.example.test" } } } }, profiles: { default: { processes: ["migrate"] } } });
    const node = { name: "migrate", kind: "process" } as const;
    for (const rerun of ["on-change", "once"] as const) {
      const base = await mkdtemp(path.join(os.tmpdir(), `devfn-task-lock-revision-${rerun}-`));
      const stateDir = path.join(base, "state");
      const runs: string[] = [];
      const supervisor = { run: async (input: RunProcessInput): Promise<ProcessRunResult> => {
        runs.push(input.root);
        const managed = { name: input.name, pid: 2 ** 22 + 11, command: input.command, cwd: input.root, logPath: path.join(input.root, "stub.log"), startedAt: new Date().toISOString() };
        await input.onStarted?.(managed);
        return { outcome: "succeeded", exitCode: 0, signal: null, process: managed };
      } } as unknown as ProcessSupervisor;
      const plan = createPlan(config(rerun));
      const worktree = async (name: string) => {
        const root = path.join(base, name);
        await mkdir(root, { recursive: true });
        await writeFile(path.join(root, "seed.sql"), "create table one;\n");
        const resources = planResources({ config: config(rerun), plan, ownerId: `owner-${name}`, runtimeId: name.repeat(32), ports: {}, platform: "linux" });
        const context: RunTaskContext = { config: config(rerun), root, stateDir, runtimeDir: path.join(root, "runtime"), instanceId: `instance-${name}`, invocationId: `invocation-${name}`, node,
          profile: "default", environment: { PATH: process.env.PATH ?? "" }, generated: {}, resources, rerunRequested: false, supervisor,
          registry: { recordOwners: async () => undefined } as unknown as FilePortRegistry, record: async () => undefined };
        return { root, resources, context, revision: async () => await taskInputRevision(config(rerun), root, node, "default", resources, undefined, stateDir) };
      };
      try {
        const [a, b] = [await worktree("a"), await worktree("b")];
        const { key, scope } = taskScope(config(rerun), "instance-a", node, a.resources);
        expect(scope).toBe("shared");
        const first = await runTask(a.context);
        expect(first).toMatchObject({ status: "succeeded", inputRevision: await b.revision() });
        // Another start holds the scope lock while worktree b's start waits on it, and b's input changes meanwhile.
        const whileHeld = async <T>(start: () => Promise<T>) => await withFileLock(path.join(stateDir, "tasks", `${key}.lock`), async () => {
          const waiting = start().then((value) => ({ value }), (error: unknown) => ({ error }));
          await new Promise((resolve) => setTimeout(resolve, 500));
          await writeFile(path.join(b.root, "seed.sql"), "create table two;\n");
          return { waiting };
        }, { timeoutMs: 10_000 }).then(async ({ waiting }) => await waiting);
        // The locked preflight pass decides from it before anything is mutated.
        const preflight = await whileHeld(async () => await preflightTasks({ config: config(rerun), plan, root: b.root, stateDir, instanceId: "instance-b", resources: b.resources, locked: {} }));
        const changed = await b.revision();
        expect(changed).not.toBe(first.inputRevision);
        if (rerun === "once") expect(preflight).toMatchObject({ error: { code: "DEVFN_TASK_INPUT_CHANGED", details: { recordedRevision: first.inputRevision, currentRevision: changed } } });
        else expect(preflight).toEqual({ value: undefined });
        await writeFile(path.join(b.root, "seed.sql"), "create table one;\n");
        const outcome = await whileHeld(async () => await runTask(b.context));
        if (rerun === "once") {
          expect(outcome).toMatchObject({ error: { code: "DEVFN_TASK_INPUT_CHANGED", details: { currentRevision: changed } } });
          expect(runs).toHaveLength(1);
        } else {
          expect(outcome).toMatchObject({ value: { status: "succeeded", reason: "input revision changed", inputRevision: changed } });
          expect(runs).toEqual([a.root, b.root]);
          expect((await readTaskJournal(stateDir, key))?.lastSuccess).toMatchObject({ inputRevision: changed, instanceId: "instance-b" });
        }
      } finally { await rm(base, { recursive: true, force: true }); }
    }
  }, 60_000);
});

describe("task attempt boundaries (stub launchers)", () => {
  async function context(name: string, overrides: Partial<RunTaskContext> & Pick<RunTaskContext, "node">) {
    const root = await mkdtemp(path.join(os.tmpdir(), `devfn-task-stub-${name}-`));
    await writeFile(path.join(root, "compose.yaml"), "services:\n  seed: { image: busybox }\n  plain: { image: busybox }\n");
    const config = validateDevFnConfig({ version: 1, project: { id: `stub-${name}` },
      processes: { migrate: { adapter: "command", command: [process.execPath, "-e", "0"], task: { idempotent: true, retries: 2 } } },
      services: {
        seed: { adapter: "compose", service: "seed", envAllowlist: ["SEED_TOKEN"], secretEnv: ["SEED_TOKEN"], task: { idempotent: true, retries: 2 } },
        plain: { adapter: "compose", service: "plain", task: {} },
      },
      profiles: { default: { processes: ["migrate"], services: ["seed", "plain"] } } });
    const registry = { recordOwners: vi.fn(async () => undefined), beginLaunch: vi.fn(async () => undefined) };
    const stateDir = path.join(root, "state");
    const value: RunTaskContext = { config, root, stateDir, runtimeDir: path.join(root, "runtime"), instanceId: "instance", invocationId: "invocation", profile: "default",
      environment: { PATH: process.env.PATH ?? "" }, generated: {}, rerunRequested: false, registry: registry as unknown as FilePortRegistry, record: async () => undefined, ...overrides };
    const journal = async () => await readTaskJournal(stateDir, taskScope(config, "instance", overrides.node).key);
    return { root, value, registry, journal };
  }
  const compose = (command: string[], stopLaunch: () => Promise<void> = async () => undefined) => ({
    prepareTask: async (input: { name: string; instanceId: string }) => ({ command, environment: { PATH: process.env.PATH ?? "" },
      launch: { name: input.name, projectName: `stub-${input.instanceId}`, composeService: input.name, preExisting: false, existingContainerIds: [], runningContainerIds: [] } }),
    stopLaunch: vi.fn(stopLaunch),
  }) as unknown as ComposeController;
  // Fails each attempt after recording its launcher; the first result may report what it could not stop.
  const failing = (result: Partial<ProcessRunResult>) => {
    const runs: RunProcessInput[] = [];
    const supervisor = { run: async (input: RunProcessInput): Promise<ProcessRunResult> => {
      runs.push(input);
      const managed = { name: input.name, pid: 2 ** 22 + 7, command: input.command, cwd: input.root, logPath: path.join(input.root, "stub.log"), startedAt: new Date().toISOString() };
      await input.onStarted?.(managed);
      return { outcome: "failed", exitCode: 1, signal: null, process: managed, ...result };
    } } as unknown as ProcessSupervisor;
    return { runs, supervisor };
  };

  it("never retries a native attempt whose process group could not be verified stopped", async () => {
    const stub = failing({ stopError: "process group 4194311 is still alive" });
    const env = await context("native", { node: { name: "migrate", kind: "process" }, supervisor: stub.supervisor });
    try {
      await expect(runTask(env.value)).rejects.toMatchObject({ code: "DEVFN_TASK_FAILED", message: expect.stringContaining("still alive") });
      expect(stub.runs).toHaveLength(1);
      expect((await env.journal())?.attempts).toMatchObject([{ outcome: "failed", effects: "unknown", error: expect.stringContaining("still alive") }]);
    } finally { await rm(env.root, { recursive: true, force: true }); }
  });

  it("ends a retry backoff at once when cancelled while the failed attempt was being recorded, as when cancelled during the wait", async () => {
    for (const when of ["recording", "waiting"] as const) {
      const stub = failing({});
      const controller = new AbortController();
      let abortedAt = 0;
      const abort = () => { abortedAt = Date.now(); controller.abort(); };
      const env = await context(`backoff-${when}`, { node: { name: "migrate", kind: "process" }, supervisor: stub.supervisor, signal: controller.signal,
        record: async (receipt) => {
          if (receipt.status !== "failed" || abortedAt) return;
          if (when === "recording") abort();
          else setTimeout(abort, 100);
        } });
      try {
        await expect(runTask(env.value)).rejects.toMatchObject({ code: "DEVFN_CANCELLED" });
        // The first backoff is 1000 ms; neither cancellation waits it out or starts another attempt.
        expect(abortedAt).toBeGreaterThan(0);
        expect(Date.now() - abortedAt).toBeLessThan(900);
        expect(stub.runs).toHaveLength(1);
        expect((await env.journal())?.attempts).toMatchObject([{ outcome: "failed", effects: "unknown" }]);
      } finally { await rm(env.root, { recursive: true, force: true }); }
    }
  });

  it("keeps a launcher its closed launch gate could not stop unresolved, so every later start settles it first or blocks", async () => {
    for (const verifiable of [true, false]) {
      // A launcher left running: the gate never opened, but stopping its group failed.
      const leftover = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
      const birthSignature = verifiable ? await processBirthSignature(leftover.pid!) : undefined;
      const supervisor = { run: async (input: RunProcessInput): Promise<ProcessRunResult> => {
        await input.onStarted?.({ name: input.name, pid: leftover.pid!, ...(birthSignature ? { birthSignature } : {}), command: input.command, cwd: input.root, logPath: path.join(input.root, "stub.log"), startedAt: new Date().toISOString() });
        throw new ProcessError("DEVFN_PROCESS_START_FAILED", "identity recording timed out", { stopError: `process group ${leftover.pid} is still alive` });
      } } as unknown as ProcessSupervisor;
      const env = await context(`gate-stop-${verifiable}`, { node: { name: "migrate", kind: "process" }, supervisor });
      try {
        await expect(runTask(env.value)).rejects.toThrow("identity recording timed out");
        expect((await env.journal())?.attempts).toMatchObject([{ outcome: "failed", effects: "none", stopped: false, launcher: { pid: leftover.pid }, error: expect.stringContaining("still alive") }]);
        const next = runTask({ ...env.value, invocationId: "next", supervisor: new ProcessSupervisor(), command: [process.execPath, "-e", "0"], rerunRequested: !verifiable });
        if (verifiable) {
          // The next start stops the journaled launcher before it decides, then runs.
          expect(await next).toMatchObject({ status: "succeeded" });
          expect(processExists(leftover.pid!)).toBe(false);
          expect((await env.journal())?.attempts).toMatchObject([{ invocationId: "invocation", stopped: true }, { invocationId: "next", outcome: "succeeded" }]);
        } else {
          // Without a verifiable identity it is never signalled, and every start blocks, an explicit rerun too.
          await expect(next).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
          expect(processExists(leftover.pid!)).toBe(true);
        }
      } finally { leftover.kill("SIGKILL"); await rm(env.root, { recursive: true, force: true }); }
    }
  }, 60_000);

  it("never retries a Compose attempt whose container could not be removed and keeps its launch journaled", async () => {
    const stub = failing({});
    const controller = compose(["docker", "compose", "run"], async () => { throw new Error("one-off container still running"); });
    const env = await context("compose", { node: { name: "seed", kind: "service" }, supervisor: stub.supervisor, compose: controller });
    try {
      await expect(runTask(env.value)).rejects.toMatchObject({ code: "DEVFN_TASK_FAILED", message: expect.stringContaining("still running") });
      expect(stub.runs).toHaveLength(1);
      expect(env.registry.beginLaunch).toHaveBeenCalledTimes(1);
      // Resolving the launch would let teardown forget the container.
      expect(env.registry.recordOwners).not.toHaveBeenCalled();
    } finally { await rm(env.root, { recursive: true, force: true }); }
  });

  it("records a Compose attempt that exited 0 as succeeded only once its one-off container is verified gone", async () => {
    const succeeding = (): ProcessSupervisor => ({ run: async (input: RunProcessInput): Promise<ProcessRunResult> => {
      const managed = { name: input.name, pid: 2 ** 22 + 9, command: input.command, cwd: input.root, logPath: path.join(input.root, "stub.log"), startedAt: new Date().toISOString() };
      await input.onStarted?.(managed);
      return { outcome: "succeeded", exitCode: 0, signal: null, process: managed };
    } }) as unknown as ProcessSupervisor;
    const verified = compose(["docker", "compose", "run"]);
    const ok = await context("compose-success", { node: { name: "plain", kind: "service" }, supervisor: succeeding(), compose: verified });
    try {
      await expect(runTask(ok.value)).resolves.toMatchObject({ status: "succeeded" });
      expect(verified.stopLaunch).toHaveBeenCalledWith(expect.objectContaining({ name: "plain", launcher: { pid: 2 ** 22 + 9 } }));
      expect((await ok.journal())?.attempts).toMatchObject([{ outcome: "succeeded", effects: "applied", stopped: true }]);
    } finally { await rm(ok.root, { recursive: true, force: true }); }
    const leftover = compose(["docker", "compose", "run"], async () => { throw new Error("one-off container still present"); });
    const env = await context("compose-success-leftover", { node: { name: "plain", kind: "service" }, supervisor: succeeding(), compose: leftover });
    try {
      await expect(runTask(env.value)).rejects.toMatchObject({ code: "DEVFN_TASK_FAILED", message: expect.stringContaining("still present") });
      const journal = await env.journal();
      expect(journal?.lastSuccess).toBeUndefined();
      expect(journal?.attempts).toMatchObject([{ outcome: "failed", effects: "unknown", stopped: false }]);
      expect(env.registry.recordOwners).not.toHaveBeenCalled();
    } finally { await rm(env.root, { recursive: true, force: true }); }
  });

  it("settles another worktree's unverified Compose attempt of a shared scope through its journaled launch before any new attempt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-shared-"));
    await writeFile(path.join(root, "compose.yaml"), "services:\n  seed: { image: busybox }\n  plain: { image: busybox }\n");
    const config = validateDevFnConfig({ version: 1, project: { id: "stub-shared" },
      services: { seed: { adapter: "compose", service: "seed", resources: ["db"], task: { idempotent: true } } },
      resources: { db: { kind: "database", defaultTarget: "remote", namespace: { level: "schema", database: "app", sharing: "shared" }, targets: { remote: { url: "postgres://db.example.test:5432" } } } },
      profiles: { default: { services: ["seed"] } } });
    const node = { name: "seed", kind: "service" as const };
    const stateDir = path.join(root, "state");
    const worktree = (instanceId: string, supervisor: ProcessSupervisor, controller: ComposeController, rerunRequested = false): RunTaskContext => {
      const resources = planResources({ config, plan: createPlan(config), ownerId: instanceId, runtimeId: "a".repeat(32), ports: {}, platform: "linux" });
      // Each worktree's registry is its own; none of them knows another's launch.
      const registry = { recordOwners: vi.fn(async () => undefined), beginLaunch: vi.fn(async () => undefined) } as unknown as FilePortRegistry;
      return { config, root, stateDir, runtimeDir: path.join(root, instanceId), instanceId, invocationId: `${instanceId}-invocation`, node, profile: "default",
        environment: { PATH: process.env.PATH ?? "" }, generated: {}, resources, rerunRequested, registry, supervisor, compose: controller, record: async () => undefined };
    };
    const scope = (instanceId: string) => taskScope(config, instanceId, node, planResources({ config, plan: createPlan(config), ownerId: instanceId, runtimeId: "a".repeat(32), ports: {}, platform: "linux" }));
    const order: string[] = [];
    const succeeding = { run: async (input: RunProcessInput): Promise<ProcessRunResult> => {
      order.push("run");
      const managed = { name: input.name, pid: 2 ** 22 + 9, command: input.command, cwd: input.root, logPath: path.join(input.root, "ok.log"), startedAt: new Date().toISOString() };
      await input.onStarted?.(managed);
      return { outcome: "succeeded", exitCode: 0, signal: null, process: managed };
    } } as unknown as ProcessSupervisor;
    try {
      expect(scope("worktree-a")).toEqual(scope("worktree-b"));
      expect(scope("worktree-a").scope).toBe("shared");
      // Worktree A's attempt ends with a one-off container it could not remove.
      await expect(runTask(worktree("worktree-a", failing({}).supervisor, compose(["docker"], async () => { throw new Error("container still running"); }))))
        .rejects.toMatchObject({ code: "DEVFN_TASK_FAILED" });
      expect((await readTaskJournal(stateDir, scope("worktree-a").key))?.attempts).toMatchObject([{ stopped: false, compose: { projectName: "stub-worktree-a", composeService: "seed" } }]);
      // Worktree B cannot remove it either: nothing runs, also on an explicit rerun.
      const blocked = compose(["docker"], async () => { order.push("stop"); throw new Error("container still running"); });
      await expect(runTask(worktree("worktree-b", succeeding, blocked, true))).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED" });
      expect(order).toEqual(["stop"]);
      // Once it can, it stops A's leftovers through A's journaled launch, then runs, then verifies its own one-off gone.
      const settles = compose(["docker"], async () => { order.push("stop"); });
      expect(await runTask(worktree("worktree-b", succeeding, settles))).toMatchObject({ status: "succeeded" });
      expect(order).toEqual(["stop", "stop", "run", "stop"]);
      expect(settles.stopLaunch).toHaveBeenCalledWith(expect.objectContaining({ name: "seed", projectName: "stub-worktree-a", launcher: { pid: 2 ** 22 + 7 } }));
      expect((await readTaskJournal(stateDir, scope("worktree-a").key))?.attempts.map((attempt) => [attempt.instanceId, attempt.outcome, attempt.stopped]))
        .toEqual([["worktree-a", "failed", true], ["worktree-b", "succeeded", true]]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("never lets attempts that never started evict an unresolved one from the journal", async () => {
    for (const node of [{ name: "migrate", kind: "process" as const }, { name: "plain", kind: "service" as const }]) {
      const gateClosed = { recordOwners: vi.fn(async () => { throw new Error("registry unavailable"); }), beginLaunch: vi.fn(async () => { throw new Error("registry unavailable"); }) };
      const env = await context(`evict-${node.name}`, { node, supervisor: failing({}).supervisor, compose: compose(["docker"]), registry: gateClosed as unknown as FilePortRegistry, rerunRequested: true });
      try {
        // A success at this revision, then an attempt of unknown effect.
        const revision = await taskInputRevision(env.value.config, env.root, node, "default");
        const attempt = { instanceId: "instance", attempt: 1, inputRevision: revision, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), launcher: { pid: 2 ** 22 + 7 }, stopped: true };
        await mkdir(path.join(env.value.stateDir, "tasks"), { recursive: true });
        await writeFile(path.join(env.value.stateDir, "tasks", `${taskScope(env.value.config, "instance", node).key}.json`), JSON.stringify({ version: 1, task: node.name, scope: "instance",
          lastSuccess: { inputRevision: revision, invocationId: "ok", instanceId: "instance", completedAt: attempt.endedAt },
          attempts: [{ ...attempt, invocationId: "ok", outcome: "succeeded", effects: "applied" }, { ...attempt, invocationId: "partial", outcome: "failed", exitCode: 1, effects: "unknown" }] }));
        // More explicit reruns than the journal keeps fail before their launch gate opens.
        for (let index = 0; index < 21; index += 1) await expect(runTask({ ...env.value, invocationId: `closed-${index}` })).rejects.toThrow("registry unavailable");
        const kept = (await env.journal())!.attempts;
        expect(kept.filter((item) => item.effects === "none")).toHaveLength(20);
        expect(kept.map((item) => item.invocationId).slice(0, 2)).toEqual(["ok", "partial"]);
        // The unresolved attempt still decides the next start.
        const next = runTask({ ...env.value, command: [process.execPath, "-e", "0"], rerunRequested: false, registry: env.registry as unknown as FilePortRegistry, supervisor: new ProcessSupervisor(), compose: compose([process.execPath, "-e", "0"]) });
        if (node.name === "plain") await expect(next).rejects.toMatchObject({ code: "DEVFN_TASK_RERUN_REQUIRED", details: { attempt: { invocationId: "partial" } } });
        else expect(await next).toMatchObject({ status: "succeeded", reason: "an attempt since the last success ended failed with unknown effects" });
      } finally { await rm(env.root, { recursive: true, force: true }); }
    }
  }, 60_000);

  it("keeps no output of a Compose task with secret channels, whose values Compose may load where redaction cannot see them", async () => {
    // The value is not in the environment DevFn passes, as with one Compose read from an env file.
    const print = (text: string) => [process.execPath, "-e", `console.log(${JSON.stringify(text)})`];
    const secret = await context("secret", { node: { name: "seed", kind: "service" }, compose: compose(print("seeded with compose-only-secret-987")) });
    const plain = await context("plain", { node: { name: "plain", kind: "service" }, compose: compose(print("seeded plainly")) });
    try {
      const receipt = await runTask(secret.value);
      expect(receipt).toMatchObject({ status: "succeeded" });
      const log = await readFile(receipt.logPath!, "utf8");
      expect(log).not.toContain("compose-only-secret-987");
      expect(log).toContain("not kept");
      expect(await readFile((await runTask(plain.value)).logPath!, "utf8")).toContain("seeded plainly");
    } finally {
      await rm(secret.root, { recursive: true, force: true });
      await rm(plain.root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("finite setup tasks (real Compose)", () => {
  it.skipIf(process.env.DEVFN_REAL_COMPOSE !== "1")("starts a Compose task whose source the profile environment selects, and reruns it when the selected file changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-compose-selected-"));
    const stateDir = path.join(root, "state");
    const orchestrator = new DevFnOrchestrator();
    const config = validateDevFnConfig({ version: 1, project: { id: "task-compose-selected" },
      services: { seed: { adapter: "compose", service: "seed", task: { idempotent: true } } },
      profiles: { default: { services: ["seed"], environment: { SETUP_SOURCE: "setup/compose.yaml" } } } });
    const seed = (message: string) => ["services:", "  seed:", "    image: busybox", `    command: [sh, -c, 'echo ${message}']`, ""].join("\n");
    try {
      await mkdir(path.join(root, "setup"));
      await writeFile(path.join(root, "compose.yaml"), "include: [\"${SETUP_SOURCE}\"]\nservices: {}\n");
      await writeFile(path.join(root, "setup", "compose.yaml"), seed("seeded-one"));
      const first = await orchestrator.up({ config, root, stateDir });
      expect(first.tasks).toMatchObject([{ name: "seed", status: "succeeded" }]);
      expect(await readFile(first.tasks![0].logPath!, "utf8")).toContain("seeded-one");
      await writeFile(path.join(root, "setup", "compose.yaml"), seed("seeded-two"));
      const second = await orchestrator.up({ config, root, stateDir, replace: true });
      expect(second.tasks).toMatchObject([{ name: "seed", status: "succeeded" }]);
      expect(second.tasks![0].inputRevision).not.toBe(first.tasks![0].inputRevision);
      expect(await readFile(second.tasks![0].logPath!, "utf8")).toContain("seeded-two");
      await orchestrator.down({ config, root, stateDir });
    } finally {
      await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it.skipIf(process.env.DEVFN_REAL_COMPOSE !== "1")("reruns an on-change Compose task and blocks a run-once one when the volume its interpolated reference selects changes", async () => {
    const volumes = [`devfn-task-volume-one-${process.pid}`, `devfn-task-volume-two-${process.pid}`];
    for (const rerun of ["on-change", "once"] as const) {
      const root = await mkdtemp(path.join(os.tmpdir(), `devfn-task-compose-volume-${rerun}-`));
      const stateDir = path.join(root, "state");
      const orchestrator = new DevFnOrchestrator();
      const config = validateDevFnConfig({ version: 1, project: { id: `task-compose-volume-${rerun}` },
        services: { seed: { adapter: "compose", service: "seed", task: { rerun } } },
        profiles: { default: { services: ["seed"], environment: { SETUP_VOLUME: "data" } } } });
      const source = (volume: string) => ["services:", "  seed:", "    image: busybox", "    volumes: [\"${SETUP_VOLUME}:/data\"]",
        "    command: [sh, -c, 'touch /data/seeded && echo seeded']", "volumes:", `  data: { name: ${volume} }`, ""].join("\n");
      try {
        await writeFile(path.join(root, "compose.yaml"), source(volumes[0]));
        const first = await orchestrator.up({ config, root, stateDir });
        expect(first.tasks).toMatchObject([{ name: "seed", status: "succeeded" }]);
        await writeFile(path.join(root, "compose.yaml"), source(volumes[1]));
        if (rerun === "once") {
          await expect(orchestrator.up({ config, root, stateDir, replace: true })).rejects.toMatchObject({ code: "DEVFN_TASK_INPUT_CHANGED" });
        } else {
          const second = await orchestrator.up({ config, root, stateDir, replace: true });
          expect(second.tasks).toMatchObject([{ name: "seed", status: "succeeded", reason: "input revision changed" }]);
          // The rerun seeded the newly selected volume.
          const { stdout } = await execFileAsync("docker", ["run", "--rm", "-v", `${volumes[1]}:/data`, "busybox", "ls", "/data"]);
          expect(stdout).toContain("seeded");
        }
      } finally {
        await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
        // DevFn leaves Compose networks in place on down, as for services; this fixture removes its own.
        const project = composeProjectName("devfn", (await resolveInstanceIdentity(config.project.id, root)).instanceId);
        await execFileAsync("docker", ["network", "rm", `${project}_default`]).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
        await execFileAsync("docker", ["volume", "rm", "-f", ...volumes]).catch(() => undefined);
      }
    }
  }, 180_000);

  it.skipIf(process.env.DEVFN_REAL_COMPOSE !== "1")("gates a dependent on a one-off Compose task and blocks it on failure, timeout and cancellation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "devfn-task-compose-"));
    const stateDir = path.join(root, "state");
    const orchestrator = new DevFnOrchestrator();
    const config = (seed: { exit?: number; sleep?: number; timeoutMs?: number } = {}) => validateDevFnConfig({ version: 1, project: { id: "task-compose" },
      services: {
        seed: { adapter: "compose", service: "seed", env: { SEED_EXIT: String(seed.exit ?? 0), SEED_SLEEP: String(seed.sleep ?? 0) },
          task: { idempotent: true, ...(seed.timeoutMs ? { timeoutMs: seed.timeoutMs } : {}) } },
        "vault-seed": { adapter: "compose", service: "vault-seed", envAllowlist: ["SEED_TOKEN"], secretEnv: ["SEED_TOKEN"], task: {} },
        api: { adapter: "compose", service: "api", dependsOn: ["seed"], health: { type: "command", command: ["sh", "-c", "exit 0"], timeoutMs: 5_000 } },
        "vault-api": { adapter: "compose", service: "api", dependsOn: ["vault-seed"], health: { type: "command", command: ["sh", "-c", "exit 0"], timeoutMs: 5_000 } },
      },
      profiles: { default: { services: ["api"] }, vault: { services: ["vault-api"] }, setup: { services: ["seed"] } } });
    let project: string | undefined;
    const oneOffs = async () => project ? (await execFileAsync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.oneoff=True"])).stdout.trim() : "";
    const services = async () => (await readReceipt(config(), root, (await resolveInstanceIdentity("task-compose", root)).instanceId))?.services ?? [];
    try {
      await writeFile(path.join(root, "compose.yaml"), [
        "services:",
        "  seed:",
        "    image: busybox",
        // The seed's marker exists only after a successful run; the dependent records whether it saw one when it started.
        "    volumes: [data:/data]",
        "    command: [sh, -c, 'rm -f /data/seeded; echo seeded; sleep ${SEED_SLEEP:-0}; test ${SEED_EXIT:-0} = 0 && touch /data/seeded; exit ${SEED_EXIT:-0}']",
        "  vault-seed:",
        "    image: busybox",
        "    environment: [SEED_TOKEN]",
        "    command: [sh, -c, 'echo token=$$SEED_TOKEN']",
        "  api:",
        "    image: busybox",
        "    volumes: [data:/data]",
        "    command: [sh, -c, 'test -f /data/seeded && touch /data/api-saw-seed; exec sleep 3600']",
        "volumes:",
        "  data: {}",
        "",
      ].join("\n"));
      // Compose reads this value itself; DevFn's environment never holds it.
      await writeFile(path.join(root, ".env"), "SEED_TOKEN=compose-dotenv-secret-555\n");
      const createdApi = async (since: string) => (await execFileAsync("docker", ["events", "--since", since, "--until", String(Math.ceil(Date.now() / 1000) + 1), "--filter", "type=container", "--filter", "event=create",
        "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=api", "--format", "{{.Actor.ID}}"])).stdout.trim();
      const readySince = String(Math.floor(Date.now() / 1000) - 1);
      const ready = await orchestrator.up({ config: config(), root, stateDir });
      project = ready.services[0].projectName;
      // The event query sees the dependent's creation when there is one.
      expect(await createdApi(readySince)).toContain(ready.services[0].containerIds[0]);
      expect(ready.tasks).toMatchObject([{ name: "seed", kind: "service", status: "succeeded", attempts: [{ exitCode: 0, effects: "applied" }] }]);
      expect(ready.services.map((item) => item.name)).toEqual(["api"]);
      expect(await readFile(ready.tasks![0].logPath!, "utf8")).toContain("seeded");
      // The dependent started only after the seed's successful run left its marker.
      await execFileAsync("docker", ["exec", ready.services[0].containerIds[0], "test", "-f", "/data/api-saw-seed"]);
      // No one-off container is left behind.
      expect(await oneOffs()).toBe("");
      await orchestrator.down({ config: config(), root, stateDir });

      // A ready lifecycle of only a completed task stays ready: a duplicate start runs nothing.
      expect(await orchestrator.up({ config: config(), root, stateDir, profile: "setup" })).toMatchObject({ state: "ready", services: [], tasks: [{ name: "seed", status: "skipped" }] });
      await expect(orchestrator.up({ config: config(), root, stateDir, profile: "setup" })).resolves.toMatchObject({ alreadyRunning: true });
      await orchestrator.down({ config: config(), root, stateDir });

      // From here on, a failed, timed-out or cancelled seed never lets the dependent's container be created, not even briefly before a rollback.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const failuresSince = String(Math.floor(Date.now() / 1000));
      await expect(orchestrator.up({ config: config({ exit: 5 }), root, stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_FAILED" } });
      expect(await readReceipt(config(), root, ready.instanceId)).toMatchObject({ state: "failed", services: [], tasks: [{ status: "failed", attempts: [{ exitCode: 5 }] }] });

      // A timeout stops the run and removes the one-off container it left.
      await expect(orchestrator.up({ config: config({ sleep: 60, timeoutMs: 4_000 }), root, stateDir })).rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_TASK_TIMEOUT" } });
      expect(await services()).toEqual([]);
      expect(await oneOffs()).toBe("");

      // So does a cancellation while the container runs.
      const controller = new AbortController();
      const cancelled = orchestrator.up({ config: config({ sleep: 60 }), root, stateDir, signal: controller.signal }).catch((error: unknown) => error);
      while (!await oneOffs()) await new Promise((resolve) => setTimeout(resolve, 200));
      controller.abort();
      expect(await cancelled).toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_CANCELLED" } });
      expect(await services()).toEqual([]);
      expect(await oneOffs()).toBe("");
      expect(await createdApi(failuresSince)).toBe("");

      // A killed `docker compose run` leaves its one-off container to dockerd. Only the task journal knows it, as
      // for another worktree sharing the scope: the next start removes it before the task runs again.
      const { instanceId } = await resolveInstanceIdentity("task-compose", root);
      const prepare = async (attempt: string) => await new ComposeController().prepareTask({ name: "seed", spec: config({ sleep: 60 }).services!.seed, root, runtimeDir: path.join(root, `${attempt}-runtime`), instanceId, environment: {}, attempt });
      const orphanRun = async (attempt: string) => {
        const prepared = await prepare(attempt);
        const child = spawn(prepared.command[0], prepared.command.slice(1), { cwd: root, env: prepared.environment, detached: true, stdio: "ignore" });
        const launcher = { pid: child.pid!, birthSignature: (await processBirthSignature(child.pid!))! };
        const labeled = async () => (await execFileAsync("docker", ["ps", "-aq", "--filter", `label=devfn.task-attempt=${attempt}`])).stdout.trim();
        while (!await labeled()) await new Promise((resolve) => setTimeout(resolve, 200));
        return { prepared, launcher, labeled };
      };
      const { prepared, launcher } = await orphanRun("killed.1");
      process.kill(-launcher.pid, "SIGKILL");
      while (alive(launcher.pid)) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await oneOffs()).not.toBe("");
      // Another attempt's one-off container of the same project and service (as from another scope) is not this attempt's.
      const other = await orphanRun("other.1");
      const { key } = taskScope(config(), instanceId, { name: "seed", kind: "service" });
      const { name: _name, ...launch } = prepared.launch;
      await writeFile(path.join(stateDir, "tasks", `${key}.json`), JSON.stringify({ version: 1, task: "seed", scope: "instance", attempts: [
        { invocationId: "killed", instanceId, attempt: 1, inputRevision: "x", startedAt: new Date().toISOString(), outcome: "running", effects: "unknown", launcher, compose: launch }] }));
      const recovered = await orchestrator.up({ config: config(), root, stateDir });
      expect(recovered.tasks).toMatchObject([{ status: "succeeded", reason: "an attempt since the last success ended interrupted with unknown effects" }]);
      expect(await other.labeled()).not.toBe("");
      process.kill(-other.launcher.pid, "SIGKILL");
      await new ComposeController().stopLaunch({ ...other.prepared.launch, launcher: other.launcher });
      expect(await oneOffs()).toBe("");
      expect((await readTaskJournal(stateDir, key))?.attempts[0]).toMatchObject({ invocationId: "killed", outcome: "interrupted", stopped: true });
      await orchestrator.down({ config: config(), root, stateDir });

      // A task with secret channels keeps none of its output, so a value Compose loaded never reaches its log.
      const vault = await orchestrator.up({ config: config(), root, stateDir, profile: "vault" });
      expect(vault.tasks).toMatchObject([{ name: "vault-seed", status: "succeeded" }]);
      const log = await readFile(vault.tasks![0].logPath!, "utf8");
      expect(log).not.toContain("compose-dotenv-secret-555");
      expect(log).toContain("not kept");
      expect(JSON.stringify(await orchestrator.logs({ config: config(), root, name: "vault-seed" }))).not.toContain("compose-dotenv-secret-555");
    } finally {
      await orchestrator.down({ config: config(), root, stateDir }).catch(() => undefined);
      if (project) await execFileAsync("docker", ["network", "rm", `${project}_default`]).catch(() => undefined);
      if (project) await execFileAsync("docker", ["volume", "rm", `${project}_data`]).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 600_000);
});
