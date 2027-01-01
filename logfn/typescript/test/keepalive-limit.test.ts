import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpSinkFetch, HttpSinkRequest, HttpSinkResponse, LogEvent, Logger } from "../src/index.js";

const URL = "https://logs.example.com/ingest";
const LIMIT = 60_000;
const TIMEOUT_MS = 1_000;
const ok: HttpSinkResponse = { ok: true, status: 200 };

const event = (msg: string): LogEvent => ({ ts: "2026-01-14T12:00:00.000Z", level: "info", msg, name: "test", version: "0" });
const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** Two events whose request body is exactly `bytes` long */
function eventsOf(bytes: number): LogEvent[] {
  const text = bytes - utf8(JSON.stringify({ events: [event(""), event("")] }));
  const half = Math.floor(text / 2);
  return [event("x".repeat(half)), event("x".repeat(text - half))];
}

/** A fetch whose requests stay open until the test settles them */
function openFetch() {
  const requests: HttpSinkRequest[] = [];
  const replies: Array<{ resolve(response: HttpSinkResponse): void; reject(error: Error): void }> = [];
  const fetch: HttpSinkFetch = (_url, init) => {
    requests.push(init);
    return new Promise((resolve, reject) => replies.push({ resolve, reject }));
  };
  return { fetch, requests, replies };
}

describe("shared keepalive limit", () => {
  let sinkHttp: typeof import("../src/index.js").sinkHttp;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    // The limit is module state: a fresh module per test starts with all of it.
    vi.resetModules();
    ({ sinkHttp } = await import("../src/index.js"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Sends one batch through a sink of its own */
  function send(fetch: HttpSinkFetch, events: LogEvent[]) {
    const sink = sinkHttp({ url: URL, fetch, batch: 2, timeoutMs: TIMEOUT_MS, retry: { attempts: 1 }, onError: () => {} });
    sink(events);
    return sink;
  }

  /** Whether a body of `bytes` goes out with keepalive now; its request is settled again */
  async function fits(bytes: number): Promise<boolean> {
    const { fetch, requests, replies } = openFetch();
    const sink = send(fetch, eventsOf(bytes));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ body }) => utf8(body))).toEqual([bytes]);
    replies[0].resolve(ok);
    await sink.flush();
    return requests[0].keepalive === true;
  }

  it("is shared by the open requests of two sinks, and what does not fit is delivered without keepalive", async () => {
    const first = openFetch();
    const second = openFetch();
    const firstSink = send(first.fetch, eventsOf(40_000));
    const secondSink = send(second.fetch, eventsOf(20_001));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.requests[0].keepalive).toBe(true);
    expect(second.requests[0]).not.toHaveProperty("keepalive");

    // The request without keepalive took nothing: exactly the rest still fits.
    expect(await fits(20_000)).toBe(true);
    second.replies[0].resolve(ok);
    first.replies[0].resolve(ok);
    await Promise.all([firstSink.flush(), secondSink.flush()]);
    expect(firstSink.stats()).toMatchObject({ sent: 2, dropped: 0 });
    expect(secondSink.stats()).toMatchObject({ sent: 2, dropped: 0 });
  });

  it.each<[string, HttpSinkFetch]>([
    ["a success", () => Promise.resolve(ok)],
    ["a refusal by the server", () => Promise.resolve({ ok: false, status: 400 })],
    ["a failed request", () => Promise.reject(new Error("network down"))],
    ["a fetch that throws at once", () => { throw new Error("blocked"); }],
    ["a timeout", (_url, { signal }) =>
      new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))))],
  ])("is free again after %s", async (_name, reply) => {
    const keepalive: unknown[] = [];
    const sink = send((url, init) => {
      keepalive.push(init.keepalive);
      return reply(url, init);
    }, eventsOf(LIMIT));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await sink.flush();
    expect(keepalive).toEqual([true]);
    expect(await fits(LIMIT)).toBe(true);
    expect(await fits(LIMIT + 1)).toBe(false);
  });

  it("stays taken after a timeout until a fetch that ignores the abort settles", async () => {
    const { fetch, requests, replies } = openFetch();
    const sink = send(fetch, eventsOf(40_000));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await sink.flush();
    expect(requests[0].signal?.aborted).toBe(true);
    expect(sink.stats()).toMatchObject({ inFlight: 0, dropped: 2 });
    expect(await fits(20_001)).toBe(false);

    replies[0].resolve(ok);
    await vi.advanceTimersByTimeAsync(0);
    expect(await fits(LIMIT)).toBe(true);
  });

  it("counts UTF-8 bytes, not characters", async () => {
    const { fetch, requests } = openFetch();
    // 12,000 characters each, but 36,000 bytes.
    const euros = () => [event("€".repeat(6_000)), event("€".repeat(6_000))];
    send(fetch, euros());
    send(fetch, euros());
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ keepalive }) => keepalive)).toEqual([true, undefined]);
  });

  it("counts a request that another sink starts from inside fetch", async () => {
    const inner = openFetch();
    const outer = openFetch();
    send((url, init) => {
      send(inner.fetch, eventsOf(40_000));
      return outer.fetch(url, init);
    }, eventsOf(40_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(outer.requests[0].keepalive).toBe(true);
    expect(inner.requests[0]).not.toHaveProperty("keepalive");

    outer.replies[0].resolve(ok);
    inner.replies[0].resolve(ok);
    await vi.advanceTimersByTimeAsync(0);
    expect(await fits(LIMIT)).toBe(true);
  });

  it("changes nothing outside a browser", async () => {
    vi.stubGlobal("window", undefined);
    const { fetch, requests } = openFetch();
    send(fetch, eventsOf(40_000));
    send(fetch, eventsOf(40_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request).not.toHaveProperty("keepalive");

    vi.stubGlobal("window", {});
    expect(await fits(LIMIT)).toBe(true);
  });
});

describe("attachFlushHooks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("prints a fixed message without the error when a flush rejects", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const { attachFlushHooks } = await import("../src/browser.js");
    const flush = vi.fn(() => Promise.reject(new Error("text of the error")));
    const detach = attachFlushHooks({ flush } as unknown as Logger);

    page.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("beforeunload"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    detach();
    expect(flush).toHaveBeenCalledTimes(2);
    expect(printed.mock.calls).toEqual([["[logfn] Failed to flush on visibility change"]]);
  });
});
