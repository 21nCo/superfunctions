import { describe, expect, it } from "vitest";

import { ContainerInspector, InspectionError, engineFingerprint, type CommandRunner, type ContainerInspectionHandle } from "../src/index.js";

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const SOCKET = "/var/run/test-docker.sock";
const ENDPOINT = `unix://${SOCKET}`;
const FINGERPRINT = engineFingerprint("engine-1", ENDPOINT);

interface FakeOptions { engineId?: string; container?: Record<string, unknown> | "missing"; contextHost?: string; calls?: Array<{ args: string[]; env: NodeJS.ProcessEnv }>; stats?: string }

function container(overrides: Record<string, unknown> = {}) {
  return {
    Id: ID, Created: "2026-01-01T00:00:00Z", RestartCount: 2,
    Config: { Labels: { "devfn.managed": "true", "devfn.instance": "inst", "devfn.lifecycle": "db", "com.example.secret": "do-not-return" }, Env: ["TOKEN=do-not-return"] },
    State: { Status: "running", Running: true, Restarting: false, ExitCode: 0, OOMKilled: false, StartedAt: "2026-01-01T00:00:01Z", FinishedAt: "0001-01-01T00:00:00Z", Health: { Status: "healthy", Log: [{ Output: "do-not-return" }] } },
    Mounts: [{ Source: "/Users/test/private" }],
    NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }], "9/udp": null } },
    ...overrides,
  };
}

function runner(options: FakeOptions = {}): CommandRunner {
  return async (_file, args, run) => {
    options.calls?.push({ args, env: run.env });
    const rest = args[0] === "-H" ? args.slice(2) : args;
    if (rest[0] === "context") return { stdout: `${options.contextHost ?? ENDPOINT}\n`, stderr: "" };
    if (rest[0] === "info") return { stdout: `${options.engineId ?? "engine-1"}\n`, stderr: "" };
    if (rest[0] === "inspect") {
      if (options.container === "missing") throw Object.assign(new Error("failed"), { stderr: "Error: No such container" });
      return { stdout: JSON.stringify([options.container ?? container()]), stderr: "" };
    }
    if (rest[0] === "stats") return { stdout: options.stats ?? JSON.stringify({ CPUPerc: "1.00%", MemUsage: "10MiB / 1GiB", MemPerc: "1%", NetIO: "1kB / 1kB", BlockIO: "0B / 0B", PIDs: "4", Name: "x" }), stderr: "" };
    throw new Error(`unexpected ${rest[0]}`);
  };
}

const base = { engine: { socketPath: SOCKET }, approvedFingerprint: FINGERPRINT, instanceId: "inst", lifecycle: "db" };

async function handle(inspector: ContainerInspector): Promise<ContainerInspectionHandle> {
  const bound = await inspector.bind({ ...base, containerId: ID });
  if (!("version" in bound)) throw new Error(`bind failed: ${bound.reason}`);
  return bound;
}

