import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { trustProject, type DevFnConfig } from "@devfn/config";
import { resolveInstanceIdentity, writeReceipt, type LifecycleReceipt } from "@devfn/core";
import { FilePortRegistry } from "@devfn/ports";
import { processExists, ProcessSupervisor } from "@devfn/processes";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { fixtureConfig, writeFixtureProject } from "../../testing/src/index.js";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);

const baseConfig = (id: string) => {
  const config = fixtureConfig({ project: { id }, ports: { app: { ephemeral: true, env: "PORT" } } });
  return { ...config, processes: { app: config.processes!.app } };
};

async function fixture(config: DevFnConfig, runtime?: string) {
  const cwd = tempDir("devfn-repeat-lifecycle-");
  const stateDir = path.join(cwd, "state");
  const manifest = path.join(cwd, "devfn.config.json");
  await writeFixtureProject(cwd, config);
  await trustProject(cwd, manifest, stateDir);

  const run = async (args: string[], json = true, selectedStateDir = stateDir) => {
    let output = "";
    const flags = ["--state-dir", selectedStateDir, ...(runtime ? ["--runtime", runtime] : []), ...(json ? ["--json"] : [])];
    const code = await runCli([...args, ...flags], { cwd, stdout: (chunk) => { output += chunk; }, stderr: (chunk) => { output += chunk; } });
    return { code, result: json ? JSON.parse(output) : undefined };
  };
  return { cwd, stateDir, manifest, run };
}

