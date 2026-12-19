import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { processBirthSignature, processExists } from "@devfn/config";
import { FilePortRegistry } from "@devfn/ports";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);
afterEach(() => vi.unstubAllEnvs());

const APP = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

const key = process.env.FIXTURE_PRIVATE_VALUE;
const protectedChild = spawn(process.execPath, ["hold.mjs", key ?? "--api-key=test-flag-value"], { stdio: "ignore" });
const longChild = spawn(process.execPath, ["hold.mjs", "x".repeat(350)], { stdio: "ignore" });
const argumentChild = spawn(process.execPath, ["hold.mjs", "-u", "fixture user:test-flattened-value"], { stdio: "ignore" });
const shortOptionChild = spawn(process.execPath, ["hold.mjs", "-a", "test-short-option-value", "SUBSCRIBE", "fixture-channel"], { stdio: "ignore" });
const sleepers = Array.from({ length: Number(process.env.FIXTURE_SLEEPERS) }, () => spawn("/bin/sleep", ["90"], { stdio: "ignore" }));
writeFileSync("pid-" + process.env.PORT + ".json", JSON.stringify([process.pid, protectedChild.pid, longChild.pid, argumentChild.pid, shortOptionChild.pid, ...sleepers.map(({ pid }) => pid)]));
createServer((socket) => socket.end()).listen(Number(process.env.PORT), "127.0.0.1");
`;

interface Orphan {
  processGroup: number;
  members: Array<{ pid: number; command: string }>;
  truncated: boolean;
}

it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([
  { label: "reports live commands and redacts credential arguments", useSecretEnv: false, sleepers: 0 },
  { label: "keeps declared secret values private after the environment changes", useSecretEnv: true, sleepers: 0 },
  { label: "limits the listing to twenty live members", useSecretEnv: false, sleepers: 20 },
])("$label after a named runtime loses its wrapper", async ({ useSecretEnv, sleepers }) => {
  const cwd = tempDir("devfn-orphan-diagnostics-");
  const stateDir = path.join(cwd, "state");
  const envKey = "FIXTURE_PRIVATE_VALUE";
  if (useSecretEnv) vi.stubEnv(envKey, "test-original-private-value");
  await writeFile(path.join(cwd, "app.mjs"), APP);
  await writeFile(path.join(cwd, "hold.mjs"), "setInterval(() => {}, 1000);\n");
  await writeFile(path.join(cwd, "alternate.json"), JSON.stringify({
    version: 1, project: { id: "orphan-diagnostics" }, ports: { app: { range: [45100, 45499], env: "PORT" } },
    processes: { app: { adapter: "command", command: [process.execPath, "app.mjs"], ports: ["app"],
      health: { type: "tcp", port: "app", timeoutMs: 10_000 }, env: { FIXTURE_SLEEPERS: String(sleepers) },
      ...(useSecretEnv ? { envAllowlist: [envKey], secretEnv: [envKey] } : {}) } },
    profiles: { default: { processes: ["app"] } },
  }));
  const run = async (command: string, runtime = "a", json = true) => {
    let output = "";
    const args = [command, "--config", "alternate.json", "--runtime", runtime, "--state-dir", stateDir, "--trust", ...(json ? ["--json"] : [])];
    const code = await runCli(args, { cwd, stdout: (text) => { output += text; }, stderr: (text) => { output += text; } });
    return { code, output, value: json ? JSON.parse(output) : undefined };
  };
  let members: Array<{ pid: number; birth: string | undefined }> = [];
  const stopMembers = async () => {
    for (const { pid, birth } of [...members].reverse()) if (birth && await processBirthSignature(pid) === birth) process.kill(pid, "SIGTERM");
  };
  try {
    const up = await run("up");
    expect(up.value).toMatchObject({ ok: true, state: "ready" });
    const wrapper = up.value.processes[0];
    expect(wrapper.readyAt).toEqual(expect.any(String));
    const receiptPath = path.join(up.value.runtimeDir, "receipt.json");
    expect(JSON.parse(await readFile(receiptPath, "utf8")).processes[0].readyAt).toBe(wrapper.readyAt);
    const port = up.value.allocations[0].port;
    const pids: number[] = JSON.parse(await readFile(path.join(cwd, `pid-${port}.json`), "utf8"));
    members = await Promise.all(pids.map(async (pid) => ({ pid, birth: await processBirthSignature(pid) })));
    expect(members.every(({ birth }) => birth !== undefined)).toBe(true);
    if (!sleepers && !useSecretEnv) expect((await run("up", "b")).value.state).toBe("ready");
    expect(await processBirthSignature(wrapper.pid)).toBe(wrapper.birthSignature);
    process.kill(wrapper.pid, "SIGKILL");
    await expect.poll(async () => (await run("status")).value.processes[0].state).toBe("unverified");
    if (useSecretEnv) vi.stubEnv(envKey, "test-replacement-private-value");

    const status = await run("status");
    const orphan: Orphan = status.value.processes[0].orphan;
    expect(status.value).toMatchObject({ runtime: "a", state: "degraded", processes: [{ state: "unverified" }] });
    expect(orphan).toMatchObject({ processGroup: wrapper.pid, truncated: sleepers > 0 });
    expect(orphan.members).toHaveLength(Math.min(20, pids.length));
    expect(orphan.members.every(({ pid }) => pids.includes(pid))).toBe(true);
    if (!sleepers && !useSecretEnv) {
      expect(orphan.members).toContainEqual({ pid: pids[0], command: expect.stringContaining("app.mjs") });
      expect(orphan.members.find(({ pid }) => pid === pids[2])?.command).toHaveLength(200);
      expect(orphan.members).toContainEqual({ pid: pids[4], command: expect.stringContaining("[REDACTED]") });
      expect((await run("status", "b")).value).toMatchObject({ runtime: "b", state: "ready" });
      expect((await run("status", "b")).output).not.toContain("processGroup");
      const statusText = (await run("status", "a", false)).output;
      expect(statusText).toContain(`process app: unverified (process group ${wrapper.pid})`);
      expect(statusText).toContain("repeat this invocation with down in place of status and all options preserved.");
      expect(statusText).not.toContain("test-short-option-value");
    }
    const down = await run("down");
    expect(down.value).toMatchObject({ ok: false, state: "degraded", cleanup: {
      releasedPorts: false, orphans: [{ name: "app", orphan: { processGroup: wrapper.pid, truncated: sleepers > 0 } }],
      errors: [expect.stringContaining(`Process group ${wrapper.pid}:`)],
    } });
    expect(down.value.cleanup.errors[0]).toContain("repeat this devfn down invocation with the same options.");
    expect(processExists(pids[0])).toBe(true);
    const persisted = await readFile(receiptPath, "utf8");
    expect(JSON.parse(persisted).cleanup.orphans).toBeUndefined();
    const registry = await new FilePortRegistry(path.join(stateDir, "registry.json")).read();
    expect(registry.allocations).toContainEqual(expect.objectContaining({ invocationId: up.value.invocationId, port, state: "active" }));
    const output = status.output + down.output;
    for (const value of ["test-original-private-value", "test-replacement-private-value", "test-flag-value", "test-flattened-value", "test-short-option-value"]) expect(output).not.toContain(value);
    if (!sleepers) expect(output).toContain("[REDACTED]");

    await stopMembers();
    await expect.poll(() => members.some(({ pid }) => processExists(pid))).toBe(false);
    expect((await run("down")).value).toMatchObject({ ok: true, state: "stopped", cleanup: { releasedPorts: true } });
  } finally {
    await stopMembers();
    await run("down").catch(() => undefined);
    if (!sleepers && !useSecretEnv) await run("down", "b").catch(() => undefined);
  }
}, 45_000);
