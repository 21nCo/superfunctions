import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, sinkHttp, type HttpSinkOptions, type HttpSinkRequest, type LogEvent } from "../src/index.js";
import { IndexedDbQueue, type StoredEvent } from "../src/sinks/indexeddb-queue.js";

const URL = "https://logs.example.com/ingest";

const event = (msg: string, ctx?: Record<string, unknown>): LogEvent => ({
  ts: "2026-10-18T00:00:00.000Z",
  level: "info",
  msg,
  name: "offline",
  version: "0",
  ...(ctx ? { ctx } : {}),
});

const messages = (rows: StoredEvent[]) => rows.map((row) => row.event.msg);
const sentIn = (request: HttpSinkRequest) => (JSON.parse(request.body) as { events: LogEvent[] }).events.map((e) => e.msg);

/** A collector whose answer to each request is chosen from the messages in it */
function collector(status: (sent: string[], call: number) => number | Promise<number> = () => 202) {
  const requests: string[][] = [];
  const fetch = vi.fn(async (_url: string, init: HttpSinkRequest) => {
    const sent = sentIn(init);
    requests.push(sent);
    const code = await status(sent, requests.length);
    return { ok: code < 300, status: code };
  });
  return { fetch, requests };
}

function offlineSink(options: Partial<HttpSinkOptions> = {}) {
  const errors: string[] = [];
  const sink = sinkHttp({
    url: URL,
    offlineBuffer: "indexeddb",
    flushIntervalMs: 60_000,
    retry: { attempts: 1 },
    onError: (error) => errors.push(error.message),
    ...options,
  });
  return { sink, errors };
}

const queues: IndexedDbQueue[] = [];
function openQueue(name: string, limit = 5000): IndexedDbQueue {
  const queue = new IndexedDbQueue(name, limit);
  queues.push(queue);
  return queue;
}
const sinkQueue = (offlineKey: string | null = null) => openQueue(JSON.stringify([URL, offlineKey]));

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("IndexedDbQueue", () => {
  it("keeps events across a reopen and isolates queues", async () => {
    const first = openQueue("tenant-a");
    await first.add([event("persisted")]);
    await first.close();
    expect(messages(await openQueue("tenant-a").batch(10))).toEqual(["persisted"]);
    expect(await openQueue("tenant-b").batch(10)).toEqual([]);
  });

  it("bounds concurrent writes to the newest events and acknowledges exact ids", async () => {
    const a = openQueue("shared", 3);
    const b = openQueue("shared", 3);
    await Promise.all([a.add([event("a"), event("b")]), b.add([event("c"), event("d")])]);
    const rows = await a.batch(10);
    expect(messages(rows)).toEqual(["b", "c", "d"]);
    await b.add([event("new")]);
    expect(await a.acknowledge(rows)).toBe(1);
    expect(messages(await b.batch(10))).toEqual(["new"]);
  });

  it("stores all events of a write or none", async () => {
    const queue = openQueue("atomic");
    await expect(queue.add([event("rolled back"), event("invalid", { fn: () => {} })])).rejects.toThrow();
    expect(await queue.tail()).toEqual({ size: 0, lastId: 0 });
  });

  it("does not reopen once closed", async () => {
    const queue = openQueue("closed");
    await queue.add([event("one")]);
    await queue.close();
    await expect(queue.batch(10)).rejects.toThrow("closed");
    await expect(queue.acknowledge([])).rejects.toThrow("closed");
  });
});