it.each([undefined, "review"])("keeps one verified invocation and reports lifecycle exit codes for runtime %s", async (runtime) => {
  const base = baseConfig("repeat-lifecycle");
  const config: DevFnConfig = { ...base,
    processes: {
      app: { ...base.processes.app, dependsOn: ["setup"] },
      setup: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').appendFileSync('setup-count', 'setup\\n')"],
        task: { rerun: "always", idempotent: true } },
    },
    prerequisites: [{ command: "./helper" }],
  };
  const { cwd, stateDir, manifest, run } = await fixture(config, runtime);
  const registryPath = path.join(stateDir, "registry.json");
  const setup = path.join(cwd, "setup-count");
  const prerequisite = path.join(cwd, "helper");
  await writeFile(prerequisite, "test executable identity\n", { mode: 0o700 });
  const expectExit = async (args: string[], code: number) => {
    const json = await run(args);
    expect(json.code, JSON.stringify(json.result)).toBe(code);
    expect((await run(args, false)).code).toBe(code);
    return json.result;
  };

  const registry = new FilePortRegistry(registryPath);
  try {
    expect(await expectExit(["status"], 0)).toMatchObject({ ok: true, state: "stopped" });
    expect(await expectExit(["down"], 0)).toEqual({ ok: true, state: "stopped", alreadyStopped: true, runtime: runtime ?? "default" });
    await expect(access(registryPath)).rejects.toMatchObject({ code: "ENOENT" });

    const { instanceId } = await resolveInstanceIdentity(config.project.id, cwd, runtime);
    const pending = "test-unfinished-invocation";
    await registry.reserve({ instanceId, projectId: config.project.id, invocationId: pending, profile: "default", requests: [] });
    expect(await expectExit(["status"], 3)).toMatchObject({ ok: false, state: "planning" });
    await registry.updateInvocation(pending, { state: "starting" });
    expect(await expectExit(["status"], 3)).toMatchObject({ ok: false, state: "starting" });
    await registry.release({ invocationId: pending });

    const starts = await Promise.all([run(["up"]), run(["up"])]);
    expect(starts.map((result) => result.code)).toEqual([0, 0]);
    const first = starts.find(({ result }) => !result.alreadyRunning)?.result;
    const repeated = starts.find(({ result }) => result.alreadyRunning)?.result;
    expect(repeated).toEqual({ ...first, alreadyRunning: true });
    expect((await registry.read()).invocations.filter(({ state }) => state === "ready")).toMatchObject([{ id: first.invocationId }]);
    const registryBefore = await readFile(registryPath, "utf8");
    await expectExit(["up"], 0);
    expect(await readFile(registryPath, "utf8")).toBe(registryBefore);
    expect(await readFile(setup, "utf8")).toBe("setup\n");
    expect(await expectExit(["status"], 0)).toMatchObject({ ok: true, state: "ready" });
    expect(await expectExit(["logs", "app", "--tail", "0"], 0)).toMatchObject({ ok: true, logs: { app: "" } });
    expect(await expectExit(["logs", "unknown"], 1)).toMatchObject({ ok: false, error: { code: "DEVFN_LOG_SOURCE_NOT_FOUND", details: { availableNames: ["app", "setup"] } } });

    await writeFile(manifest, JSON.stringify({ ...config, environmentOutputs: [{ path: ".env.{runtime}" }] }));
    expect(await expectExit(["up"], 1)).toMatchObject({ ok: false, error: { code: "DEVFN_MANIFEST_UNTRUSTED" } });
    await trustProject(cwd, manifest, stateDir);
    expect(await expectExit(["up"], 1)).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
    expect(await expectExit(["status"], 2)).toMatchObject({ ok: false, state: "degraded" });
    expect(await readFile(registryPath, "utf8")).toBe(registryBefore);

    // A changed readiness check is a changed input, whatever the earlier check proved.
    await writeFile(manifest, JSON.stringify({ ...config, processes: { ...config.processes, app: { ...config.processes!.app, health: { ...base.processes.app.health!, timeoutMs: 6000 } } } }));
    await trustProject(cwd, manifest, stateDir);
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
    // So is a changed rerun policy, although the task's input revision is the same.
    await writeFile(manifest, JSON.stringify({ ...config, processes: { ...config.processes, setup: { ...config.processes!.setup, task: { idempotent: true } } } }));
    await trustProject(cwd, manifest, stateDir);
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });

    await writeFile(manifest, JSON.stringify(config));
    await trustProject(cwd, manifest, stateDir);
    expect((await run(["up"])).result).toMatchObject({ alreadyRunning: true });
    await writeFile(prerequisite, "changed test executable identity\n");
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
    // The running lifecycle is unaffected, and status may run in a shell that finds other executables.
    expect(await expectExit(["status"], 0)).toMatchObject({ ok: true, state: "ready" });

    // A replacement leaves the ready lifecycle in place while it is planned, and is stopping it once it starts.
    const replacement = "test-replacement-invocation";
    await registry.reserve({ instanceId, projectId: config.project.id, invocationId: replacement, profile: "default", requests: [], replacingInvocationId: first.invocationId });
    expect(await expectExit(["status"], 0)).toMatchObject({ ok: true, state: "ready" });
    await registry.updateInvocation(replacement, { state: "starting" });
    expect(await expectExit(["status"], 3)).toMatchObject({ ok: false, state: "starting" });
    await registry.release({ invocationId: replacement });

    await registry.updateInvocation(first.invocationId, { state: "stopping" });
    expect(await expectExit(["status"], 3)).toMatchObject({ ok: false, state: "stopping" });
    expect(await expectExit(["up"], 1)).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_NOT_READY" } });
    const stop = vi.spyOn(ProcessSupervisor.prototype, "stop").mockRejectedValue(new Error("test stop was refused"));
    try {
      expect(await expectExit(["down"], 2)).toMatchObject({ ok: false, state: "degraded", cleanup: { releasedPorts: false } });
      expect((await registry.read()).allocations).toMatchObject([{ invocationId: first.invocationId, state: "active" }]);
      // The stop ended, so nothing is in progress although its claim is recent.
      expect(await expectExit(["status"], 2)).toMatchObject({ ok: false, state: "degraded" });
    } finally {
      stop.mockRestore();
    }
    const down = await run(["down"]);
    expect(down).toMatchObject({ code: 0, result: { ok: true, state: "stopped", invocationId: first.invocationId } });
    expect(await expectExit(["down"], 0)).toMatchObject({ ok: true, alreadyStopped: true });
  } finally {
    await run(["down"]);
  }
}, 30_000);

