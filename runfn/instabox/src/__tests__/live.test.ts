import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runfn } from "@runfn/core";
import { runAdapterSuite } from "@runfn/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { instabox } from "../index.js";
import { guardLiveInstabox, MAX_LIFE_MS } from "./live-guard.js";

/**
 * This run creates billed machines, so it stays skipped unless a person sets
 * RUNFN_INSTABOX_LIVE=1 and RUNFN_INSTABOX_KEY_FILE, the path of a file holding the key.
 * RUNFN_INSTABOX_DEFAULT_SIZE=1 is for an account that offers only the default size.
 * RUNFN_INSTABOX_TEMPLATE selects another template.
 */
const { RUNFN_INSTABOX_LIVE, RUNFN_INSTABOX_KEY_FILE, RUNFN_INSTABOX_DEFAULT_SIZE, RUNFN_INSTABOX_TEMPLATE } = process.env;
const HOUR_MS = 3_600_000;
const smallest = { vcpus: 2, memMiB: 4096 };

describe.skipIf(RUNFN_INSTABOX_LIVE !== "1")("Instabox on a real account", () => {
  let live: ReturnType<typeof guardLiveInstabox>;

  beforeAll(async () => {
    if (!RUNFN_INSTABOX_KEY_FILE) throw new Error("Set RUNFN_INSTABOX_KEY_FILE to the path of the key file.");
    const apiKey = (await readFile(RUNFN_INSTABOX_KEY_FILE, "utf8")).trim();
    const real = instabox({ apiKey, maxLifeMs: HOUR_MS, ...(RUNFN_INSTABOX_DEFAULT_SIZE !== "1" && { size: smallest }) });
    live = guardLiveInstabox(real, randomUUID(), { apiKey }, RUNFN_INSTABOX_TEMPLATE);
  });

  afterAll(async () => { await live?.cleanup(); }, 90_000);

  it("passes the shared suite under the one-hour limit", async () => {
    const { adapter } = live;
    expect(adapter.limits.maxLifeMs).toBe(HOUR_MS);
    await expect(runfn({ providers: [adapter] }).machines.create({ provider: "instabox", maxLifeMs: HOUR_MS + 1 }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    const suite = await runAdapterSuite(adapter, { maxLifeMs: 120_000, leaseMs: 120_000 });
    if (!suite.ok) console.error("RunFn adapter suite", suite.reasons);
    if (live.refusal()) throw live.refusal();
    expect(suite.failed).toEqual([]);
    expect(await live.owned()).toEqual([]);
  }, 240_000);

  it("renews a lease within the life limit and ends the machine", async () => {
    if (live.refusal()) throw live.refusal();
    const { adapter } = live;
    const { machines } = runfn({ providers: [adapter] });
    await machines.use({ provider: "instabox", maxLifeMs: MAX_LIFE_MS, leaseMs: 60_000 }, async (machine) => {
      const first = machine.leaseExpiresAt!;
      const failed = await machine.exec(["sh", "-c", "printf out; printf err >&2; exit 3"], { timeoutMs: 20_000 });
      expect(failed).toMatchObject({ reason: "exited", exitCode: 3, stdout: "out", stderr: "err" });
      const home = await machine.exec(["sh", "-c", "printf %s \"$HOME\""], { timeoutMs: 20_000 });
      expect(home.stdout).toBe("/data/home");
      await delay(25_000);
      const later = (await adapter.get(machine.id))!;
      expect(later.leaseExpiresAt).toBeGreaterThan(first);
      expect(later.leaseExpiresAt).toBeLessThanOrEqual(machine.expiresAt);
      expect(later.expiresAt).toBe(machine.expiresAt);
    }).catch((error: unknown) => { throw live.refusal() ?? error; });
    expect(await live.owned()).toEqual([]);
  }, 240_000);
});
