import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { RunFnError } from "@runfn/core";
import { runAdapterSuite } from "@runfn/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { makeAdapter } from "../index.js";
import { createSdkSandbox, type E2BSandbox } from "../sdk.js";
import { guardE2BKill, guardLiveE2B, LIFE } from "./live-guard.js";

// This file starts real, billed sandboxes. It runs only with RUNFN_E2B_LIVE=1.
const enabled = process.env.RUNFN_E2B_LIVE === "1";
describe.skipIf(!enabled)("live E2B", () => {
  let live: ReturnType<typeof guardLiveE2B> | undefined;

  afterAll(async () => { await live?.cleanup(); }, 180_000);

  it("passes the shared suite with the free plan's limit", async () => {
    const keyFile = process.env.RUNFN_E2B_KEY_FILE;
    if (!keyFile) throw new Error("Set RUNFN_E2B_KEY_FILE to the path of the dedicated test key file.");
    const apiKey = await readFile(keyFile, "utf8").then((value) => value.trim(), () => {
      throw new Error("The dedicated E2B test key file could not be read.");
    });
    if (!apiKey) throw new Error("The dedicated E2B test key file is empty.");
    let sdk!: E2BSandbox;
    const run = randomUUID();
    const real = makeAdapter({ apiKey, plan: "hobby" }, connection => (sdk = guardE2BKill(createSdkSandbox(connection), run)));
    live = guardLiveE2B(real, sdk, run);
    expect(live.adapter.limits.maxLifeMs).toBe(60 * 60_000);
    const suite = await runAdapterSuite(live.adapter, { maxLifeMs: LIFE, leaseMs: LIFE });
    if (!suite.ok) console.error("RunFn adapter suite", suite.reasons);
    const refusal = live.refusal();
    if (refusal instanceof RunFnError) {
      throw new Error(`E2B refused a sandbox: ${refusal.code} ${refusal.providerCode ?? ""}. Check the spending and plan limits.`);
    }
    expect(suite.failed).toEqual([]);
  }, LIFE);
});
