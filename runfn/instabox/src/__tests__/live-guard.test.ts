import { RunFnError } from "@runfn/core";
import { expect, it, vi } from "vitest";
import { failure, machineId, request, setup } from "./fixture.js";
import { guardLiveInstabox, MAX_LIFE_MS } from "./live-guard.js";

const run = "test-run";

it.each(["creating", "error", "failed", "stopped"])("cleans up an owned machine in the %s state", async state => {
  let cleanup = false;
  const { adapter, calls, connection } = setup(async ({ method, url }, next) => {
    const response = await next();
    if (!cleanup || method !== "GET" || url.pathname !== "/v1/machines/" + machineId || !response.ok) return response;
    return Response.json({ ...await response.json(), state });
  });
  const live = guardLiveInstabox(adapter, run, connection);
  await live.adapter.create(request);
  cleanup = true;
  await live.cleanup();
  expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

it("stops a known run machine omitted from the list", async () => {
  const { adapter, calls, connection } = setup();
  const live = guardLiveInstabox({ ...adapter, list: async () => [] }, run, connection);
  await live.adapter.create(request);
  await live.cleanup();
  expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

it.each([[503, false], [404, false], [404, true]] as const)("retries detail %s (omitted from listing: %s)", async (status, omitted) => {
  vi.useFakeTimers();
  try {
    let failDetail = false;
    const { adapter, calls, connection } = setup(async ({ method, url }, next) => {
      if (!failDetail || method !== "GET" || !url.pathname.endsWith(machineId)) return next();
      failDetail = false;
      return status === 404 ? failure(404, "not_found") : failure(503, "host_unavailable");
    });
    const live = guardLiveInstabox(omitted ? { ...adapter, list: async () => [] } : adapter, run, connection);
    await live.adapter.create(request);
    failDetail = true;
    const result = live.cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    expect(await result).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("awaits a deletion that is still running when the cleanup deadline passes", async () => {
  vi.useFakeTimers();
  try {
    let delayOwnership = false;
    let deleteFinished = false;
    const { adapter, calls, connection } = setup(async ({ method, url }, next) => {
      if (delayOwnership && method === "GET" && url.pathname.endsWith(machineId)) {
        delayOwnership = false;
        await new Promise(resolve => setTimeout(resolve, 44_500));
      }
      if (method === "DELETE") {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        deleteFinished = true;
      }
      return next();
    });
    const live = guardLiveInstabox(adapter, run, connection);
    await live.adapter.create(request);
    delayOwnership = true;
    let cleanupFinished = false;
    const result = live.cleanup().catch(error => error).finally(() => { cleanupFinished = true; });
    await vi.advanceTimersByTimeAsync(45_001);
    const finishedAtDeadline = cleanupFinished;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(finishedAtDeadline).toBe(false);
    expect(deleteFinished).toBe(true);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    expect(await result).toMatchObject({ errors: [{ code: "STOP_FAILED" }] });
    expect(await adapter.get(machineId)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("starts deletion immediately and confirms absence when the list clears after 20 seconds", async () => {
  vi.useFakeTimers();
  try {
    const { adapter, calls, connection } = setup();
    let beforeDeletion: Awaited<ReturnType<typeof adapter.list>> | undefined;
    const began = Date.now();
    const list: typeof adapter.list = filter => beforeDeletion && Date.now() < began + 20_000
      ? Promise.resolve(beforeDeletion) : adapter.list(filter);
    const live = guardLiveInstabox({ ...adapter, list }, run, connection);
    await live.adapter.create(request);
    beforeDeletion = await adapter.list({ runfnLive: run });
    const result = live.cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("stops an owned machine first seen in the final list and checks it by ID", async () => {
  const { adapter, calls, connection } = setup();
  await adapter.create({ ...request, metadata: { runfnLive: run } });
  let listings = 0;
  const list: typeof adapter.list = filter => ++listings === 1 ? Promise.resolve([]) : adapter.list(filter);
  const live = guardLiveInstabox({ ...adapter, list }, run, connection);
  await live.cleanup();
  const deleted = calls.findIndex(({ method }) => method === "DELETE");
  expect(deleted).not.toBe(-1);
  expect(calls.slice(deleted + 1).some(({ method, url }) => method === "GET" && url.pathname.endsWith(machineId))).toBe(true);
});

it("keeps an unacknowledged create open after a repeated stop of an older machine", async () => {
  let alreadyDeleted = false;
  const { adapter, connection } = setup(({ method, url }, next) =>
    alreadyDeleted && method === "GET" && url.pathname === "/v1/machines/" + machineId
      ? Response.json({ id: machineId, metadata: { runfnLive: run }, state: "deleted" }) : next());
  const real: typeof adapter = {
    ...adapter,
    async create(input) {
      if (input.idempotencyKey !== request.idempotencyKey) throw new RunFnError("RESULT_UNKNOWN");
      return adapter.create(input);
    },
  };
  const live = guardLiveInstabox(real, run, connection);
  const first = await live.adapter.create(request);
  await live.adapter.stop(first.id);
  alreadyDeleted = true;
  await expect(live.adapter.create({ ...request, idempotencyKey: "test-second" }))
    .rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
  await live.adapter.stop(first.id);
  vi.useFakeTimers();
  try {
    const outcome = live.cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await outcome).toMatchObject({ errors: [{ code: "RESULT_UNKNOWN" }] });
  } finally {
    vi.useRealTimers();
  }
});

it.each(["still present", "read failure"])("checks a previously stopped machine omitted from the list by ID (%s)", async outcome => {
  vi.useFakeTimers();
  try {
    let verify = false;
    let reads = 0;
    const { adapter, connection } = setup(({ method, url }, next) => {
      if (!verify || method !== "GET" || url.pathname !== "/v1/machines/" + machineId) return next();
      reads++;
      if (outcome === "read failure") return failure(503, "host_unavailable");
      return Response.json({ id: machineId, metadata: { runfnLive: run }, state: "running" });
    });
    const live = guardLiveInstabox(adapter, run, connection);
    const first = await live.adapter.create(request);
    await live.adapter.stop(first.id);
    verify = true;
    const cleanup = live.cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await cleanup).toMatchObject({ errors: [{ code: "STOP_FAILED" }] });
    expect(reads).toBeGreaterThan(1);
  } finally {
    vi.useRealTimers();
  }
});

it("accepts a direct missing result when the run's active machine is already gone", async () => {
  const { adapter, calls, connection } = setup();
  const live = guardLiveInstabox(adapter, run, connection);
  const machine = await live.adapter.create(request);
  await adapter.stop(machine.id);
  await expect(live.adapter.stop(machine.id)).resolves.toBeUndefined();
  expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

it.each(["once", "every time"])("still stops a known machine when the run listing fails %s", async failures => {
  let listReads = 0;
  let cleaning = false;
  const { adapter, calls, connection } = setup(({ url }, next) => {
    if (cleaning && url.pathname === "/v1/machines" && (++listReads === 1 || failures === "every time")) {
      return failure(503, "host_unavailable");
    }
    return next();
  });
  const live = guardLiveInstabox(adapter, run, connection);
  const machine = await live.adapter.create(request);
  cleaning = true;
  vi.useFakeTimers();
  try {
    const result = live.cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(failures === "once" ? 250 : 45_000);
    if (failures === "once") expect(await result).toBeUndefined();
    else expect(await result).toMatchObject({
      message: expect.stringContaining("The machine list could not be read."), errors: [{ code: "STOP_FAILED" }],
    });
    expect(await adapter.get(machine.id)).toBeNull();
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("does not delete a foreign machine mislabelled in the list", async () => {
  const { adapter, calls, connection } = setup();
  const [foreign] = await adapter.list({ team: "other" });
  const list = async () => [{ ...foreign, metadata: { runfnLive: run } }];
  vi.useFakeTimers();
  try {
    const cleanup = guardLiveInstabox({ ...adapter, list }, run, connection).cleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await cleanup).toMatchObject({
      message: expect.stringContaining("The machine was still listed at the end of cleanup."), errors: [{ code: "STOP_FAILED" }],
    });
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("admits one overlapping start with Vault off and verifies only its labelled machine is gone", async () => {
  const { adapter, calls, connection } = setup();
  const live = guardLiveInstabox(adapter, run, connection);
  await expect(live.adapter.create({ ...request, maxLifeMs: MAX_LIFE_MS + 1 }))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  const results = await Promise.allSettled([
    live.adapter.create(request), live.adapter.create({ ...request, idempotencyKey: "test-second" }),
  ]);
  expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  const posts = calls.filter(({ method }) => method === "POST");
  expect(posts).toHaveLength(1);
  const input = JSON.parse(String(posts[0].init.body));
  expect(input).toMatchObject({ vault: false, metadata: { runfnLive: run } });
  expect(input.deleteAfterSeconds).toBeLessThanOrEqual(300);
  const unrelated = await adapter.list({ team: "other" });
  await live.adapter.stop(unrelated[0].id);
  await live.cleanup();
  const deleted = calls.findIndex(({ method }) => method === "DELETE");
  expect(calls.slice(deleted + 1).some(({ url }) => url.pathname === "/v1/machines")).toBe(true);
  expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  expect(await adapter.list({ team: "other" })).toEqual(unrelated);
});

it("does not place the second queued request after a provider refusal", async () => {
  const { adapter, calls, connection } = setup(({ method }, next) => method === "POST" ? failure(503, "no_capacity") : next());
  const live = guardLiveInstabox(adapter, run, connection);
  const results = await Promise.allSettled([
    live.adapter.create(request), live.adapter.create({ ...request, idempotencyKey: "test-second" }),
  ]);
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  await live.cleanup();
});
