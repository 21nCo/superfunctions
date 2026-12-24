import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { ContainerInspector, type ContainerInspectionHandle, type ContainerInspectionTarget, type InspectionCommandRunner } from "../src/index.js";

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const ENDPOINT = "unix:///var/run/test-docker.sock";
const CREATED = "2026-01-01T00:00:00.5Z";
const SENTINEL = "do-not-return";

interface Call { args: string[]; options: Parameters<InspectionCommandRunner>[2] }
interface FakeEngine { engineId?: string | (() => string); container?: Record<string, unknown> | "missing"; contextHost?: string; stats?: string | Error; failure?: Error; calls?: Call[] }

/** One container as the inspection template renders it. */
function container(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID, created: CREATED, restartCount: 2, managed: "true", instance: "inst", lifecycle: "db", status: "running", exitCode: 0, oomKilled: false,
    startedAt: "2026-01-01T00:00:01Z", finishedAt: "0001-01-01T00:00:00Z", health: "healthy",
    ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }], "9/udp": null }, ...overrides,
  };
}

const STATS = { id: ID, cpuPercent: "1.00%", memoryUsage: "10MiB / 1GiB", memoryPercent: "1.00%", networkIo: "1kB / 1kB", blockIo: "0B / 0B", pids: "4" };

function inspector(engine: FakeEngine = {}, source: NodeJS.ProcessEnv = { PATH: "/bin" }): ContainerInspector {
  return new ContainerInspector(async (_file, args, options) => {
    engine.calls?.push({ args, options });
    const [command] = args[0] === "-H" ? args.slice(2) : args;
    if (command === "context") return { stdout: `${engine.contextHost ?? ENDPOINT}\n` };
    if (command === "info") return { stdout: `${typeof engine.engineId === "function" ? engine.engineId() : engine.engineId ?? "engine-1"}\n` };
    if (command === "inspect") {
      if (engine.failure) throw engine.failure;
      if (engine.container === "missing") throw Object.assign(new Error("failed"), { stderr: `Error response from daemon: No such container: ${ID}` });
      return { stdout: JSON.stringify(engine.container ?? container()) };
    }
    if (command === "stats") {
      if (engine.stats instanceof Error) throw engine.stats;
      return { stdout: engine.stats ?? JSON.stringify(STATS) };
    }
    throw new Error(`unexpected docker ${command}`);
  }, source);
}

const { fingerprint } = await inspector().resolveEngine({ endpoint: ENDPOINT });

function target(overrides: Partial<ContainerInspectionTarget> = {}, service: Partial<ContainerInspectionTarget["service"]> = {}): ContainerInspectionTarget {
  return { engine: { endpoint: ENDPOINT }, approvedFingerprint: fingerprint, instanceId: "inst", service: { name: "db", containerIds: [ID], preExisting: false, ...service }, ...overrides };
}

async function issue(engine: FakeEngine = {}, scope = target()): Promise<ContainerInspectionHandle> {
  const bound = await inspector(engine).bind(scope, ID);
  if (!("handle" in bound)) throw new Error(`bind failed: ${bound.reason}`);
  return bound.handle;
}

const handle = await issue();
const inspect = async (engine: FakeEngine, options?: { statistics?: boolean }) => await inspector(engine).inspect(target(), handle, options);

