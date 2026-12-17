import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { processBirthSignature } from "@devfn/processes";

import { withFileLock } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);
let dir: string;
let lockPath: string;
beforeEach(() => {
  dir = tempDir("devfn-lock-recovery-");
  lockPath = path.join(dir, "registry.json.lock");
});

/** A PID whose process has exited and been reaped. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function heldBy(owner: { pid: number; birthSignature?: string; createdAt: string }): Promise<void> {
  await mkdir(lockPath);
  await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ token: "holder", ...owner }));
}

it("takes a killed holder's lock over by default within the default wait, once its record is five seconds old", async () => {
  // Recorded four seconds ago: the window ends about a second into the wait.
  await heldBy({ pid: deadPid(), createdAt: ago(4_000) });
  const started = Date.now();
  await expect(withFileLock(lockPath, async () => "taken")).resolves.toBe("taken");
  const waited = Date.now() - started;
  expect(waited).toBeGreaterThanOrEqual(900);
  expect(waited).toBeLessThan(5_000);
}, 15_000);

it("takes a holder whose PID now belongs to another process over by default", async () => {
  // This process reuses the recorded PID: its birth signature differs.
  const signature = await processBirthSignature(process.pid);
  expect(signature).toBeTruthy();
  await heldBy({ pid: process.pid, birthSignature: `${signature!}0`, createdAt: ago(3_600_000) });
  await expect(withFileLock(lockPath, async () => "taken", { timeoutMs: 2_000 })).resolves.toBe("taken");
});

it("never takes a live holder over however old its record, and the timeout names the lock, the holder and live", async () => {
  await heldBy({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: ago(3_600_000) });
  const error = await withFileLock(lockPath, async () => "taken", { timeoutMs: 300 }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: process.pid, holderState: "live" } });
  // Only the lock's name and its holder are exposed, not the state directory.
  const { message, details } = error as { message: string; details: Record<string, unknown> };
  expect(message).toContain("registry.json.lock");
  expect(message).toContain(String(process.pid));
  expect(message).not.toContain(dir);
  expect(Object.keys(details).sort()).toEqual(["holderPid", "holderState", "lock"]);
  expect(JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8"))).toMatchObject({ token: "holder" });
});

it("treats a holder whose identity cannot be verified as live", async () => {
  // A running PID recorded without a birth signature may still be its holder.
  await heldBy({ pid: process.pid, createdAt: ago(3_600_000) });
  const started = performance.now();
  await expect(withFileLock(lockPath, async () => "taken", { timeoutMs: 6_000, busyTimeoutMs: 300 })).rejects.toMatchObject({
    code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: process.pid, holderState: "unverified" },
  });
  expect(performance.now() - started).toBeLessThan(3_000);
  expect(JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8"))).toMatchObject({ token: "holder" });
}, 10_000);

it.each([
  { budget: "overall", options: { timeoutMs: Number.NaN } },
  { budget: "busy", options: { timeoutMs: 6_000, busyTimeoutMs: Number.NaN } },
])("times out behind a live holder when the $budget budget is NaN", async ({ options }) => {
  await heldBy({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: ago(0) });
  await expect(withFileLock(lockPath, async () => "taken", { ...options, signal: AbortSignal.timeout(2_500) })).rejects.toMatchObject({
    code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: process.pid, holderState: "live" },
  });
});

it("reports a dead holder whose record is still inside the window as dead", async () => {
  const pid = deadPid();
  await heldBy({ pid, createdAt: ago(0) });
  await expect(withFileLock(lockPath, async () => "taken", { timeoutMs: 300 })).rejects.toMatchObject({
    code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: pid, holderState: "dead" },
  });
});

it("keeps the five-minute window for a lock without an owner record and reports no holder", async () => {
  await mkdir(lockPath);
  await expect(withFileLock(lockPath, async () => "taken", { staleMs: 1, timeoutMs: 300 })).rejects.toMatchObject({
    code: "DEVFN_REGISTRY_LOCK_TIMEOUT", details: { lock: "registry.json.lock", holderPid: null, holderState: "unverified" },
  });
});