describe('sinkHttp with offlineBuffer "indexeddb"', () => {
  it("stores an event before it is sent and removes it once accepted", async () => {
    const storedAtSend: string[][] = [];
    const { fetch } = collector(async () => {
      storedAtSend.push(messages(await sinkQueue().batch(10)));
      return 202;
    });
    const { sink } = offlineSink({ fetch });
    sink([event("one")]);
    await sink.flush();
    expect(storedAtSend).toEqual([["one"]]);
    expect(await sinkQueue().batch(10)).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 0, sent: 1, dropped: 0 });
    await sink.close();
  });

  it.each([503, 404, 415, 401, 302])("keeps events on HTTP %s until a later flush delivers them", async (status) => {
    const { fetch, requests } = collector((_sent, call) => (call === 1 ? status : 202));
    const { sink, errors } = offlineSink({ fetch });
    sink([event("one"), event("two")]);
    await sink.flush();
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([expect.stringContaining(`HTTP ${status}`)]);
    expect(messages(await sinkQueue().batch(10))).toEqual(["one", "two"]);
    expect(sink.stats()).toMatchObject({ queued: 2, sent: 0, dropped: 0, failedBatches: 1 });
    await sink.close();
    expect(requests).toEqual([["one", "two"], ["one", "two"]]);
    expect(await sinkQueue().batch(10)).toEqual([]);
  });

  it("sends the events a closed page left behind, with the new sink's credentials", async () => {
    const before = offlineSink({ fetch: collector(() => 503).fetch, offlineKey: "tenant", auth: { token: "test-old" } });
    before.sink([event("before reload")]);
    await before.sink.close();

    const { fetch, requests } = collector();
    const { sink } = offlineSink({ fetch, offlineKey: "tenant", auth: { token: "test-new" }, flushIntervalMs: 5 });
    expect(fetch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(requests).toEqual([["before reload"]]));
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer test-new");
    await sink.close();
  });

  it("does not send the events of another offlineKey", async () => {
    await sinkQueue("tenant-a").add([event("a")]);
    const { fetch } = collector();
    const { sink } = offlineSink({ fetch, offlineKey: "tenant-b" });
    await sink.close();
    expect(fetch).not.toHaveBeenCalled();
    expect(messages(await sinkQueue("tenant-a").batch(10))).toEqual(["a"]);
  });

  it.each<[string, Partial<HttpSinkOptions>]>([
    ["a token", { auth: { token: "test-token" } }],
    ["headers", { headers: { "X-Api-Key": "test-key" } }],
    ["a url query", { url: `${URL}?key=test-key` }],
  ])("requires an offlineKey with %s and stores no secret in the queue name", async (_name, options) => {
    expect(() => offlineSink(options)).toThrow("offlineKey");
    const { sink } = offlineSink({ ...options, offlineKey: "tenant", fetch: collector(() => 503).fetch });
    sink([event("kept")]);
    await sink.close();
    expect((await sinkQueue("tenant").batch(10)).map((row) => row.queue)).toEqual([JSON.stringify([URL, "tenant"])]);
  });

  it("throws when IndexedDB is not available", () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(() => offlineSink()).toThrow("IndexedDB support");
  });

  it("stores redacted values only", async () => {
    const { sink } = offlineSink({ fetch: collector(() => 503).fetch });
    createLogger({ name: "app", sinks: [sink] }).info("login password=test-password", { apiKey: "test-api-key", user: "u1" });
    await sink.close();
    const rows = await sinkQueue().batch(10);
    expect(rows).toHaveLength(1);
    expect(rows[0].event.ctx).toMatchObject({ user: "u1" });
    expect(JSON.stringify(rows)).not.toMatch(/test-password|test-api-key/);
  });

  it("drops only the events refused for their content", async () => {
    const { fetch, requests } = collector((sent) => (sent.includes("bad") ? 422 : 202));
    const { sink, errors } = offlineSink({ fetch });
    sink([event("one"), event("bad"), event("three"), event("four")]);
    await sink.close();
    expect(requests.filter((sent) => !sent.includes("bad")).flat()).toEqual(["one", "three", "four"]);
    expect(errors).toEqual(["HTTP 422"]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 3, dropped: 1, droppedByReason: { delivery_failed: 1 } });
    expect(await sinkQueue().batch(10)).toEqual([]);
  });

  it("sends a full batch at once, counted over separate writes", async () => {
    const { fetch, requests } = collector();
    const { sink } = offlineSink({ fetch, batch: 2 });
    sink([event("one")]);
    await vi.waitFor(async () => expect(messages(await sinkQueue().batch(10))).toEqual(["one"]));
    expect(fetch).not.toHaveBeenCalled();
    sink([event("two")]);
    await vi.waitFor(() => expect(requests).toEqual([["one", "two"]]));
    await sink.close();
  });

  it("counts an overflow on the sink whose write caused it", async () => {
    const { fetch, requests } = collector();
    const first = offlineSink({ fetch, maxQueue: 2 }).sink;
    const second = offlineSink({ fetch, maxQueue: 2 }).sink;
    first([event("one"), event("two")]);
    await vi.waitFor(async () => expect(await sinkQueue().batch(10)).toHaveLength(2));
    second([event("three")]);
    await vi.waitFor(() => expect(second.stats().droppedByReason.queue_full).toBe(1));
    await first.close();
    await second.close();
    expect(requests).toEqual([["two", "three"]]);
    expect(first.stats().dropped).toBe(0);
  });

  it("removes only what it sent while another sink writes to the queue", async () => {
    const other = sinkQueue();
    const { fetch } = collector(async () => {
      await other.add([event("from another tab")]);
      return 202;
    });
    const { sink } = offlineSink({ fetch });
    sink([event("one")]);
    await sink.flush();
    expect(messages(await other.batch(10))).toEqual(["from another tab"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends an event again when its removal was interrupted", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "acknowledge").mockRejectedValueOnce(new Error("ack failed"));
    const { fetch, requests } = collector();
    const { sink, errors } = offlineSink({ fetch });
    sink([event("one")]);
    await sink.flush();
    expect(errors).toEqual(["ack failed"]);
    expect(messages(await sinkQueue().batch(10))).toEqual(["one"]);
    await sink.close();
    expect(requests).toEqual([["one"], ["one"]]);
  });

  it("sends events from memory when they cannot be stored", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValue(new Error("quota exceeded"));
    const { fetch, requests } = collector();
    const { sink, errors } = offlineSink({ fetch });
    sink([event("one")]);
    await sink.flush();
    expect(errors).toEqual(["quota exceeded"]);
    expect(requests).toEqual([["one"]]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, dropped: 0 });
    await sink.close();
  });

  it("flush includes an event accepted while a delivery is running", async () => {
    let release!: (status: number) => void;
    const { fetch, requests } = collector((_sent, call) =>
      call === 1 ? new Promise<number>((resolve) => (release = resolve)) : 202
    );
    const { sink } = offlineSink({ fetch });
    sink([event("A")]);
    const first = sink.flush();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(sink.stats()).toMatchObject({ queued: 0, inFlight: 1 });
    sink([event("B")]);
    const second = sink.flush();
    release(202);
    await Promise.all([first, second]);
    expect(requests).toEqual([["A"], ["B"]]);
    await sink.close();
  });

  it("waits before it retries by itself, however many events arrive", async () => {
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const { fetch } = collector(() => 503);
    const { sink } = offlineSink({ fetch, batch: 1, flushIntervalMs: 1 });
    sink([event("one")]);
    await vi.waitFor(() => expect(timeouts.mock.calls.some(([, ms]) => ms === 30_000)).toBe(true));
    for (const msg of ["two", "three"]) sink([event(msg)]);
    await vi.waitFor(() => expect(sink.stats().queued).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [retry] = timeouts.mock.calls.find(([, ms]) => ms === 30_000)!;
    (retry as () => void)();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await sink.close();
  });

  it("onError may log to the same sink and flush it without a request loop or displacing events", async () => {
    const { fetch } = collector(() => 503);
    const { sink } = offlineSink({
      fetch,
      batch: 1,
      maxQueue: 1,
      onError: () => {
        sink([event("diagnostic")]);
        void sink.flush();
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    sink([event("real")]);
    await sink.flush();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(2);
    expect(messages(await sinkQueue().batch(10))).toEqual(["real"]);
    await sink.close();
  });

  it("neither opens IndexedDB nor sends after close", async () => {
    const open = vi.spyOn(indexedDB, "open");
    const { fetch } = collector();
    const { sink } = offlineSink({ fetch });
    sink([event("delivered")]);
    await Promise.all([sink.close(), sink.flush(), sink.close()]);
    const opened = open.mock.calls.length;
    sink([event("late")]);
    await sink.flush();
    await sink.close();
    expect(open).toHaveBeenCalledTimes(opened);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sink.stats().droppedByReason.closed).toBe(1);
  });
});
