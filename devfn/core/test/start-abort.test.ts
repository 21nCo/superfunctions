import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FilePortRegistry } from "@devfn/ports";
import { validateDevFnConfig } from "@devfn/config";
import { describe, expect, it, vi } from "vitest";

import { DevFnError, DevFnOrchestrator, readReceipt, resolveInstanceIdentity } from "../src/index.js";

const config = (health?: unknown) => validateDevFnConfig({ version: 1, project: { id: "start-abort-fixture" }, ports: { web: {} },
  processes: { web: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => undefined, 1000)"], ports: ["web"], shutdownTimeoutMs: 1000, ...(health ? { health } : {}) } },
  profiles: { default: { processes: ["web"] } } });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "devfn-start-abort-"));
  const stateDir = path.join(root, "state");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(path.join(root, "devfn.config.json"), "{}");
  return { root, stateDir };
}
const interrupt = (signal: string) => new DevFnError("DEVFN_START_INTERRUPTED", `interrupted by ${signal}`, { signal });
const leases = async (stateDir: string) => (await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations.filter((item) => item.state !== "released");

describe("aborting a start", () => {
  it("fails with the abort reason, leaving no lease or receipt, when the signal fires before anything starts", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      controller.abort(interrupt("SIGTERM"));
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGTERM" } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it("ends a readiness wait at once with the deadline reason and a failed receipt", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new DevFnError("DEVFN_START_TIMEOUT", "deadline", { timeoutSeconds: 1 })), 1_000);
      const started = performance.now();
      const outcome = await new DevFnOrchestrator().up({ config: config({ type: "tcp", port: "web", timeoutMs: 120_000 }), root, stateDir, signal: controller.signal }).catch((error: unknown) => error);
      clearTimeout(timer);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(outcome).toMatchObject({ code: "DEVFN_START_TIMEOUT", details: { timeoutSeconds: 1, causeCode: "DEVFN_START_TIMEOUT", cleanup: { errors: [] } } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toMatchObject({ state: "failed", error: { code: "DEVFN_START_TIMEOUT" } });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it("gives back the leases when the signal fires after they were taken and before anything started", async () => {
    const { root, stateDir } = await fixture();
    const controller = new AbortController();
    const original = FilePortRegistry.prototype.updateInvocation;
    const spy = vi.spyOn(FilePortRegistry.prototype, "updateInvocation").mockImplementation(async function (this: FilePortRegistry, ...args: Parameters<typeof original>) {
      await original.apply(this, args);
      if ((args[1] as { state?: string }).state === "starting") controller.abort(interrupt("SIGHUP"));
    });
    try {
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGHUP" } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toBeNull();
    } finally { spy.mockRestore(); await rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it("records DEVFN_CANCELLED as the cause when a plain abort ends a readiness wait", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1_000);
      await expect(new DevFnOrchestrator().up({ config: config({ type: "tcp", port: "web", timeoutMs: 120_000 }), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_CANCELLED" } });
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toMatchObject({ state: "failed", error: { code: "DEVFN_CANCELLED" } });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it("keeps the plain cancellation code when the abort carries no start reason", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal })).rejects.toMatchObject({ code: "DEVFN_CANCELLED" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30_000);
});
