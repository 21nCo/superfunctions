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
) {
  const events: DataFnEvent[] = [];
  const store = stores[rateLimit.mode ?? "local"];
  const server = await createDatafnServer({
    allowUnknownResources: true,
    schema,
    authorize: () => true,
    stores: store && { [store]: createMemoryAtomicKVStore() },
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
  const send = async (requests: number) => {
    const statuses: number[] = [];
    for (let request = 1; request <= requests; request += 1) {
      const response = await server.router.handle(new Request("http://localhost/datafn/status", {
        headers: { "x-request-id": `request-${request}`, "x-forwarded-for": "192.0.2.7" },
      }));
      statuses.push(response.status);
    }
    await server.close();
    return statuses;
  };
  return { events, send };
}

const allowedThenLimited = [...Array.from({ length: 10 }, () => 200), 429, 429];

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
