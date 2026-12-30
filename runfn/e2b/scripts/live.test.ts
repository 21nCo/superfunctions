import { expect, it, vi } from "vitest";
import { E2BResponseError } from "../src/sdk.js";
import { guardLiveE2B, LIFE, LIVE_LABEL } from "../src/__tests__/live-guard.js";
import { MINUTE, setup } from "../src/__tests__/fixture.js";
import { livePoints } from "./points.js";
import { MAX_STARTS, PAUSE_LIFE, runPoints, type Point } from "./run.js";

const request = (maxLifeMs: number) => ({ idempotencyKey: "test-operation", maxLifeMs, leaseMs: LIFE });

it("bounds the optional guard lifetime before requesting an allocation", async () => {
  const { adapter, sdk, calls, last } = setup();
  await expect(guardLiveE2B(adapter, sdk, "test-default").adapter.create(request(LIFE + 1)))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(() => guardLiveE2B(adapter, sdk, "test-over", 75 * MINUTE + 1)).toThrow(/Invalid RunFn input/);
  const live = guardLiveE2B(adapter, sdk, "test-pause", 75 * MINUTE);
  await expect(live.adapter.create(request(75 * MINUTE + 1))).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(calls).toEqual([]);
  const machine = await live.adapter.create(request(PAUSE_LIFE));
  expect(machine.leaseMs).toBe(LIFE);
  expect(last("create")[1]).toMatchObject({ timeoutMs: LIFE, metadata: { [LIVE_LABEL]: "test-pause" } });
  await live.cleanup({ verifyRun: true });
});

function example(name: string): Point {
  return {
    name, maxLifeMs: MINUTE,
    async execute({ start }) {
      await start(MINUTE);
      return "done";
    },
  };
}

function runner(provider: ReturnType<typeof setup>, signal = new AbortController().signal) {
  return { open: () => provider, plan: "pro" as const, signal, log: vi.fn() };
}

it.each([1_500, Infinity])("gates the second start on read-back after %s ms of list staleness", async staleMs => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const unrelated = provider.add("base", { [LIVE_LABEL]: "test-unrelated" }, MINUTE);
    const otherSnapshot = { snapshotId: "test-unrelated-snapshot", names: ["test-unrelated"] };
    provider.snapshots.push(otherSnapshot);
    let firstList: unknown;
    let firstStoppedAt: number | undefined;
    provider.state.intercept = ({ method }, next) => {
      if (method === "kill" && firstStoppedAt === undefined) firstStoppedAt = Date.now();
      const value = next();
      if (method !== "list" || provider.count("create") !== 1) return value;
      if (firstStoppedAt === undefined) {
        firstList = value;
        return value;
      }
      return Date.now() - firstStoppedAt < staleMs ? firstList : value;
    };
    const result = runPoints([example("first"), example("second")], runner(provider)).catch(error => error);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(provider.count("create")).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    if (staleMs === Infinity) {
      await expect(result).resolves.toMatchObject({ message: expect.stringContaining("Open machine IDs: test-box-2.") });
      expect(provider.count("create")).toBe(1);
    } else {
      await expect(result).resolves.toBeUndefined();
      expect(provider.count("create")).toBe(2);
    }
    expect([...provider.boxes.keys()]).toEqual([unrelated.id]);
    expect(provider.snapshots).toEqual([otherSnapshot]);
  } finally {
    vi.useRealTimers();
  }
});

it("stops at eight allocations across separate guard instances", async () => {
  const provider = setup();
  const cases = Array.from({ length: MAX_STARTS + 1 }, (_, index) => example(`test-point-${index}`));
  await expect(runPoints(cases, runner(provider))).rejects.toThrow("Machine start limit reached.");
  const creates = provider.calls.filter(call => call.method === "create");
  expect(creates).toHaveLength(MAX_STARTS);
  const labels = creates.map(({ args }) => (args[1] as { metadata: Record<string, string> }).metadata[LIVE_LABEL]);
  expect(new Set(labels).size).toBe(MAX_STARTS);
  expect(provider.boxes.size).toBe(0);
});

it("never submits a second create after a definite refusal", async () => {
  const provider = setup({ intercept({ method }, next) {
    if (method === "create") throw new E2BResponseError(402);
    return next();
  } });
  await expect(runPoints([example("first"), example("second")], runner(provider)))
    .rejects.toMatchObject({ code: "PROVIDER_BUSY" });
  expect(provider.count("create")).toBe(1);
  expect(provider.count("listSnapshots")).toBe(1);
});

it("cleans up the child allocation when interrupted before it sends its ID", async () => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const controller = new AbortController();
    const child: Point = {
      ...example("child"),
      async execute({ run, runChild }) {
        await runChild(async () => {
          setTimeout(() => provider.add("base", { [LIVE_LABEL]: run }, MINUTE), 500);
          controller.abort(new Error("test interruption"));
          controller.signal.throwIfAborted();
        });
        return "done";
      },
    };
    const result = runPoints([child, example("second")], runner(provider, controller.signal)).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ message: "test interruption" });
    expect(provider.boxes.size).toBe(0);
    expect(provider.count("kill")).toBe(1);
    expect(provider.count("create")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["hobby", "pro", "refused"] as const)("cleans up the real pause point on plan outcome %s", async outcome => {
  const provider = setup({ intercept({ method }, next) {
    if (method === "pause" && outcome === "refused") throw new E2BResponseError(403, undefined, "test-plan-restricted");
    return next();
  } });
  const options = { ...runner(provider), plan: outcome === "hobby" ? "hobby" as const : "pro" as const };
  const pause = livePoints("test-api-key", "test-entry", "test-key-file").filter(point => point.needsPro);
  await runPoints(pause, options);
  expect(provider.count("create")).toBe(outcome === "hobby" ? 0 : 1);
  expect(provider.count("connect")).toBe(outcome === "pro" ? 1 : 0);
  expect(provider.count("kill")).toBe(outcome === "hobby" ? 0 : 1);
  expect(provider.boxes.size).toBe(0);
  if (outcome === "refused") expect(options.log).toHaveBeenCalledWith(expect.stringContaining("account refused"));
});