it("reuses a legacy ready receipt that still records its planned allocation", async () => {
  const { run } = await fixture(baseConfig("repeat-legacy"));
  try {
    const first = await run(["up"]);
    expect(first.code).toBe(0);
    const file = path.join(first.result.runtimeDir, "receipt.json");
    const legacy = JSON.parse(await readFile(file, "utf8")) as LifecycleReceipt;
    delete legacy.lifecycleFingerprint;
    delete legacy.startupFingerprints;
    delete legacy.portSpecFingerprints;
    legacy.allocations = legacy.allocations.map(({ process: _owner, ...allocation }) => ({ ...allocation, state: "planned" }));
    await writeReceipt(legacy);
    const repeated = await run(["up"]);
    expect(repeated).toMatchObject({ code: 0, result: { alreadyRunning: true, invocationId: legacy.invocationId, allocations: [{ state: "active" }] } });
    expect(JSON.parse(await readFile(file, "utf8")).allocations[0].state).toBe("planned");
  } finally {
    await run(["down"]);
  }
}, 20_000);

it("ends a claim whose receipt is gone only once what it started is verified dead", async () => {
  const { cwd, stateDir, run } = await fixture(baseConfig("repeat-abandoned"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const states = async () => (await registry.read()).invocations.map(({ id, state }) => [id, state]);
  let managed: LifecycleReceipt["processes"][number] | undefined;
  try {
    const lost = (await run(["up"])).result as LifecycleReceipt;
    [managed] = lost.processes;
    await rm(path.join(cwd, ".devfn"), { recursive: true });

    // Its process still runs: nothing duplicates it, and nothing reports it stopped.
    expect(await run(["status"])).toMatchObject({ code: 2, result: { ok: false, state: "degraded" } });
    for (const command of ["up", "restart", "down"]) {
      expect(await run([command]), command).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_NOT_READY", details: { invocationId: lost.invocationId, pids: [managed.pid] } } } });
    }
    expect(processExists(managed.pid)).toBe(true);
    expect(await states()).toEqual([[lost.invocationId, "ready"]]);

    await new ProcessSupervisor().stop(managed);
    const next = await run(["up"]);
    expect(next, JSON.stringify(next.result)).toMatchObject({ code: 0, result: { state: "ready" } });
    expect(await states()).toEqual([[lost.invocationId, "stopped"], [next.result.invocationId, "ready"]]);
    expect(await run(["status"])).toMatchObject({ code: 0, result: { state: "ready" } });
  } finally {
    if (managed) await new ProcessSupervisor().stop(managed).catch(() => undefined);
    await run(["down"]);
  }
}, 30_000);

it("refuses another state directory while the one that started the runtime still records it", async () => {
  const { cwd, stateDir, manifest, run } = await fixture(baseConfig("repeat-state-directory"));
  const other = path.join(cwd, "other-state");
  await trustProject(cwd, manifest, other);
  let managed: LifecycleReceipt["processes"][number] | undefined;
  try {
    const lost = (await run(["up"])).result as LifecycleReceipt;
    [managed] = lost.processes;
    // Both receipt copies are gone; the checkout's output claim is not.
    await rm(path.join(lost.runtimeDir, "receipt.json"));
    await rm(path.join(cwd, ".devfn", "receipts", `${lost.instanceId}.json`));
    for (const command of ["up", "down"]) {
      expect(await run([command], true, other), command).toMatchObject({ code: 1, result: { error: { code: "DEVFN_RUNTIME_INVALID", message: expect.stringContaining(stateDir) } } });
    }
    expect(await run(["status"], true, other)).toMatchObject({ code: 2, result: { state: "degraded" } });
    await new ProcessSupervisor().stop(managed);
    expect(await run(["down"])).toMatchObject({ code: 0, result: { alreadyStopped: true } });
    expect(await run(["down"], true, other)).toMatchObject({ code: 0, result: { alreadyStopped: true } });
  } finally {
    if (managed) await new ProcessSupervisor().stop(managed).catch(() => undefined);
    await run(["down"]);
  }
}, 30_000);

it.skipIf(process.platform === "win32")("compares the tool an adapter runs although the manifest lists no prerequisite", async () => {
  const base = baseConfig("repeat-adapter-tool");
  const { cwd, run } = await fixture({ ...base, processes: { app: { adapter: "npm", script: "dev", ports: ["app"], health: base.processes.app.health } } });
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ private: true, scripts: { dev: "node server.mjs" } }));
  const originalPath = process.env.PATH ?? "";
  const tools = path.join(cwd, "tools");
  await mkdir(tools);
  await writeFile(path.join(tools, "npm"), `#!/bin/sh\nPATH='${originalPath}' exec npm "$@"\n`, { mode: 0o700 });
  try {
    expect((await run(["up"])).code).toBe(0);
    expect((await run(["up"])).result).toMatchObject({ alreadyRunning: true });
    process.env.PATH = `${tools}${path.delimiter}${originalPath}`;
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
  } finally {
    process.env.PATH = originalPath;
    await run(["down"]);
  }
}, 30_000);

