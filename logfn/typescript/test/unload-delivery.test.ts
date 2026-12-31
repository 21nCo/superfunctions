import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpSinkFetch, HttpSinkOptions, HttpSinkRequest, HttpSinkResponse, LogEvent } from "../src/index.js";

const URL = "https://logs.example.com/ingest";
const LIMIT = 60_000;
const INTERVAL_MS = 1_000;
const TIMEOUT_MS = 20_000;
const ok: HttpSinkResponse = { ok: true, status: 200 };
const unavailable: HttpSinkResponse = { ok: false, status: 503 };

const event = (msg: string): LogEvent => ({ ts: "2026-01-14T12:00:00.000Z", level: "info", msg, name: "test", version: "0" });
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const bodyOf = (...events: LogEvent[]) => JSON.stringify({ events });
/** An event named by its first letter whose request body, sent alone, is exactly `bytes` long */
const eventOf = (letter: string, bytes: number) => event(letter.repeat(bytes - utf8(bodyOf(event("")))));

/** The first letters of the events in a request, and whether it has keepalive */
const seen = ({ body, keepalive }: HttpSinkRequest) =>
  [(JSON.parse(body) as { events: LogEvent[] }).events.map(({ msg }) => msg[0]).join(""), keepalive === true];

/** A fetch whose requests stay open until the test settles them */
function openFetch() {
  const requests: HttpSinkRequest[] = [];
  const replies: Array<{ resolve(response: HttpSinkResponse): void; reject(error: Error): void }> = [];
  const fetch: HttpSinkFetch = (_url, init) => {
    requests.push(init);
    return new Promise((resolve, reject) => replies.push({ resolve, reject }));
  };
  return { fetch, requests, replies, seen: () => requests.map(seen) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("memory queue of a hidden or closing page", () => {
  let lib: typeof import("../src/index.js");
  let page: EventTarget;
  let beacon: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    page = new EventTarget();
    beacon = vi.fn(() => true);
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("navigator", { sendBeacon: beacon });
    // The limit is module state: a fresh module per test starts with all of it.
    vi.resetModules();
    lib = await import("../src/index.js");
  });

  afterEach(() => {
    expect(beacon).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function visibility(state: "hidden" | "visible") {
    vi.stubGlobal("document", { visibilityState: state });
    page.dispatchEvent(new Event("visibilitychange"));
  }
  const hide = () => visibility("hidden");
  const show = () => visibility("visible");
  const unload = () => page.dispatchEvent(new Event("beforeunload"));

  function http(fetch: HttpSinkFetch, options: Partial<HttpSinkOptions> = {}) {
    return lib.sinkHttp({
      url: URL, fetch, flushIntervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS, retry: { attempts: 1 }, onError: () => {}, ...options,
    });
  }

  /** A sink behind a logger with the flush hooks attached */
  function hooked(fetch: HttpSinkFetch, options: Partial<HttpSinkOptions> = {}) {
    const sink = http(fetch, options);
    const logger = lib.createLogger({ name: "test", sinks: [sink] });
    lib.attachFlushHooks(logger);
    return { sink, logger };
  }

  /** The event "b" of the sink is still queued without a request, and goes out when the page is visible again */
  async function expectSentOnceVisible({ requests, replies, seen }: ReturnType<typeof openFetch>, sink: ReturnType<typeof http>) {
    expect(requests).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });
    show();
    expect(seen()).toEqual([["b", false]]);
    replies[0].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, dropped: 0 });
  }

  it.each([["hidden", () => hide()], ["about to unload", () => unload()]])(
    "is handed over with the usual request rules when the page is %s, and counts as sent once confirmed",
    async (_name, leave) => {
      const { fetch, requests, replies } = openFetch();
      const sink = http(fetch, { headers: { "X-Collector": "test-collector" } });
      sink([event("a"), event("b")]);
      leave();
      expect(requests).toEqual([{
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Collector": "test-collector" },
        body: bodyOf(event("a"), event("b")),
        signal: expect.any(AbortSignal),
        redirect: "manual",
        keepalive: true,
      }]);
      expect(requests[0]).not.toHaveProperty("credentials");
      await settle();
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 2, sent: 0, dropped: 0 });
      replies[0].resolve(ok);
      await settle();
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 2, dropped: 0 });
    }
  );

  it("is handed over in requests of at most `batch` events, beside the one that is under way", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 2 });
    sink([event("a"), event("b"), event("c"), event("d"), event("e")]);
    hide();
    expect(seen()).toEqual([["ab", true], ["cd", true], ["e", true]]);
    for (const { resolve } of replies) resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 5, dropped: 0 });
  });

  it("shares the limit with a request that is under way", async () => {
    const { fetch, requests, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1 });
    sink([eventOf("a", 40_000)]);
    sink([eventOf("b", 20_001)]);
    sink([eventOf("c", 20_000)]);
    hide();
    expect(seen()).toEqual([["a", true], ["c", true]]);
    expect(requests.reduce((sum, { body }) => sum + utf8(body), 0)).toBe(LIMIT);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 2 });
    for (const { resolve } of replies) resolve(ok);
    show();
    await settle();
    replies[2].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 3, dropped: 0 });
  });

  it.each<[string, HttpSinkFetch]>([
    ["is refused", () => Promise.resolve({ ok: false, status: 400 })],
    ["fails", () => Promise.reject(new Error("network down"))],
    ["throws at once", () => { throw new Error("blocked"); }],
    ["is redirected", () => Promise.resolve({ ok: false, status: 307 })],
    ["times out", (_url, { signal }) =>
      new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))))],
  ])("stays queued when the handover %s, and goes out when the page is visible again", async (_name, fail) => {
    const { fetch, replies, seen } = openFetch();
    const onDrop = vi.fn();
    const onError = vi.fn();
    let calls = 0;
    const { sink } = hooked((url, init) => (++calls === 1 ? fail(url, init) : fetch(url, init)), { onDrop, onError });
    sink([event("a"), event("b")]);
    hide();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 10 * INTERVAL_MS);
    expect(calls).toBe(1);
    expect(sink.stats()).toMatchObject({ queued: 2, inFlight: 0, sent: 0, dropped: 0, failedBatches: 0 });

    show();
    expect(seen()).toEqual([["ab", true]]);
    replies[0].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 2, dropped: 0 });
    expect(onDrop).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("stays queued without a fetch, and the limit is free again", async () => {
    const sink = lib.sinkHttp({ url: URL, onError: () => {} });
    vi.stubGlobal("fetch", undefined);
    sink([eventOf("a", LIMIT)]);
    hide();
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 1, dropped: 0 });
    const { fetch, seen } = openFetch();
    vi.stubGlobal("fetch", fetch);
    unload();
    expect(seen()).toEqual([["a", true]]);
  });

  it("starts no request without keepalive for what does not fit until the page is visible again", async () => {
    const first = openFetch();
    const second = openFetch();
    http(first.fetch, { batch: 1 })([eventOf("a", 40_000)]);
    const { sink } = hooked(second.fetch);
    sink([eventOf("b", 30_000)]);
    hide();
    unload();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    await expectSentOnceVisible(second, sink);
  });

  it.each([["the ordinary request", [0, 1]], ["the handover", [1, 0]]])(
    "keeps the events of a batch under way when both requests answer 503, %s first",
    async (_name, order) => {
      const { fetch, replies, seen } = openFetch();
      const onDrop = vi.fn();
      const { sink } = hooked(fetch, { batch: 2, onDrop });
      sink([event("a"), eventOf("b", LIMIT + 1)]);
      hide();
      expect(seen()).toEqual([["ab", false], ["a", true]]);
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 2 });
      for (const index of order) {
        replies[index].resolve(unavailable);
        await settle();
      }
      expect(sink.stats()).toMatchObject({ queued: 2, inFlight: 0, sent: 0, dropped: 0, failedBatches: 0 });

      show();
      expect(seen()[2]).toEqual(["ab", false]);
      replies[2].resolve(ok);
      await settle();
      expect(sink.stats()).toMatchObject({ queued: 0, sent: 2, dropped: 0 });
      expect(onDrop).not.toHaveBeenCalled();
    }
  );

  it.each([["the ordinary request", [0, 1]], ["the handover", [1, 0]]])(
    "keeps an event whose two requests fail after the page is visible again, %s first",
    async (_name, order) => {
      const { fetch, replies, seen } = openFetch();
      const onDrop = vi.fn();
      const { sink } = hooked(fetch, { batch: 2, onDrop });
      sink([event("a"), eventOf("b", LIMIT + 1)]);
      hide();
      show();
      for (const index of order) {
        replies[index].resolve(unavailable);
        await settle();
      }
      // Both are queued again, which fills a batch.
      expect(seen().slice(2)).toEqual([["ab", false]]);
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 2, sent: 0, dropped: 0, failedBatches: 0 });
      replies[2].resolve(ok);
      await settle();
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 2, dropped: 0 });
      expect(onDrop).not.toHaveBeenCalled();
    }
  );

  it("keeps an event under way that does not fit when its request fails after the page is visible again", async () => {
    const first = openFetch();
    const second = openFetch();
    const onDrop = vi.fn();
    http(first.fetch, { batch: 1 })([eventOf("a", 40_000)]);
    const { sink } = hooked(second.fetch, { batch: 1, onDrop });
    sink([eventOf("b", 30_000)]);
    hide();
    show();
    expect(second.seen()).toEqual([["b", false]]);
    second.replies[0].resolve(unavailable);
    await settle();
    expect(second.seen()).toEqual([["b", false], ["b", false]]);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 1, sent: 0, dropped: 0, failedBatches: 0 });
    // Kept once per handover: on a page that stays visible the usual rule applies.
    second.replies[1].resolve(unavailable);
    await settle();
    expect(second.requests).toHaveLength(2);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 0, dropped: 1, failedBatches: 1 });
    expect(onDrop.mock.calls).toEqual([[1, "delivery_failed"]]);
  });

  // openFetch() ignores the abort signal, so a timed-out request can still be answered.
  it.each<[string, HttpSinkResponse, Partial<HttpSinkOptions>]>([
    ["a handover", ok, {}],
    ["a handover", unavailable, {}],
    ["a request from before the hide", ok, { batch: 1 }],
    ["a request from before the hide", unavailable, { batch: 1 }],
  ])("is done with %s at its timeout: a late answer %o changes no count", async (_name, answer, options) => {
    const { fetch, replies, seen } = openFetch();
    const onDrop = vi.fn();
    const onError = vi.fn();
    const { sink } = hooked(fetch, { onDrop, onError, ...options });
    sink([event("a")]);
    hide();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });
    show();
    expect(seen()).toEqual([["a", true], ["a", true]]);
    const calls = Promise.all([sink.flush(), sink.close()]);
    replies[1].resolve(unavailable);
    // Neither waits for the request that timed out.
    await calls;
    const counts = { queued: 0, inFlight: 0, sent: 0, dropped: 1, failedBatches: 1 };
    expect(sink.stats()).toMatchObject(counts);

    replies[0].resolve(answer);
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    expect(sink.stats()).toMatchObject(counts);
    expect(seen()).toHaveLength(2);
    expect(onDrop.mock.calls).toEqual([[1, "delivery_failed"]]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(["sink", "logger"] as const)("does not hold up a fetch that awaits its own %s's flush() after a handover", async (own) => {
    const { sink, logger } = hooked(async () => {
      await { sink, logger }[own].flush();
      return unavailable;
    });
    sink([event("a")]);
    hide();
    show();
    const done = sink.flush().then(() => sink.stats());
    await vi.advanceTimersByTimeAsync(10 * TIMEOUT_MS);
    expect(await done).toMatchObject({ queued: 0, inFlight: 0, sent: 0, dropped: 1 });
  });

  it("stays queued when options.fetch cannot be read at the handover, and the limit is free again", async () => {
    const { fetch, replies, seen } = openFetch();
    let broken = true;
    const sink = lib.sinkHttp({
      url: URL,
      onError: () => {},
      get fetch() {
        if (broken) throw new Error("not ready");
        return fetch;
      },
    });
    sink([eventOf("a", LIMIT)]);
    hide();
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });
    broken = false;
    const flushed = sink.flush();
    expect(seen()).toEqual([["a", true]]);
    replies[0].resolve(ok);
    await flushed;
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  it("leaves what does not fit to the usual delivery when a visible page is about to unload", async () => {
    const first = openFetch();
    const second = openFetch();
    http(first.fetch, { batch: 1 })([eventOf("a", 40_000)]);
    const { sink } = hooked(second.fetch);
    sink([eventOf("b", 30_000)]);
    unload();
    await settle();
    expect(second.requests).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });

    // The unload was cancelled: the interval timer still runs.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(second.seen()).toEqual([["b", false]]);
    second.replies[0].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, dropped: 0 });
  });

  it.each(["flush", "close"] as const)("%s() called by fetch during the hook's flush waits for every event", async (method) => {
    const { fetch, replies, seen } = openFetch();
    const removed = vi.spyOn(page, "removeEventListener");
    let done: Promise<void> | undefined;
    let settled = false;
    const sink = http((url, init) => {
      done ??= sink[method]().then(() => { settled = true; });
      return fetch(url, init);
    });
    const logger = lib.createLogger({ name: "test", sinks: [sink] });
    page.addEventListener("visibilitychange", () => logger.info("page hidden"));
    lib.attachFlushHooks(logger);
    hide();
    await settle();
    expect(seen()).toEqual([["p", true]]);
    expect(settled).toBe(false);
    expect(removed).not.toHaveBeenCalled();

    replies[0].resolve(unavailable);
    await settle();
    if (method === "flush") {
      // The page is still hidden, so the event stays queued.
      expect(settled).toBe(true);
      expect(seen()).toHaveLength(1);
      expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });
      return;
    }
    expect(seen()).toHaveLength(2);
    expect(settled).toBe(false);
    replies[1].resolve(ok);
    await done;
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
    expect(removed).toHaveBeenCalledTimes(2);
  });

  it("starts no ordinary request for what another sink's fetch logs before this sink hears of the hidden page", async () => {
    const own = openFetch();
    const other = openFetch();
    let second: ReturnType<typeof http> | undefined;
    const first = http((url, init) => {
      second?.([eventOf("x", 30_000)]);
      return own.fetch(url, init);
    });
    second = http(other.fetch, { batch: 1 });
    first([eventOf("a", 40_000)]);
    hide();
    await settle();
    expect(own.seen()).toEqual([["a", true]]);
    expect(other.requests).toEqual([]);
    expect(second.stats()).toMatchObject({ queued: 1, dropped: 0 });
    show();
    expect(other.seen()).toEqual([["x", false]]);
  });

  it.each([["the ordinary request", [0, 1]], ["the handover", [1, 0]]])(
    "counts an event once when both requests with it succeed, %s first",
    async (_name, order) => {
      const { fetch, replies } = openFetch();
      const sink = http(fetch, { batch: 2 });
      sink([event("a"), eventOf("b", LIMIT + 1)]);
      hide();
      for (const index of order) {
        replies[index].resolve(ok);
        await settle();
      }
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 2, dropped: 0 });
    }
  );

  it("drops only what no open request holds when a batch fails on a page that stays visible", async () => {
    const { fetch, replies, seen } = openFetch();
    const onDrop = vi.fn();
    const sink = http(fetch, { batch: 2, onDrop });
    sink([event("a"), eventOf("b", LIMIT + 1)]);
    unload();
    replies[0].resolve(unavailable);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    // "b" was under way at the handover, so it gets one more request.
    expect(seen()).toEqual([["ab", false], ["a", true], ["b", false]]);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 2, sent: 0, dropped: 0, failedBatches: 0 });
    replies[2].resolve(unavailable);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 1, sent: 0, dropped: 1, failedBatches: 1 });
    replies[1].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 1 });
    expect(onDrop.mock.calls).toEqual([[1, "delivery_failed"]]);
  });

  it("hands over a batch that waits for its retry, and does not send it again", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1, retry: { attempts: 3, backoffMs: 5_000 } });
    sink([event("a")]);
    replies[0].resolve(unavailable);
    await settle();
    hide();
    expect(seen()).toEqual([["a", true], ["a", true]]);
    replies[1].resolve(ok);
    await settle();
    show();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen()).toHaveLength(2);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  it("fills the limit to the byte: a comma counts only between two events", async () => {
    const alone = openFetch();
    const sink = http(alone.fetch);
    sink([eventOf("a", LIMIT)]);
    hide();
    expect(alone.requests.map(({ body }) => utf8(body))).toEqual([LIMIT]);
    alone.replies[0].resolve(ok);
    await settle();

    const pair = openFetch();
    const rest = LIMIT - utf8(bodyOf(event("b"), event("")));
    http(pair.fetch)([event("b"), event("c".repeat(rest))]);
    unload();
    expect(pair.requests.map(({ body }) => utf8(body))).toEqual([LIMIT]);
  });

  it("reserves the room of every group before the first request starts", async () => {
    const other = openFetch();
    const second = http(other.fetch, { batch: 1 });
    const own = openFetch();
    const sink = http((url, init) => {
      if (own.requests.length === 1) second([eventOf("x", 20_000)]);
      return own.fetch(url, init);
    }, { batch: 2 });
    sink([event("a"), event("b"), eventOf("c", 20_000), event("d"), eventOf("e", 30_000)]);
    unload();
    expect(own.seen()).toEqual([["ab", true], ["cd", true], ["e", true]]);
    expect(other.seen()).toEqual([["x", false]]);
  });

  it("sends events logged on a hidden page only as far as they fit, one handover per interval", async () => {
    const { fetch, replies, seen } = openFetch();
    const { sink } = hooked(fetch, { batch: 1 });
    hide();
    sink([event("a")]);
    sink([eventOf("b", LIMIT + 1)]);
    expect(seen()).toEqual([]);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(seen()).toEqual([["a", true]]);
    replies[0].resolve(ok);
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    expect(seen()).toHaveLength(1);
    expect(sink.stats()).toMatchObject({ queued: 1, sent: 1, dropped: 0 });
  });

  it("starts no ordinary request when the sink is created on a page that is already hidden", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const { fetch, replies, seen } = openFetch();
    const { sink } = hooked(fetch, { batch: 1 });
    sink([event("a")]);
    sink([eventOf("b", LIMIT + 1)]);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    unload();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    expect(seen()).toEqual([["a", true]]);
    replies[0].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 1, dropped: 0 });

    show();
    expect(seen()[1]).toEqual(["b", false]);
    replies[1].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 2, dropped: 0 });
  });

  it("hands over an event logged by a later listener of the same page event", async () => {
    const { fetch, seen } = openFetch();
    const sink = http(fetch);
    const logger = lib.createLogger({ name: "test", sinks: [sink] });
    page.addEventListener("visibilitychange", () => logger.info("page hidden"));
    lib.attachFlushHooks(logger);
    hide();
    await settle();
    expect(seen()).toEqual([["p", true]]);
  });

  it("recognizes the hooks of another copy of the package", async () => {
    const { fetch, requests } = openFetch();
    const sink = http(fetch);
    vi.resetModules();
    const browser = await import("../src/browser.js");
    expect(browser.attachFlushHooks).not.toBe(lib.attachFlushHooks);
    browser.attachFlushHooks(lib.createLogger({ name: "test", sinks: [sink] }));
    sink([eventOf("a", LIMIT + 1)]);
    // The page is still visible while the hook flushes.
    unload();
    await settle();
    expect(requests).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 1 });
  });

  it("close() still sends or drops everything on a hidden page", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1 });
    hide();
    sink([eventOf("a", LIMIT + 1)]);
    sink([eventOf("b", LIMIT + 1)]);
    const done = sink.close().then(() => sink.stats());
    await settle();
    replies[0].resolve(unavailable);
    await settle();
    replies[1].resolve(ok);
    expect(await done).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 1 });
    expect(seen()).toEqual([["a", false], ["b", false]]);
  });

  it("flush() on a hidden page hands over what fits, waits for it, and resolves with the rest still queued", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1 });
    hide();
    sink([event("a")]);
    sink([eventOf("b", LIMIT + 1)]);
    sink([event("c")]);
    let settled = false;
    const done = sink.flush().then(() => { settled = true; });
    expect(seen()).toEqual([["a", true], ["c", true]]);
    replies[0].resolve(ok);
    await settle();
    expect(settled).toBe(false);
    replies[1].resolve(unavailable);
    await done;
    expect(seen()).toHaveLength(2);
    expect(sink.stats()).toMatchObject({ queued: 2, inFlight: 0, sent: 1, dropped: 0, failedBatches: 0 });
  });

  it("flush() that is running when the page is hidden starts no further ordinary request", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1 });
    sink([eventOf("a", LIMIT + 1)]);
    sink([eventOf("b", LIMIT + 1)]);
    const done = sink.flush();
    hide();
    replies[0].resolve(unavailable);
    await done;
    expect(seen()).toEqual([["a", false]]);
    expect(sink.stats()).toMatchObject({ queued: 2, inFlight: 0, sent: 0, dropped: 0 });
  });

  it("flush() waits for a failed handover's events when the page is visible again", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch);
    sink([event("a")]);
    hide();
    const done = sink.flush().then(() => sink.stats());
    show();
    replies[0].resolve(unavailable);
    await settle();
    expect(seen()).toEqual([["a", true], ["a", true]]);
    replies[1].resolve(ok);
    expect(await done).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  function wrappedHook(sink: ReturnType<typeof http>, delayMs?: number) {
    const flushed = vi.fn();
    const wrapper = Object.assign((batch: LogEvent[]) => sink(batch), {
      async flush() {
        if (delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, delayMs));
        await sink.flush();
        flushed();
      },
    });
    lib.attachFlushHooks(lib.createLogger({ name: "test", sinks: [wrapper] }));
    return { wrapper, flushed };
  }

  it("starts no ordinary request when a sink wrapper forwards the hook's flush after an await", async () => {
    const first = openFetch();
    const second = openFetch();
    http(first.fetch, { batch: 1 })([eventOf("a", 40_000)]);
    const sink = http(second.fetch);
    const { wrapper, flushed } = wrappedHook(sink, 10);
    wrapper([eventOf("b", 30_000)]);
    hide();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    expect(flushed).toHaveBeenCalledTimes(1);
    await expectSentOnceVisible(second, sink);
  });

  it("leaves a wrapped sink's oversize-for-keepalive event queued when visible beforeunload is canceled", async () => {
    const first = openFetch();
    const second = openFetch();
    http(first.fetch, { batch: 1 })([eventOf("a", 40_000)]);
    const sink = http(second.fetch);
    const { wrapper, flushed } = wrappedHook(sink, 10);
    wrapper([eventOf("b", 30_000)]);
    unload();
    await vi.advanceTimersByTimeAsync(10);
    expect(second.requests).toEqual([]);
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(sink.stats()).toMatchObject({ queued: 1, sent: 0, dropped: 0 });

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 10);
    expect(second.seen()).toEqual([["b", false]]);
    second.replies[0].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  it("waits for an open keepalive request when beforeunload flushes a sink on a hidden page", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch);
    hide();
    const { wrapper, flushed } = wrappedHook(sink);
    wrapper([event("a")]);
    unload();
    await settle();
    expect(seen()).toEqual([["a", true]]);
    expect(flushed).not.toHaveBeenCalled();
    replies[0].resolve(ok);
    await settle();
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  it("defers an elapsed interval while a visible beforeunload flush waits for keepalive", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch);
    const { wrapper, flushed } = wrappedHook(sink);
    wrapper([event("a"), eventOf("b", LIMIT + 1)]);
    unload();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(seen()).toEqual([["a", true]]);
    expect(flushed).not.toHaveBeenCalled();
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 1, sent: 0, dropped: 0 });
    replies[0].resolve(ok);
    await settle();
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(seen()).toEqual([["a", true], ["b", false]]);
    replies[1].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 2, dropped: 0 });
  });

  it.each([0, 2_000])("keeps the retry delay through visible beforeunload (already waited %i ms)", async (elapsed) => {
    const { fetch, replies, seen } = openFetch();
    const { sink } = hooked(fetch, { batch: 1, retry: { attempts: 2, backoffMs: 5_000 } });
    sink([eventOf("a", LIMIT + 1)]);
    if (elapsed > 0) {
      replies[0].resolve(unavailable);
      await vi.advanceTimersByTimeAsync(elapsed);
    }
    unload();
    await settle();
    if (elapsed === 0) replies[0].resolve(unavailable);
    await vi.advanceTimersByTimeAsync(4_999 - elapsed);
    expect(seen()).toEqual([["a", false]]);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0 });

    await vi.advanceTimersByTimeAsync(101);
    expect(seen()).toEqual([["a", false], ["a", false]]);
    replies[1].resolve(unavailable);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 0, dropped: 1 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen()).toHaveLength(2);
  });

  it.each([false, true])("requeues a retry on hide without waiting for backoff (already waiting: %s)", async (alreadyWaiting) => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1, retry: { attempts: 3, backoffMs: 5_000 } });
    // A large batch cannot be handed over while the retry sleeps.
    sink([eventOf("a", LIMIT + 1)]);
    if (alreadyWaiting) {
      replies[0].resolve(unavailable);
      await settle();
    }
    hide();
    const flushed = vi.fn();
    void sink.flush().then(flushed);
    if (!alreadyWaiting) replies[0].resolve(unavailable);
    await settle();
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(seen()).toEqual([["a", false]]);
    expect(sink.stats()).toMatchObject({ queued: 1, inFlight: 0, sent: 0, dropped: 0, failedBatches: 0 });

    show();
    replies[1].resolve(ok);
    await settle();
    expect(seen()).toEqual([["a", false], ["a", false]]);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
  });

  it("keeps the flush cutoff when a handover removes a batch from a running drain", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 1 });
    sink([event("a"), event("b")]);
    const flushed = vi.fn();
    void sink.flush().then(flushed);
    hide();
    expect(seen()).toEqual([["a", true], ["b", true]]);
    replies[1].resolve(ok);
    await settle();
    show();
    sink([event("c")]);
    expect(flushed).not.toHaveBeenCalled();
    replies[0].resolve(ok);
    await settle();
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(seen()).toEqual([["a", true], ["b", true], ["c", true]]);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 1, sent: 2, dropped: 0 });
    replies[2].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 3, dropped: 0 });
  });

  it("stops waiting for a confirmed event when its own request fails and only a later event will retry", async () => {
    const { fetch, replies, seen } = openFetch();
    const sink = http(fetch, { batch: 2, retry: { attempts: 2, backoffMs: 5_000 } });
    sink([event("x"), event("y")]);
    sink([event("a")]);
    const flushed = vi.fn();
    void sink.flush().then(flushed);
    sink([eventOf("b", LIMIT + 1)]);
    replies[0].resolve(ok);
    await settle();
    unload();
    expect(seen()).toEqual([["xy", true], ["ab", false], ["a", true]]);
    replies[2].resolve(ok);
    await settle();
    expect(flushed).not.toHaveBeenCalled();
    replies[1].resolve(unavailable);
    await settle();
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(seen()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(seen()[3]).toEqual(["b", false]);
    replies[3].resolve(ok);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 4, dropped: 0 });
  });

  it.each([
    ["the ordinary request", 0, "is answered"], ["the ordinary request", 0, "reaches its timeout"],
    ["the handover", 1, "is answered"], ["the handover", 1, "reaches its timeout"],
  ] as const)("flush() and close() wait for both requests with an event, %s confirmed first, until the other %s", async (_name, index, end) => {
    const { fetch, replies, seen } = openFetch();
    const removed = vi.spyOn(page, "removeEventListener");
    // Two sinks, as close() of one would change what its flush() does.
    const closing = http(fetch, { batch: 1 });
    const flushing = http(fetch, { batch: 1 });
    // Fills the limit, so that the requests before the hide are ordinary ones.
    const filler = http(fetch, { batch: 1 });
    filler([eventOf("x", LIMIT)]);
    closing([event("a")]);
    flushing([event("b")]);
    const settled: string[] = [];
    void closing.close().then(() => settled.push("close"));
    replies[0].resolve(ok);
    await settle();
    hide();
    // In the order of the requests: ordinary "a" and "b", then their handovers.
    expect(seen().slice(1)).toEqual([["a", false], ["b", false], ["a", true], ["b", true]]);
    const [confirmed, open] = index === 0 ? [[1, 2], [3, 4]] : [[3, 4], [1, 2]];
    for (const reply of confirmed) replies[reply].resolve(ok);
    await settle();
    void flushing.flush().then(() => settled.push("flush"));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(settled).toEqual([]);
    expect(removed).not.toHaveBeenCalled();

    if (end === "is answered") for (const reply of open) replies[reply].resolve(unavailable);
    await vi.advanceTimersByTimeAsync(end === "is answered" ? 0 : 1);
    expect(settled.sort()).toEqual(["close", "flush"]);
    expect(removed).toHaveBeenCalledTimes(2);
    for (const sink of [closing, flushing]) {
      expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0, failedBatches: 0 });
    }
    expect(seen()).toHaveLength(5);
  });

  it("stays within maxQueue when a failed handover returns, dropping the oldest", async () => {
    const { fetch, replies, seen } = openFetch();
    const onDrop = vi.fn();
    const sink = http(fetch, { maxQueue: 2, onDrop });
    sink([event("a"), event("b")]);
    hide();
    sink([event("c")]);
    replies[0].resolve(unavailable);
    await settle();
    expect(sink.stats()).toMatchObject({ queued: 2, dropped: 1, droppedByReason: { queue_full: 1 } });
    expect(onDrop.mock.calls).toEqual([[1, "queue_full"]]);
    show();
    expect(seen()[1]).toEqual(["bc", true]);
  });

  it("listens for the page events until close()", async () => {
    const added = vi.spyOn(page, "addEventListener");
    const removed = vi.spyOn(page, "removeEventListener");
    const sink = http(async () => ok);
    expect(added.mock.calls.map(([type]) => type)).toEqual(["visibilitychange", "beforeunload"]);
    await sink.close();
    expect(removed.mock.calls).toEqual(added.mock.calls);
  });

  it("leaves the stored queue as it is: its events stay stored and go out later", async () => {
    vi.useRealTimers();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const added = vi.spyOn(page, "addEventListener");
    const { fetch, requests, replies } = openFetch();
    const sink = http(fetch, { offlineBuffer: "indexeddb", flushIntervalMs: 60_000 });
    expect(added).not.toHaveBeenCalled();
    await sink([event("a"), event("b")]);
    hide();
    unload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 2, sent: 0, dropped: 0 });

    show();
    const flushed = sink.flush();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ credentials: "omit", redirect: "manual" });
    expect(sink.stats()).toMatchObject({ sent: 0 });
    replies[0].resolve(ok);
    await flushed;
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 2, dropped: 0 });
    await sink.close();
  });
});
