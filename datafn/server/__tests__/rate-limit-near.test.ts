import { setImmediate } from "node:timers/promises";
import { createMemoryAtomicKVStore } from "@superfunctions/db/adapters/memory";
import { describe, expect, it } from "vitest";
import type { DatafnSchema, RateLimitConfig } from "../src/core-types.js";
import type { DataFnEvent } from "../src/events.js";
import { createDatafnServer } from "../src/server.js";

const schema: DatafnSchema = {
  resources: [{ name: "tasks", version: 1, fields: [{ name: "title", type: "string", required: true }] }],
  relations: [],
};

const stores = { strict: "atomicKv", "best-effort": "kv", local: undefined } as const;

async function setup(
  rateLimit: Partial<RateLimitConfig> = {},
  receive: (event: DataFnEvent) => void = () => {},
  counterStore = createMemoryAtomicKVStore(),
) {
  const events: DataFnEvent[] = [];
  const store = stores[rateLimit.mode ?? "local"];
  const server = await createDatafnServer({
    allowUnknownResources: true,
    schema,
    authorize: () => true,
    stores: store && { [store]: counterStore },
    rateLimit: {
      enabled: true,
      maxRequests: 10,
      // Long enough that no test meets the end of an epoch-aligned window.
      windowSeconds: 1_000_000_000,
      keyExtractor: () => "marked-user@example.test|192.0.2.7",
      ...rateLimit,
    },
    observability: {
      events: (event) => {
        events.push(event);
        receive(event);
      },
    },
  });
  const request = async (id: number) => {
    const response = await server.router.handle(new Request("http://localhost/datafn/status", {
      headers: { "x-request-id": `request-${id}`, "x-forwarded-for": "192.0.2.7" },
    }));
    return response.status;
  };
  const send = async (requests: number) => {
    const statuses: number[] = [];
    for (let id = 1; id <= requests; id += 1) statuses.push(await request(id));
    await server.close();
    return statuses;
  };
  return { events, request, send, close: () => server.close() };
}

const allowedThenLimited = [...Array.from({ length: 10 }, () => 200), 429, 429];

function delayedCrossingStore() {
  const memory = createMemoryAtomicKVStore();
  let charged!: () => void;
  const crossingCharged = new Promise<void>((resolve) => { charged = resolve; });
  let release!: () => void;
  const crossingReply = new Promise<void>((resolve) => { release = resolve; });
  let burstCharged!: () => void;
  const burst = new Promise<void>((resolve) => { burstCharged = resolve; });
  const store = {
    ...memory,
    async incr(input: Parameters<typeof memory.incr>[0]) {
      const result = await memory.incr(input);
      if (result.value === 8) {
        charged();
        await crossingReply;
      }
      if (result.value === 12) burstCharged();
      return result;
    },
  };
  return { store, crossingCharged, burst, release };
}

describe("datafn.rate_limit_near", () => {
  it.each(["strict", "best-effort", "local"] as const)("arrives once, before the first refusal (%s)", async (mode) => {
    const { events, send } = await setup({ mode });
    expect(await send(12)).toEqual(allowedThenLimited);
    expect(events.map(({ type }) => type)).toEqual([
      "datafn.rate_limit_near",
      "datafn.rate_limited",
      "datafn.rate_limited",
    ]);
    expect(events[0]).toEqual({
      domain: "datafn",
      type: "datafn.rate_limit_near",
      severity: "warn",
      component: "datafn",
      requestId: "request-8",
      outcome: "allowed",
      metadata: { action: "status", limit: 10, count: 8, windowMs: 1_000_000_000_000 },
    });
    expect(JSON.stringify(events[0])).not.toMatch(/marked|192\.0\.2|example\.test/);
  });

  it("arrives before concurrent refusals when the atomic store delays the crossing reply", async () => {
    const { store, crossingCharged, burst, release } = delayedCrossingStore();
    const { events, request, close } = await setup({ mode: "strict" }, undefined, store);
    try {
      for (let id = 1; id <= 7; id += 1) expect(await request(id)).toBe(200);
      const crossing = request(8);
      await crossingCharged;
      const later = Promise.all([9, 10, 11, 12].map(request));
      await burst;
      await setImmediate();
      expect(events).toEqual([]);
      release();
      expect(await crossing).toBe(200);
      expect(await later).toEqual([200, 200, 429, 429]);
      expect(events.map(({ type }) => type)).toEqual([
        "datafn.rate_limit_near",
        "datafn.rate_limited",
        "datafn.rate_limited",
      ]);
      expect(events[0].requestId).toBe("request-8");
    } finally {
      release();
      await close();
    }
  });

  it("starts one warning on the crossing server even when a peer refuses first", async () => {
    const { store, crossingCharged, release } = delayedCrossingStore();
    const crossingServer = await setup({ mode: "strict" }, undefined, store);
    const peer = await setup({ mode: "strict" }, undefined, store);
    try {
      for (let id = 1; id <= 7; id += 1) expect(await peer.request(id)).toBe(200);
      const crossing = crossingServer.request(8);
      await crossingCharged;
      expect(await Promise.all([9, 10, 11, 12].map(peer.request))).toEqual([200, 200, 429, 429]);
      expect(crossingServer.events).toEqual([]);
      expect(peer.events.map(({ type }) => type)).toEqual(["datafn.rate_limited", "datafn.rate_limited"]);
      release();
      expect(await crossing).toBe(200);
      expect(crossingServer.events.map(({ type, requestId }) => ({ type, requestId }))).toEqual([
        { type: "datafn.rate_limit_near", requestId: "request-8" },
      ]);
    } finally {
      release();
      await Promise.all([crossingServer.close(), peer.close()]);
    }
  });

  it("follows the configured ratio", async () => {
    const { events, send } = await setup({ nearLimit: { ratio: 0.5 } });
    await send(6);
    expect(events.map(({ requestId }) => requestId)).toEqual(["request-5"]);
  });

  it("is not sent with nearLimit: false", async () => {
    const { events, send } = await setup({ nearLimit: false });
    expect(await send(12)).toEqual(allowedThenLimited);
    expect(events.map(({ type }) => type)).toEqual(["datafn.rate_limited", "datafn.rate_limited"]);
  });

  it("does not change an answer when the receiver throws", async () => {
    const { send } = await setup({}, () => {
      throw new Error("receiver offline");
    });
    expect(await send(12)).toEqual(allowedThenLimited);
  });
});
