import { RunFnError } from "@runfn/core";
import { expect, it, vi } from "vitest";
import { guardLiveE2B, LIFE } from "./live-guard.js";
import { HOUR, setup } from "./fixture.js";

const run = "test-run";
const request = (idempotencyKey: string, maxLifeMs = LIFE) => ({ idempotencyKey, maxLifeMs });

it("admits only two overlapping starts, bounds their timers, and cleans up only labelled machines", async () => {
  const { adapter: real, sdk, add, boxes, count, calls } = setup();
  const unrelated = add("base", { runfnLive: "other-run" }, HOUR);
  const live = guardLiveE2B(real, sdk, run);
  await expect(live.adapter.create(request("too-long", LIFE + 1))).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const starts = await Promise.allSettled(["first", "second", "third"].map(key => live.adapter.create(request(key))));
  expect(starts.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  expect(count("create")).toBe(2);
  for (const { args } of calls.filter(({ method }) => method === "create")) {
    expect(args[1]).toMatchObject({ metadata: { runfnLive: run }, lifecycle: { onTimeout: "kill" } });
    expect((args[1] as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(LIFE);
  }
  await live.adapter.stop(unrelated.id);
  await live.cleanup();
  expect([...boxes.keys()]).toEqual([unrelated.id]);
  expect(calls.at(-1)?.method).toBe("list");
});

it("does not start a queued machine after the first refusal", async () => {
  const { adapter: real, sdk } = setup();
  const create = vi.fn().mockRejectedValue(new RunFnError("PROVIDER_BUSY"));
  const live = guardLiveE2B({ ...real, secrets: real.secrets, create }, sdk, run);
  const results = await Promise.allSettled(["first", "second"].map(key => live.adapter.create(request(key))));
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(create).toHaveBeenCalledTimes(1);
});

it("stops an acknowledged machine that is missing from the list", async () => {
  const { adapter: real, sdk, boxes, state } = setup();
  const live = guardLiveE2B(real, sdk, run);
  const machine = await live.adapter.create(request("unlisted"));
  state.intercept = ({ method }, next) => {
    const result = next();
    return method === "list" ? [] : result;
  };
  await live.cleanup();
  expect(boxes.has(machine.id)).toBe(false);
});

it("stops a machine only visible in the first cleanup poll", async () => {
  let lists = 0;
  const { adapter, sdk, add, boxes } = setup({ intercept: ({ method }, next) => {
    const result = next();
    return method === "list" && ++lists !== 2 ? [] : result;
  } });
  const machine = add("base", { runfnLive: run }, HOUR);
  await guardLiveE2B(adapter, sdk, run).cleanup();
  expect(boxes.has(machine.id)).toBe(false);
});

it("retries a listed machine after the first lookup misses it", async () => {
  let lists = 0;
  const { adapter, sdk, add, boxes } = setup({ intercept: ({ method }, next) => {
    const result = next();
    return method === "list" && ++lists === 3 ? [] : result;
  } });
  const machine = add("base", { runfnLive: run }, HOUR);
  vi.spyOn(sdk, "getInfo").mockResolvedValueOnce(null);
  await guardLiveE2B(adapter, sdk, run).cleanup();
  expect(boxes.has(machine.id)).toBe(false);
});

it("reports only a validated RunFn error for a cleanup failure", async () => {
  const { adapter, sdk, state } = setup();
  const clean = new RunFnError("PROVIDER_BUSY");
  state.intercept = vi.fn().mockImplementationOnce(() => {
    throw Object.assign(new Error("test provider text"), { code: clean.code, requestId: "test-request" });
  }).mockImplementation((_, next) => next());
  const cleanup = guardLiveE2B(adapter, sdk, run).cleanup();
  await expect(cleanup).rejects.toHaveProperty("errors", [clean]);
  await expect(cleanup).rejects.not.toHaveProperty("errors.0.requestId");
});

it.each([
  { staleMs: 1_500, listDelayMs: 0, elapsed: 1_500 },
  { staleMs: Infinity, listDelayMs: 0, elapsed: 10_000 },
  { staleMs: 0, listDelayMs: 20_000, elapsed: 10_000 },
])("checks the final listing after $staleMs ms of staleness and $listDelayMs ms of delay", async ({ staleMs, listDelayMs, elapsed }) => {
  vi.useFakeTimers();
  try {
    const { adapter: real, sdk, count, state } = setup();
    const live = guardLiveE2B(real, sdk, run);
    await live.adapter.create(request("stale-after-stop"));
    let listed: unknown;
    let stoppedAt: number | undefined;
    state.intercept = ({ method }, next) => {
      const result = next();
      if (method === "kill") stoppedAt = Date.now();
      if (method !== "list") return result;
      if (stoppedAt === undefined) {
        listed = result;
        return result;
      }
      if (listDelayMs) return new Promise(resolve => setTimeout(resolve, listDelayMs, result));
      return Date.now() - stoppedAt < staleMs ? listed : result;
    };
    const start = Date.now();
    const cleanup = live.cleanup().then(
      () => ({ elapsed: Date.now() - start }),
      (error: unknown) => ({ elapsed: Date.now() - start, error }),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await cleanup;
    expect(result.elapsed).toBe(elapsed);
    if (elapsed === 10_000) expect(result).toMatchObject({ error: { errors: [{ code: "STOP_FAILED" }] } });
    else expect(result).not.toHaveProperty("error");
    expect(count("kill")).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("recovers an unacknowledged snapshot by exact name and confirms deletion", async () => {
  const { adapter: real, sdk, snapshots, calls, state } = setup();
  const live = guardLiveE2B(real, sdk, run);
  const machine = await live.adapter.create(request("snapshot-source"));
  const name = "runfn-suite-" + "00000000-0000-4000-8000-000000000001";
  const neighbour = { snapshotId: "test-unrelated-snapshot", names: [name + "-unrelated"] };
  snapshots.push(neighbour);
  state.intercept = ({ method }, next) => {
    const result = next();
    if (method === "list") return [];
    if (method === "createSnapshot") throw new TypeError("test connection lost");
    return result;
  };
  await expect(live.adapter.createSnapshot!(machine.id, { name })).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
  expect(snapshots).toHaveLength(2);
  await live.adapter.deleteSnapshot!(neighbour.snapshotId);
  await live.cleanup();
  expect(snapshots).toEqual([neighbour]);
  const deletes = calls.filter(({ method }) => method === "deleteSnapshot");
  expect(deletes.map(({ args }) => args[0])).toEqual([`test-team/${name}:default`]);
  expect(calls.at(-1)?.method).toBe("listSnapshots");
});

it("names an acknowledged snapshot whose listing no longer confirms its name", async () => {
  const { adapter: real, sdk, snapshots, count, state } = setup();
  const live = guardLiveE2B(real, sdk, run);
  const machine = await live.adapter.create(request("snapshot-source"));
  const name = "runfn-suite-00000000-0000-4000-8000-000000000001";
  state.intercept = (call, next) => {
    const result = next();
    if (call.method !== "createSnapshot") return result;
    const item = { snapshotId: "test-team/test-snapshot-id:default", names: [name] };
    snapshots.splice(0, 1, item);
    return item;
  };
  const snapshot = await live.adapter.createSnapshot!(machine.id, { name });
  snapshots.splice(0, 1, { snapshotId: snapshot.id, names: ["different-name"] });
  await live.adapter.deleteSnapshot!(snapshot.id).catch(() => {});
  await expect(live.cleanup()).rejects.toThrow(snapshot.id);
  expect(count("deleteSnapshot")).toBe(0);
});

it.each([false, true])("keeps the snapshot ID when deletion is acknowledged but listing still shows it (explicit: %s)",
  async explicit => {
    const { adapter: real, sdk, snapshots, state } = setup();
    const live = guardLiveE2B(real, sdk, run);
    const machine = await live.adapter.create(request("snapshot-source"));
    const name = "runfn-suite-00000000-0000-4000-8000-000000000001";
    const snapshot = await live.adapter.createSnapshot!(machine.id, { name });
    const item = snapshots[0];
    if (explicit) {
      await live.adapter.deleteSnapshot!(snapshot.id);
      await expect(live.adapter.deleteSnapshot!(snapshot.id)).resolves.toBeUndefined();
      snapshots.push(item);
    }
    state.intercept = ({ method }, next) => {
      const result = next();
      if (method === "deleteSnapshot") snapshots.push(item);
      return result;
    };
    await expect(live.cleanup()).rejects.toThrow(snapshot.id);
  },
);
