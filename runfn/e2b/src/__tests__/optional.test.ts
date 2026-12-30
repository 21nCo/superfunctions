import { runfn } from "@runfn/core";
import { GuestUnresponsiveError, ServiceBusyError } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { E2BResponseError } from "../sdk.js";
import { HOUR, MINUTE, setup, trafficToken } from "./fixture.js";

const provider = "e2b";
const lifetime = { provider, maxLifeMs: 6 * HOUR, leaseMs: 5 * MINUTE };
const request = { idempotencyKey: "test-create", maxLifeMs: 6 * HOUR, leaseMs: 5 * MINUTE };
const mutations = ["setPausedRetention", "pause", "connect", "setTimeout", "kill"];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => vi.useRealTimers());

describe("snapshots", () => {
  it("lists all pages by the start of the name", async () => {
    const { adapter } = setup();
    const run = runfn({ providers: [adapter] });
    const machine = await run.machines.create(lifetime);
    const first = await machine.snapshots.create({ name: "test-suite-one" });
    const other = await machine.snapshots.create({ name: "other-test" });
    const second = await machine.snapshots.create({ name: "test-suite-two" });
    await machine.stop();
    expect(first.contents).toBe("filesystem-and-memory");
    expect(await run.snapshots.list({ provider, prefix: "test-suite-" })).toEqual([first, second]);
    expect(await run.snapshots.list({ provider })).toEqual([first, other, second]);
  });

  it("starts a machine from a snapshot with its own lease and life limit", async () => {
    const { adapter, last } = setup();
    const source = await adapter.create(request);
    const snapshot = await adapter.createSnapshot!(source.id, { name: "test-image" });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const restored = await adapter.create({
      idempotencyKey: "test-restore", snapshot: snapshot.id, maxLifeMs: HOUR, leaseMs: 2 * MINUTE,
    });
    expect(last("create")).toEqual([snapshot.id, expect.objectContaining({ timeoutMs: 2 * MINUTE })]);
    expect(restored.id).not.toBe(source.id);
    expect(restored).toMatchObject({ expiresAt: Date.now() + HOUR, leaseExpiresAt: Date.now() + 2 * MINUTE });
  });

  it("answers NOT_FOUND for a deleted snapshot, an unknown one and a template", async () => {
    const { adapter, count } = setup();
    const { id } = await adapter.create(request);
    const snapshot = await adapter.createSnapshot!(id, { name: "test-image" });
    await adapter.deleteSnapshot!(snapshot.id);
    for (const missing of [snapshot.id, "test-unknown", "base"]) {
      await expect(adapter.deleteSnapshot!(missing)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(adapter.create({ ...request, idempotencyKey: "test-missing", snapshot: missing }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(count("deleteSnapshot")).toBe(1);
    expect(count("create")).toBe(1);
  });

  it("recovers a restored sandbox after its snapshot has been deleted", async () => {
    const { adapter, connect, count } = setup();
    const { id } = await adapter.create(request);
    const snapshot = await adapter.createSnapshot!(id, { name: "test-image" });
    const input = { ...request, idempotencyKey: "test-restore", snapshot: snapshot.id };
    const restored = await adapter.create(input);
    await adapter.deleteSnapshot!(snapshot.id);
    await expect(connect().create(input)).resolves.toEqual(restored);
    expect(count("create")).toBe(2);
  });

  it("reports a lost answer as unknown and refuses a name E2B would change", async () => {
    const { adapter, count, state } = setup();
    const { id } = await adapter.create(request);
    await expect(adapter.createSnapshot!(id, { name: "test:tag" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    state.intercept = (call, next) => {
      if (call.method === "createSnapshot") throw new TypeError("test connection lost");
      return next();
    };
    await expect(adapter.createSnapshot!(id, { name: "test-image" })).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", mayHaveRun: true,
    });
    expect(count("createSnapshot")).toBe(1);
  });
});

describe("pause and resume", () => {
  it("reports the refusal when a paused machine keeps only the minimum retention", async () => {
    const { adapter, boxes, count, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    state.intercept = ({ method }, next) => {
      if (method === "setPausedRetention" && count(method) === 2) throw new E2BResponseError(429);
      return next();
    };
    await expect(adapter.pause!(id, expiresAt)).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
    expect(boxes.get(id)?.state).toBe("paused");
    expect(boxes.get(id)?.pausedExpiresAt).toBe(Date.now() + HOUR);
  });
  it("reads a paused machine until the provider's paused expiry", async () => {
    const { adapter, boxes, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    await adapter.pause!(id, expiresAt);
    const box = boxes.get(id)!;
    state.includeExpiredPaused = true;
    vi.setSystemTime(box.endAt + 1);
    await expect(adapter.get(id)).resolves.toMatchObject({ id, state: "paused", expiresAt });
    await expect(adapter.list()).resolves.toEqual([expect.objectContaining({ id, state: "paused" })]);
    vi.setSystemTime(box.pausedExpiresAt! + 1);
    await expect(adapter.get(id)).resolves.toBeNull();
    await expect(adapter.list()).resolves.toEqual([]);
    expect(boxes.get(id)).toBe(box);
  });

  it("keeps the machine paused past the minimum and resumes within the original deadline", async () => {
    const { adapter, boxes, calls, last } = setup();
    const run = runfn({ providers: [adapter] });
    const machine = await run.machines.create(lifetime);
    const deadline = machine.expiresAt;
    await machine.pause();
    const box = boxes.get(machine.id)!;
    expect(box.pausedExpiresAt).toBeGreaterThan(Date.now() + 5 * HOUR);
    expect(box.pausedExpiresAt).toBeLessThan(deadline);
    expect(last("pause")[1]).toMatchObject({ mode: "full", strict: true });
    // The bounded retention is in place before the sandbox can stay paused.
    expect(calls.findIndex(({ method }) => method === "setPausedRetention"))
      .toBeLessThan(calls.findIndex(({ method }) => method === "pause"));

    await vi.advanceTimersByTimeAsync(3 * HOUR);
    await machine.resume();
    expect(machine.expiresAt).toBe(deadline);
    expect(last("connect")[1]).toMatchObject({ timeoutMs: 5 * MINUTE });
    expect(box).toMatchObject({ state: "running", pausedRetentionMs: HOUR });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(box.endAt).toBeGreaterThan(Date.now() + 2 * MINUTE);
    await machine.stop();
  });

  it("never renews a resumed machine into its paused retention", async () => {
    const { adapter, boxes } = setup();
    const { id, expiresAt } = await adapter.create({ ...request, maxLifeMs: 2 * HOUR });
    await adapter.pause!(id, expiresAt);
    await adapter.resume!(id, expiresAt);
    await adapter.renew!(id, expiresAt);
    const box = boxes.get(id)!;
    expect(box.endAt + box.pausedRetentionMs!).toBeLessThan(expiresAt);
  });

  it("refuses without a change when the minimum retention does not fit", async () => {
    const { adapter, calls } = setup();
    const short = await adapter.create({ ...request, maxLifeMs: HOUR });
    await expect(adapter.pause!(short.id, short.expiresAt)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(calls.filter(({ method }) => mutations.includes(method))).toEqual([]);

    const long = await adapter.create({ ...request, idempotencyKey: "test-long", maxLifeMs: 3 * HOUR });
    await adapter.pause!(long.id, long.expiresAt);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    const before = calls.length;
    await expect(adapter.resume!(long.id, long.expiresAt)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(calls.slice(before).filter(({ method }) => mutations.includes(method))).toEqual([]);
  });

  it.each([
    ["endAt", (box: { endAt: number }) => { box.endAt += 6 * HOUR; }],
    ["killOnTimeout", (box: { killOnTimeout: boolean }) => { box.killOnTimeout = false; }],
    ["autoResume", (box: { autoResume: boolean }) => { box.autoResume = true; }],
  ] as const)("stops a resumed machine with an unsafe %s", async (_field, change) => {
    const { adapter, boxes, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    await adapter.pause!(id, expiresAt);
    state.intercept = (call, next) => {
      const result = next();
      if (call.method === "connect") change(boxes.get(id)!);
      return result;
    };
    await expect(adapter.resume!(id, expiresAt)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(boxes.has(id)).toBe(false);
  });

  it.each([
    ["pause", new ServiceBusyError("test busy"), "PROVIDER_BUSY"],
    ["pause", new TypeError("test connection lost"), "RESULT_UNKNOWN"],
    ["connect", new GuestUnresponsiveError("test unresponsive"), "UNSUPPORTED"],
    ["connect", new E2BResponseError(409, undefined, GuestUnresponsiveError.code), "UNSUPPORTED"],
    ["connect", new TypeError("test connection lost"), "RESULT_UNKNOWN"],
  ])("sends %s once and reports its failure (%#)", async (method, error, code) => {
    const { adapter, count, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    if (method === "connect") await adapter.pause!(id, expiresAt);
    state.intercept = (call, next) => {
      if (call.method === method) throw error;
      return next();
    };
    const change = method === "pause" ? adapter.pause!(id, expiresAt) : adapter.resume!(id, expiresAt);
    await expect(change).rejects.toMatchObject({ code });
    expect(count(method)).toBe(1);
  });

  it.each([undefined, 2 * HOUR])("restores the running retention after a pause refusal with %s", async retention => {
    const { adapter, boxes, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    boxes.get(id)!.pausedRetentionMs = retention;
    state.intercept = ({ method }, next) => {
      if (method === "pause") throw new ServiceBusyError("test busy");
      return next();
    };
    await expect(adapter.pause!(id, expiresAt)).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
    expect(boxes.get(id)?.pausedRetentionMs).toBe(retention);
    await expect(adapter.renew!(id, expiresAt)).resolves.toBeLessThanOrEqual(expiresAt);
  });

  it("leaves a bounded retention if a refused pause finds a sandbox paused elsewhere", async () => {
    const { adapter, boxes, state, count } = setup();
    const { id, expiresAt } = await adapter.create(request);
    const box = boxes.get(id)!;
    state.intercept = ({ method }, next) => {
      if (method !== "pause") return next();
      box.state = "paused";
      box.pausedExpiresAt = Date.now() + box.pausedRetentionMs!;
      throw new ServiceBusyError("test busy");
    };
    await expect(adapter.pause!(id, expiresAt)).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
    expect(count("setPausedRetention")).toBe(1);
    expect(box.pausedExpiresAt).toBe(Date.now() + HOUR);
    await expect(adapter.get(id)).resolves.toMatchObject({ state: "paused" });
  });

  it("restores bounded retention if readback after a rollback finds the sandbox paused", async () => {
    const { adapter, boxes, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    const box = boxes.get(id)!;
    state.intercept = ({ method, args }, next) => {
      if (method === "pause") throw new ServiceBusyError("test busy");
      if (method === "setPausedRetention" && args[1] === null) box.state = "paused";
      return next();
    };
    await expect(adapter.pause!(id, expiresAt)).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
    expect(box.pausedExpiresAt).toBe(Date.now() + HOUR);
    await expect(adapter.get(id)).resolves.toMatchObject({ state: "paused" });
  });

  it("does not offer pause on the plan whose whole life is the minimum retention", async () => {
    const { adapter } = setup({ options: { plan: "hobby" } });
    expect(adapter.pause).toBeUndefined();
    expect(adapter.resume).toBeUndefined();
    const run = runfn({ providers: [adapter] });
    const machine = await run.machines.create({ provider, maxLifeMs: HOUR });
    await expect(machine.pause()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await machine.stop();
  });
});

describe("ports", () => {
  it("supplies the sandbox traffic token apart from a private address", async () => {
    const { adapter, connections } = setup();
    const { id } = await adapter.create(request);
    const reply = await adapter.portUrl!(id, 3000, {});
    expect(reply).toEqual({
      url: `https://3000-${id}.e2b.example.test`, public: false,
      headers: { "e2b-traffic-access-token": trafficToken },
    });
    expect(reply.url).not.toContain(trafficToken);
    expect(JSON.stringify(reply)).not.toContain(connections[0].apiKey);
  });

  it("refuses a public address, a missing token and the control port", async () => {
    const { adapter, connect } = setup();
    const { id } = await adapter.create(request);
    await expect(adapter.portUrl!(id, 3000, { public: true })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(connect().portUrl!(id, 3000, {})).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(adapter.portUrl!(id, 49983, {})).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
