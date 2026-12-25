/**
 * DATA-216: only the proxy waits for a proxied read refused with a rate limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnExtfnAuthority, createDatafnExtfnProxyClient } from "../src/index.js";

const schema = {
  resources: [
    { name: "clip", version: 1, fields: [{ name: "title", type: "string", required: false }] },
  ],
} as const;

const refusal = {
  ok: false,
  error: {
    code: "RATE_LIMITED",
    message: "Too many requests",
    details: { path: "$", retryAfterMs: 60_000 },
  },
};
const page = { ok: true, result: { data: [{ id: "clip:1", title: "First clip" }], nextCursor: null } };

/** A background whose server refuses the first query, and a popup client using it. */
function setup() {
  const query = vi.fn(async (): Promise<unknown> => page).mockResolvedValueOnce(refusal);
  const unused = async () => ({ ok: true, result: {} });
  const authority = createDatafnExtfnAuthority({
    schema,
    clientId: "authority:demo",
    namespace: "tenant:demo",
    sync: {
      // The background ignores this setting; the proxy has its own.
      readRateLimitRetry: { maxRetries: 3 },
      remoteAdapter: {
        query, mutation: unused, transact: unused, seed: unused,
        clone: unused, pull: unused, push: unused, reconcile: unused,
      },
    },
  });
  const proxy = createDatafnExtfnProxyClient(
    { schema, clientId: "popup:demo", namespace: "tenant:demo" },
    { bridge: authority.createBridge("popup:demo"), address: { context: "popup" } },
  );
  return { authority, proxy, query };
}

describe("rate-limited reads through the extension", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps a proxied first read loading for the whole wait and then has data", async () => {
    const { proxy, query } = setup();
    const signal = proxy.table("clip").signal({});
    const errors: unknown[] = [];
    signal.subscribe(() => {
      if (signal.error) errors.push(signal.error);
    });

    // Past the 30 s after which the proxy gives up on an unanswered request.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(query).toHaveBeenCalledTimes(1);
    expect(signal.loading).toBe(true);
    expect(signal.error).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(signal.loading).toBe(false);
    expect(signal.get()).toEqual([{ id: "clip:1", title: "First clip" }]);
    expect(errors).toEqual([]);
  });

  it.each([
    ["the background client", (authority: any) => authority.client],
    ["the client given to its subscribers", (authority: any) => {
      let current: any;
      authority.client.subscribeClient((client: unknown) => { current = client; });
      return current;
    }],
  ])("keeps the wait in the proxy after %s switches context with new sync settings", async (_name, clientOf) => {
    const { authority, proxy, query } = setup();
    await clientOf(authority).switchContext({ sync: { ...authority.options.sync } });
    const signal = proxy.table("clip").signal({});
    signal.subscribe(() => {});

    await vi.advanceTimersByTimeAsync(59_999);
    expect(query).toHaveBeenCalledTimes(1);
    expect(signal.error).toBeNull();
    expect(signal.loading).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(signal.get()).toEqual([{ id: "clip:1", title: "First clip" }]);
  });

  it("registers a callback given to the background client's subscribeClient once", async () => {
    const { authority } = setup();
    const switchContext = () =>
      authority.client.switchContext({ sync: { ...authority.options.sync } as any });
    const callback = vi.fn();
    const unsubscribe = authority.client.subscribeClient(callback);
    authority.client.subscribeClient(callback);
    callback.mockClear();

    await switchContext();
    expect(callback).toHaveBeenCalledTimes(1);

    unsubscribe();
    await switchContext();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more once the proxy signal is disposed during the wait", async () => {
    const { proxy, query } = setup();
    const signal = proxy.table("clip").signal({});
    signal.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(500);
    signal.dispose();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("reports a refusal of the background's own read at once with its wait time", async () => {
    const { authority, query } = setup();
    await expect(authority.client.query({ resource: "clip", version: 1 })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      details: { retryAfterMs: 60_000 },
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
