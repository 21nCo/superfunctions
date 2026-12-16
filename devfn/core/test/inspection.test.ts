import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { processBirthSignature } from "@devfn/processes";
import { inspectRuntime, resolveInstanceIdentity, sanitizeCommand, writeReceipt, type LifecycleReceipt } from "../src/index.js";

describe("sanitizeCommand", () => {
  it("keeps the executable name and drops credential-bearing values", () => {
    const result = sanitizeCommand(["/usr/local/bin/node", "server.js", "--token", "test-api-token", "--api-key=test-api-token", "--db=postgres://user:test-password@localhost:5432/app?sslmode=require", "https://user:test-password@example.com/path?code=1", "TOKEN=test-api-token", "--port=3000"]);
    expect(result).toEqual(["node", "server.js", "--token", "[REDACTED]", "--api-key=[REDACTED]", "--db=[REDACTED]", "https://example.com/path?[REDACTED]", "TOKEN=[REDACTED]", "--port=3000"]);
    expect(JSON.stringify(result)).not.toContain("test-password");
  });

  it("bounds argument count and length", () => {
    const result = sanitizeCommand(["node", ...Array.from({ length: 100 }, () => "x".repeat(500))]);
    expect(result).toHaveLength(33);
    expect(result[1].length).toBeLessThan(200);
    expect(result.at(-1)).toBe("[+69 more]");
  });
});

describe("inspectRuntime", () => {
  async function fixture(processes: LifecycleReceipt["processes"], services: LifecycleReceipt["services"] = []) {
    const root = await mkdtemp(path.join(tmpdir(), "devfn-inspect-"));
    const config = { version: 1, project: { id: "inspect-test" }, profiles: { default: {} }, processes: { api: { adapter: "command", command: ["node"] } } } as never;
    const identity = await resolveInstanceIdentity("inspect-test", root);
    const now = new Date().toISOString();
    await writeReceipt({ version: 1, projectId: "inspect-test", instanceId: identity.instanceId, invocationId: "inv", profile: "default", state: "ready", root, runtimeDir: path.join(root, ".devfn", "instances", identity.instanceId), startedAt: now, updatedAt: now, allocations: [], processes, services, routes: [], urls: {}, environmentOutputs: [] });
    return { root, config };
  }

  it("does not report a live PID as application readiness and flags missing or mismatched identity", async () => {
    const live = { name: "api", pid: process.pid, birthSignature: await processBirthSignature(process.pid), command: ["node", "--password=test-password"], cwd: tmpdir(), logPath: "/dev/null", startedAt: new Date().toISOString() };
    const { root, config } = await fixture([
      live,
      { ...live, name: "nosig", birthSignature: undefined },
      { ...live, name: "reused", birthSignature: "darwin:Thu Jan  1 00:00:00 1970" },
    ]);
    const result = await inspectRuntime({ config, root });
    const states = Object.fromEntries(result.processes.map((item) => [item.name, item.state]));
    expect(states).toEqual({ api: "running", nosig: "unknown", reused: "stale" });
    expect(JSON.stringify(result)).not.toContain("test-password");
    expect(result.ok).toBe(false);
  });

  it("reports container state as unknown when no local engine was selected", async () => {
    const { root, config } = await fixture([], [{ name: "db", composeService: "db", projectName: "p", files: [], containerIds: ["a".repeat(64)], preExisting: false, wasRunning: false, startedAt: new Date().toISOString(), dockerEnvironment: { DOCKER_HOST: "tcp://203.0.113.5:2376" } }]);
    const result = await inspectRuntime({ config, root });
    expect(result.services[0].state).toBe("unknown");
    expect(result.services[0].containers[0].reason).toContain("DEVFN_INSPECT_ENGINE_NOT_SELECTED");
  });
});