describe("ContainerInspector", () => {
  it("returns only documented fields, never env, mounts, raw labels or health output", async () => {
    const inspector = new ContainerInspector(runner());
    const result = await inspector.inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: await handle(inspector) });
    expect(result).toMatchObject({ state: "ready", health: "healthy", restartCount: 2, ports: [{ containerPort: 5432, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 55432 }] });
    expect(JSON.stringify(result)).not.toMatch(/do-not-return|\/Users\/test|TOKEN/);
  });

  it("does not report a running container without a health check as ready", async () => {
    const inspector = new ContainerInspector(runner({ container: container({ State: { Status: "running", Running: true } }) }));
    const result = await inspector.inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: await handle(new ContainerInspector(runner())) });
    expect(result.state).toBe("running");
  });

  it("maps unhealthy, restarting and exited states", async () => {
    const check = async (state: Record<string, unknown>) => (await new ContainerInspector(runner({ container: container({ State: state }) })).inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: await handle(new ContainerInspector(runner())) })).state;
    expect(await check({ Status: "running", Running: true, Health: { Status: "unhealthy" } })).toBe("degraded");
    expect(await check({ Status: "restarting", Running: true, Restarting: true })).toBe("degraded");
    expect(await check({ Status: "exited", Running: false, ExitCode: 3 })).toBe("exited");
  });

  it("reports a replaced container (same ID, new creation time) as stale", async () => {
    const issued = await handle(new ContainerInspector(runner()));
    const result = await new ContainerInspector(runner({ container: container({ Created: "2026-02-02T00:00:00Z" }) })).inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: issued });
    expect(result.state).toBe("stale");
  });

  it("reports a missing container as stale and refuses foreign ownership at bind time", async () => {
    const issued = await handle(new ContainerInspector(runner()));
    expect((await new ContainerInspector(runner({ container: "missing" })).inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: issued })).state).toBe("stale");
    const foreign = container({ Config: { Labels: { "devfn.managed": "true", "devfn.instance": "other", "devfn.lifecycle": "db" } } });
    expect(await new ContainerInspector(runner({ container: foreign })).bind({ ...base, containerId: ID })).toMatchObject({ state: "stale" });
  });

  it("refuses short or ambiguous container IDs without calling Docker", async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const result = await new ContainerInspector(runner({ calls })).bind({ ...base, containerId: "abc123" });
    expect(result).toMatchObject({ state: "unknown" });
    expect(calls).toHaveLength(0);
    expect(await new ContainerInspector(runner({ container: container({ Id: OTHER }) })).bind({ ...base, containerId: ID })).toMatchObject({ state: "stale" });
  });

  it("requires an explicit selection and an approved fingerprint, and rejects a changed engine", async () => {
    const inspector = new ContainerInspector(runner());
    await expect(inspector.bind({ ...base, engine: undefined, containerId: ID })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_SELECTED" });
    await expect(inspector.bind({ ...base, approvedFingerprint: undefined, containerId: ID })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_APPROVED" });
    await expect(new ContainerInspector(runner({ engineId: "engine-2" })).bind({ ...base, containerId: ID })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    const issued = await handle(inspector);
    await expect(inspector.inspect({ engine: base.engine, approvedFingerprint: "0".repeat(64), handle: issued })).rejects.toBeInstanceOf(InspectionError);
  });

  it("refuses remote endpoints and never forwards inherited Docker variables", async () => {
    const remote = new ContainerInspector(runner({ contextHost: "tcp://203.0.113.5:2376" }));
    await expect(remote.resolveEngine({ context: "remote" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    await expect(remote.resolveEngine({ context: "bad name; rm" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    await expect(remote.resolveEngine({ context: "a", socketPath: SOCKET })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_SELECTED" });
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const inspector = new ContainerInspector(runner({ calls }), { PATH: "/bin", DOCKER_HOST: "tcp://203.0.113.5:2376", DOCKER_CONTEXT: "remote" });
    await inspector.resolveEngine({ socketPath: SOCKET });
    expect(calls.every((call) => call.env.DOCKER_HOST === undefined && call.env.DOCKER_CONTEXT === undefined && call.args[0] === "-H")).toBe(true);
  });

  it("bounds statistics and degrades to a diagnostic when they fail", async () => {
    const inspector = new ContainerInspector(runner());
    const issued = await handle(inspector);
    const withStats = await inspector.inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: issued, statistics: true });
    expect(withStats.statistics).toEqual({ cpuPercent: "1.00%", memoryUsage: "10MiB / 1GiB", memoryPercent: "1%", networkIo: "1kB / 1kB", blockIo: "0B / 0B", pids: "4" });
    const failing = await new ContainerInspector(runner({ stats: "not json" })).inspect({ engine: base.engine, approvedFingerprint: FINGERPRINT, handle: issued, statistics: true });
    expect(failing.state).toBe("ready");
    expect(failing.statisticsDiagnostic).toBeDefined();
  });
});