it.each(["no receipt", "a stopped receipt"])("reports an interrupted start with %s as transitional only while its claim is refreshed, and down ends it", async (prior) => {
  const { cwd, stateDir, run } = await fixture(baseConfig("repeat-interrupted"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const { instanceId } = await resolveInstanceIdentity("repeat-interrupted", cwd);
  if (prior === "a stopped receipt") {
    expect((await run(["up"])).code).toBe(0);
    expect((await run(["down"])).code).toBe(0);
  }
  await registry.reserve({ instanceId, projectId: "repeat-interrupted", invocationId: "test-interrupted", profile: "default", requests: [{ name: "app", spec: { ephemeral: true } }] });
  expect(await run(["status"])).toMatchObject({ code: 3, result: { state: "planning" } });
  await registry.transaction((state) => { state.invocations.find((item) => item.id === "test-interrupted")!.updatedAt = "2020-01-01T00:00:00.000Z"; });
  expect(await run(["status"])).toMatchObject({ code: 2, result: { ok: false, state: "degraded" } });
  expect(await run(["down"])).toMatchObject({ code: 0, result: { alreadyStopped: true } });
  expect(await run(["status"])).toMatchObject({ code: 0, result: { state: "stopped" } });
  expect((await registry.read()).allocations.filter((item) => item.state !== "released")).toEqual([]);
}, 20_000);

it.skipIf(process.platform === "win32")("reuses a runtime whose setup task installed a prerequisite, and finds an adapter tool as its process does", async () => {
  const base = baseConfig("repeat-setup-tool");
  const config: DevFnConfig = { ...base,
    prerequisites: [{ command: "./installed", optional: true }],
    processes: {
      setup: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').writeFileSync('installed', 'test tool', { mode: 0o700 })"], task: { rerun: "always", idempotent: true } },
      app: { adapter: "npm", script: "dev", ports: ["app"], health: base.processes.app.health, dependsOn: ["setup"], env: { PATH: process.env.PATH ?? "" } },
    },
  };
  const { cwd, run } = await fixture(config);
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ private: true, scripts: { dev: "node server.mjs" } }));
  const originalPath = process.env.PATH;
  const tools = path.join(cwd, "tools");
  await mkdir(tools);
  await writeFile(path.join(tools, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  try {
    const first = await run(["up"]);
    expect(first.code, JSON.stringify(first.result)).toBe(0);
    expect((await run(["up"])).result).toMatchObject({ alreadyRunning: true, invocationId: first.result.invocationId });
    // The process has its own PATH, so another npm in this shell is not the one it runs.
    process.env.PATH = `${tools}${path.delimiter}${originalPath}`;
    expect((await run(["up"])).result).toMatchObject({ alreadyRunning: true, invocationId: first.result.invocationId });
  } finally {
    process.env.PATH = originalPath;
    await run(["down"]);
  }
}, 30_000);

it.skipIf(process.platform === "win32")("reports drift when a setup task replaced the tool a process already runs", async () => {
  const base = baseConfig("repeat-replaced-tool");
  const originalPath = process.env.PATH ?? "";
  const { cwd, run } = await fixture({ ...base, processes: {
    app: { adapter: "npm", script: "dev", ports: ["app"], health: base.processes.app.health, env: { PATH: `./tools${path.delimiter}${originalPath}` } },
    setup: { adapter: "command", command: [process.execPath, "-e", "require('node:fs').appendFileSync('tools/npm', '# replaced')"], task: { rerun: "always", idempotent: true }, dependsOn: ["app"] },
  }, profiles: { default: { processes: ["app", "setup"] } } });
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ private: true, scripts: { dev: "node server.mjs" } }));
  await mkdir(path.join(cwd, "tools"));
  await writeFile(path.join(cwd, "tools", "npm"), `#!/bin/sh\nPATH='${originalPath}' exec npm "$@"\n`, { mode: 0o700 });
  try {
    const first = await run(["up"]);
    expect(first.code, JSON.stringify(first.result)).toBe(0);
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
  } finally {
    await run(["down"]);
  }
}, 30_000);

