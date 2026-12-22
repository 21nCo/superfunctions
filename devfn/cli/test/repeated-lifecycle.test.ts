import { access, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { trustProject } from "@devfn/config";
import { resolveInstanceIdentity, writeReceipt, type LifecycleReceipt } from "@devfn/core";
import { FilePortRegistry } from "@devfn/ports";
import { processExists, ProcessSupervisor } from "@devfn/processes";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);

const baseConfig = (id: string) => ({
  version: 1, project: { id }, ports: { app: { ephemeral: true } },
  processes: { app: { adapter: "command", command: [process.execPath, "app.mjs"], ports: ["app"], health: { type: "tcp", port: "app", timeoutMs: 5000 } } },
  profiles: { default: { processes: ["app"] } },
});

async function fixture(config: object, runtime?: string) {
  const cwd = tempDir("devfn-repeat-lifecycle-");
  const stateDir = path.join(cwd, "state");
  const manifest = path.join(cwd, "devfn.config.json");
  await writeFile(manifest, JSON.stringify(config));
  await writeFile(path.join(cwd, "app.mjs"), `import { createServer } from "node:net";
    createServer((socket) => socket.end()).listen(Number(process.env.DEVFN_PORT_APP), "127.0.0.1");`);
  await trustProject(cwd, manifest, stateDir);

  const run = async (args: string[], json = true) => {
    let output = "";
    const flags = ["--state-dir", stateDir, ...(runtime ? ["--runtime", runtime] : []), ...(json ? ["--json"] : [])];
    const code = await runCli([...args, ...flags], { cwd, stdout: (chunk) => { output += chunk; }, stderr: (chunk) => { output += chunk; } });
    return { code, result: json ? JSON.parse(output) : undefined };
  };
  return { cwd, stateDir, manifest, run };
}

it.each([undefined, "review"])("keeps one verified invocation and reports lifecycle exit codes for runtime %s", async (runtime) => {
  const base = baseConfig("repeat-lifecycle");
  const config = { ...base,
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

    await writeFile(manifest, JSON.stringify(config));
    await trustProject(cwd, manifest, stateDir);
    expect((await run(["up"])).result).toMatchObject({ alreadyRunning: true });
    await writeFile(prerequisite, "changed test executable identity\n");
    expect((await run(["up"])).result).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_DRIFT" } });
    // The running lifecycle is unaffected, and status may run in a shell that finds other executables.
    expect(await expectExit(["status"], 0)).toMatchObject({ ok: true, state: "ready" });

    await registry.updateInvocation(first.invocationId, { state: "stopping" });
    expect(await expectExit(["status"], 3)).toMatchObject({ ok: false, state: "stopping" });
    expect(await expectExit(["up"], 1)).toMatchObject({ ok: false, error: { code: "DEVFN_RUNTIME_NOT_READY" } });
    const stop = vi.spyOn(ProcessSupervisor.prototype, "stop").mockRejectedValue(new Error("test stop was refused"));
    try {
      expect(await expectExit(["down"], 2)).toMatchObject({ ok: false, state: "degraded", cleanup: { releasedPorts: false } });
      expect((await registry.read()).allocations).toMatchObject([{ invocationId: first.invocationId, state: "active" }]);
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
    expect(await states()).toEqual([[lost.invocationId, "failed"], [next.result.invocationId, "ready"]]);
    expect(await run(["status"])).toMatchObject({ code: 0, result: { state: "ready" } });
  } finally {
    if (managed) await new ProcessSupervisor().stop(managed).catch(() => undefined);
    await run(["down"]);
  }
}, 30_000);

it("reports an interrupted start without a receipt as transitional only while its claim is refreshed, and down ends it", async () => {
  const { cwd, stateDir, run } = await fixture(baseConfig("repeat-interrupted"));
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const { instanceId } = await resolveInstanceIdentity("repeat-interrupted", cwd);
  await registry.reserve({ instanceId, projectId: "repeat-interrupted", invocationId: "test-interrupted", profile: "default", requests: [{ name: "app", spec: { ephemeral: true } }] });
  expect(await run(["status"])).toMatchObject({ code: 3, result: { state: "planning" } });
  await registry.transaction((state) => { state.invocations[0].updatedAt = "2020-01-01T00:00:00.000Z"; });
  expect(await run(["status"])).toMatchObject({ code: 2, result: { ok: false, state: "degraded" } });
  expect(await run(["down"])).toMatchObject({ code: 0, result: { alreadyStopped: true } });
  expect(await run(["status"])).toMatchObject({ code: 0, result: { state: "stopped" } });
  expect((await registry.read()).allocations).toMatchObject([{ state: "released" }]);
});