describe("ContainerInspector", () => {
  it("returns the documented fields and drops any other field the engine sends", async () => {
    const extra = { Env: [`TOKEN=${SENTINEL}`], Args: [SENTINEL], Mounts: [{ Source: SENTINEL }], Labels: { example: SENTINEL }, Log: SENTINEL };
    expect(await inspect({ container: container(extra) })).toEqual({
      state: "ready", handle, health: "healthy", restartCount: 2, oomKilled: false, startedAt: "2026-01-01T00:00:01Z",
      ports: [{ containerPort: 5432, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 55432 }],
    });
  });

  it.each([
    ["running", null, "running"], ["running", "starting", "running"], ["running", "healthy", "ready"], ["running", "unhealthy", "degraded"],
    ["paused", "healthy", "degraded"], ["restarting", null, "degraded"], ["exited", null, "exited"], ["dead", null, "exited"], ["created", null, "exited"],
    ["removing", null, "unknown"], [SENTINEL, null, "unknown"], [null, null, "unknown"],
  ])("maps status %s with health %s to %s", async (status, health, state) => {
    const result = await inspect({ container: container({ status, health }) });
    expect(result.state).toBe(state);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it("reports the exit only of a container that ended", async () => {
    const ended = { exitCode: 3, finishedAt: "2026-01-02T00:00:00Z" };
    expect(await inspect({ container: container({ status: "exited", ...ended }) })).toMatchObject(ended);
    expect(await inspect({ container: container(ended) })).not.toHaveProperty("exitCode");
  });

  it("returns statistics of a running container only", async () => {
    const { id: _id, ...statistics } = STATS;
    expect(await inspect({}, { statistics: true })).toMatchObject({ state: "ready", statistics });
    for (const status of ["paused", "restarting", "exited"]) {
      const calls: Call[] = [];
      const result = await inspect({ container: container({ status }), calls }, { statistics: true });
      expect(result).not.toHaveProperty("statistics");
      expect(result).toHaveProperty("statisticsDiagnostic");
      expect(calls.some(({ args }) => args.includes("stats"))).toBe(false);
    }
  });

  it.each([
    ["malformed", "not json"], ["for another container", JSON.stringify({ ...STATS, id: OTHER })], ["unavailable", JSON.stringify({ ...STATS, cpuPercent: "--" })],
    ["oversized", JSON.stringify({ ...STATS, networkIo: "1".repeat(65) })], ["timed out", new Error(SENTINEL)],
  ])("keeps the state and adds a diagnostic when statistics are %s", async (_name, stats) => {
    const result = await inspect({ stats }, { statistics: true });
    expect(result).toMatchObject({ state: "ready", statisticsDiagnostic: expect.any(String) });
    expect(result).not.toHaveProperty("statistics");
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it("reports a replaced, missing or no longer recorded container as stale", async () => {
    expect(await inspect({ container: container({ created: "2026-02-02T00:00:00Z" }) })).toEqual({ state: "stale", reason: expect.stringContaining("replaced") });
    expect(await inspect({ container: "missing" })).toEqual({ state: "stale", reason: expect.any(String) });
    expect(await inspect({ container: container({ id: OTHER }) })).toEqual({ state: "stale", reason: expect.any(String) });
    const calls: Call[] = [];
    expect(await inspector({ calls }).inspect(target({}, { containerIds: [OTHER] }), handle)).toMatchObject({ state: "stale" });
    expect(await inspector({ calls }).bind(target(), OTHER)).toMatchObject({ state: "stale" });
    expect(calls).toEqual([]);
  });

  it("refuses an ambiguous container ID without calling Docker", async () => {
    const calls: Call[] = [];
    for (const id of ["abc123", "db", `${ID}\n`]) expect(await inspector({ calls }).bind(target({}, { containerIds: [id] }), id)).toMatchObject({ state: "unknown" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["another instance", { instance: "other" }], ["another lifecycle", { lifecycle: "api" }], ["no owner", { managed: "" }],
  ])("reports a container labelled with %s as stale", async (_name, labels) => {
    expect(await inspector({ container: container(labels) }).bind(target(), ID)).toMatchObject({ state: "stale" });
    expect(await inspect({ container: container(labels) })).toMatchObject({ state: "stale" });
  });

  it("inspects a recorded pre-existing container as not DevFn-owned", async () => {
    const unmanaged = { container: container({ managed: "", instance: "", lifecycle: "" }) };
    const recorded = target({}, { preExisting: true, createdContainerIds: [] });
    const existing = await issue(unmanaged, recorded);
    expect(existing.ownership).toEqual({ instanceId: "inst", lifecycle: "db", devfnOwned: false });
    expect(await inspector(unmanaged).inspect(recorded, existing)).toMatchObject({ state: "ready", handle: { ownership: { devfnOwned: false } } });
    // A container that DevFn added beside the pre-existing ones is its own.
    expect((await issue({}, target({}, { preExisting: true, createdContainerIds: [ID] }))).ownership.devfnOwned).toBe(true);
    // One labelled for another runtime is never read as pre-existing.
    expect(await inspector({ container: container({ instance: "other" }) }).bind(recorded, ID)).toMatchObject({ state: "stale" });
  });

  it("refuses a malformed handle or one that claims other ownership", async () => {
    const forged = [{ ...handle, version: 2 }, { ...handle, containerId: "abc" }, { ...handle, createdAt: "" }, { ...handle, ownership: { ...handle.ownership, devfnOwned: false } }, undefined];
    for (const value of forged) await expect(inspector().inspect(target(), value as ContainerInspectionHandle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_HANDLE_INVALID" });
  });

  it("requires an approved fingerprint before any container is read", async () => {
    const calls: Call[] = [];
    const engine = inspector({ calls, engineId: "engine-2" });
    await expect(engine.bind(target({ approvedFingerprint: "" }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_APPROVED" });
    await expect(engine.bind(target(), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspector({ calls }).inspect(target({ approvedFingerprint: "0".repeat(64) }), handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    expect(calls.some(({ args }) => args.includes("inspect"))).toBe(false);
  });

  it("returns a diagnostic when another engine takes over the socket during a read", async () => {
    const swapped = (): FakeEngine => { let reads = 0; return { engineId: () => (reads += 1) === 1 ? "engine-1" : "engine-2" }; };
    await expect(inspect(swapped())).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspect({ ...swapped(), container: "missing" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspector(swapped()).bind(target(), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
  });

  it("resolves a context once per run and refuses one that now names another engine", async () => {
    const calls: Call[] = [];
    const byContext = target({ engine: { context: "desktop" } });
    expect(await inspector({ calls }).inspect(byContext, handle, { statistics: true })).toMatchObject({ state: "ready" });
    expect(calls.filter(({ args }) => args[0] === "context")).toHaveLength(1);
    expect(calls.slice(1).every(({ args }) => args[0] === "-H" && args[1] === ENDPOINT)).toBe(true);
    await expect(inspector({ contextHost: "unix:///var/run/other.sock" }).inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspector({ contextHost: "ssh://ci@build.example.test" }).inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
  });

  it("accepts only one explicit local engine", async () => {
    const resolve = async (selection: unknown) => await inspector().resolveEngine(selection as { endpoint: string });
    for (const selection of [undefined, {}, { context: "a", endpoint: ENDPOINT }]) await expect(resolve(selection)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_SELECTED" });
    for (const endpoint of ["", "tcp://203.0.113.5:2376", "ssh://ci@build.example.test", "unix://relative.sock", "unix:///run/../x.sock", "unix:///run/a\n.sock", "npipe:////host/pipe/docker"]) {
      await expect(resolve({ endpoint })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    }
    await expect(resolve({ context: "--help" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    for (const endpoint of ["unix:///Users/Test User/docker.sock", "npipe:////./pipe/docker_engine"]) expect(await resolve({ endpoint })).toMatchObject({ endpoint });
  });

  it("runs only read commands, with limits and without inherited Docker variables", async () => {
    const calls: Call[] = [];
    const remote = { DOCKER_HOST: "tcp://203.0.113.5:2376", DOCKER_CONTEXT: "remote", DOCKER_CONFIG: "/tmp/other", DOCKER_TLS_VERIFY: "1" };
    await inspector({ calls }, { PATH: "/bin", ...remote }).inspect(target({ engine: { context: "desktop" } }), handle, { statistics: true });
    expect(calls.map(({ args }) => args[0] === "-H" ? args[2] : args[0])).toEqual(["context", "info", "inspect", "stats", "info"]);
    for (const { options } of calls) expect(options).toEqual({ env: { PATH: "/bin" }, timeout: 8_000, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" });
  });

  it.each([
    ["ENGINE_UNAVAILABLE", Object.assign(new Error(SENTINEL), { stderr: SENTINEL })],
    ["OUTPUT_INVALID", Object.assign(new Error(SENTINEL), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })],
    ["ENGINE_UNSUPPORTED", Object.assign(new Error(SENTINEL), { stderr: `template: :1:2: ${SENTINEL}` })],
  ])("reports DEVFN_INSPECT_%s without the engine's own text", async (code, failure) => {
    const error = await inspect({ failure }).catch((reason: unknown) => reason) as Error;
    expect(error).toMatchObject({ code: `DEVFN_INSPECT_${code}` });
    expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(SENTINEL);
  });

  it("refuses an engine without a usable identity and drops malformed values", async () => {
    for (const engineId of ["", "<no value>"]) await expect(inspector({ engineId }).resolveEngine({ endpoint: ENDPOINT })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    const bindings = [{ HostIp: SENTINEL, HostPort: "80" }, { HostIp: "::1", HostPort: "70000" }, null, { HostIp: "::1", HostPort: "443" }];
    const result = await inspect({ container: container({ restartCount: "2", startedAt: SENTINEL, health: SENTINEL, ports: { "80/tcp": bindings, [SENTINEL]: bindings } }) });
    expect(result).toEqual({ state: "running", handle, health: "none", oomKilled: false, ports: [{ containerPort: 80, protocol: "tcp", hostIp: "::1", hostPort: 443 }] });
  });

  it("says when it lists only some of the published ports", async () => {
    const ports = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`${index + 1}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(index + 1000) }]]));
    const result = await inspect({ container: container({ ports }) });
    expect(result).toMatchObject({ portsTruncated: true });
    expect("ports" in result && result.ports).toHaveLength(64);
  });
});

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args, { timeout: 30_000 })).stdout.trim();
const localEngine = process.env.DEVFN_REAL_COMPOSE === "1" ? await docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}") : undefined;

describe.skipIf(!localEngine)("ContainerInspector on a real local engine", () => {
  it("inspects, detects a pause and reports a removed container as stale", async () => {
    const id = await docker("run", "-d", "--label", "devfn.managed=true", "--label", "devfn.instance=inst", "--label", "devfn.lifecycle=db", "--env", `TOKEN=${SENTINEL}`,
      "--publish", "127.0.0.1::80", "--name", `devfn-inspect-test-${randomUUID()}`, "busybox", "sleep", "120");
    try {
      const real = new ContainerInspector();
      const engine = { endpoint: localEngine! };
      const scope = target({ engine, approvedFingerprint: (await real.resolveEngine(engine)).fingerprint }, { containerIds: [id] });
      const bound = await real.bind(scope, id);
      if (!("handle" in bound)) throw new Error(bound.reason);
      const running = await real.inspect(scope, bound.handle, { statistics: true });
      expect(running).toMatchObject({ state: "running", health: "none", restartCount: 0, ports: [{ containerPort: 80, hostIp: "127.0.0.1" }], statistics: { pids: "1" } });
      expect(JSON.stringify(running)).not.toContain(SENTINEL);
      await docker("pause", id);
      const paused = await real.inspect(scope, bound.handle, { statistics: true });
      expect(paused).toMatchObject({ state: "degraded" });
      expect(paused).not.toHaveProperty("statistics");
      await docker("rm", "-f", id);
      expect(await real.inspect(scope, bound.handle)).toMatchObject({ state: "stale" });
    } finally { await docker("rm", "-f", id).catch(() => undefined); }
  }, 60_000);
});