it("reports a start or stop that has yet to write its receipt as transitional", async () => {
  const { stateDir, run } = await fixture(baseConfig("repeat-receipt-gap"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  try {
    const receipt = (await run(["up"])).result as LifecycleReceipt;
    const setInvocation = async (state: "ready" | "stopped", updatedAt = new Date().toISOString()) => await registry.transaction((current) => {
      Object.assign(current.invocations.find((item) => item.id === receipt.invocationId)!, { state, updatedAt });
    });
    await setInvocation("stopped");
    expect(await run(["status"])).toMatchObject({ code: 3, result: { state: "stopping" } });
    await setInvocation("ready");
    await writeReceipt({ ...receipt, state: "starting" });
    expect(await run(["status"])).toMatchObject({ code: 3, result: { state: "starting" } });
    // A command that died there leaves a degraded runtime.
    await setInvocation("ready", "2020-01-01T00:00:00.000Z");
    expect(await run(["status"])).toMatchObject({ code: 2, result: { state: "degraded" } });
    await writeReceipt(receipt);
  } finally {
    await run(["down"]);
  }
}, 30_000);

it("ends a start an earlier release recorded without owners only on an explicit down once its ports are free", async () => {
  const { cwd, stateDir, run } = await fixture(baseConfig("repeat-ownerless"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const { instanceId } = await resolveInstanceIdentity("repeat-ownerless", cwd);
  const [lease] = await registry.reserve({ instanceId, projectId: "repeat-ownerless", invocationId: "test-ownerless", profile: "default", requests: [{ name: "app", spec: { ephemeral: true } }] });
  await registry.transaction((state) => { delete state.invocations[0].ownerJournal; });
  const refused = { code: 1, result: { error: { code: "DEVFN_RUNTIME_NOT_READY", message: expect.stringContaining("run devfn down"), details: { ports: [lease.port] } } } };
  expect(await run(["down"])).toMatchObject(refused); // Still refreshed.
  await registry.transaction((state) => { state.invocations[0].updatedAt = "2020-01-01T00:00:00.000Z"; });
  expect(await run(["up"])).toMatchObject(refused);
  const occupant = createServer().listen(lease.port, "127.0.0.1");
  await once(occupant, "listening");
  try { expect(await run(["down"])).toMatchObject(refused); }
  finally { occupant.close(); await once(occupant, "close"); }
  expect(await run(["down"])).toMatchObject({ code: 0, result: { alreadyStopped: true } });
  expect((await registry.read()).invocations.map(({ state }) => state)).toEqual(["stopped"]);
}, 20_000);
