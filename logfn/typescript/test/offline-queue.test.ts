import { IDBFactory, IDBIndex } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, sinkHttp, type HttpSink, type HttpSinkOptions, type HttpSinkRequest, type LogEvent } from "../src/index.js";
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

// Set while a test is cleaned up: a collector then accepts what is left at once.
let cleaningUp = false;

/** A collector whose answer to each request is chosen from the messages in it */
function collector(status: (sent: string[], call: number) => number | Promise<number> = () => 202) {
  const requests: string[][] = [];
  const fetch = vi.fn(async (_url: string, init: HttpSinkRequest) => {
    const sent = sentIn(init);
    requests.push(sent);
    const code = cleaningUp ? 202 : await status(sent, requests.length);
    return { ok: code < 300, status: code };
  });
  return { fetch, requests };
}

const sinks: HttpSink[] = [];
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
  sinks.push(sink);
  return { sink, errors };
}

/** Makes the redaction of an event fail when it contains "unreadable" */
const unreadable = () => ({
  patterns: [
    Object.assign(/unreadable/g, {
      exec: (text: string) => {
        if (text.includes("unreadable")) throw new Error("redaction failed");
        return null;
      },
    }),
  ],
});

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
  vi.useRealTimers();
  // Ends the retries of sinks whose collector failed, while the mocks still stand.
  cleaningUp = true;
  await Promise.allSettled(sinks.splice(0).map((sink) => sink.close()));
  cleaningUp = false;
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

  it("evicts rows one at a time and counts only the evicted diagnostics", async () => {
    const bulkRead = vi.spyOn(IDBIndex.prototype, "getAll");
    const queue = openQueue("bounded", 2);
    const diagnostic = event("old diagnostic");
    await queue.add([diagnostic, event("old ordinary")], new WeakSet([diagnostic]));
    await openQueue("other").add([event("kept in another queue")]);
    const retained = event("new diagnostic");

    expect(await queue.add([retained, event("new ordinary")], new WeakSet([retained]))).toMatchObject({
      evicted: 2,
      evictedDiagnostics: 1,
      size: 2,
    });
    expect(messages(await queue.batch(10))).toEqual(["new diagnostic", "new ordinary"]);
    expect(messages(await openQueue("other").batch(10))).toEqual(["kept in another queue"]);
    expect(bulkRead).not.toHaveBeenCalled();
  });

  it("does not acknowledge another event that got the same id in a database created anew", async () => {
    const queue = openQueue("recreated");
    await queue.add([event("sent")]);
    const sent = await queue.batch(10);
    await new Promise((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase("logfn-http-queue");
      deletion.onsuccess = resolve;
      deletion.onerror = reject;
    });
    await openQueue("other").add([event("of another queue")]);
    await queue.add([event("fresh")]);
    const [other] = await openQueue("other").batch(10);
    expect(other.id).toBe(sent[0].id);
    expect(await queue.acknowledge(sent)).toBe(1);
    expect(messages(await openQueue("other").batch(10))).toEqual(["of another queue"]);
    // The same writer's own later event is safe too, and exact events still go.
    const fresh = await queue.batch(10);
    expect(await queue.acknowledge(fresh.map((row) => ({ ...row, write: sent[0].write })))).toBe(1);
    expect(await queue.acknowledge(fresh)).toBe(0);
  });

  it("reads a range of ids of its own queue", async () => {
    const queue = openQueue("range");
    await openQueue("other").add([event("other")]);
    await queue.add(["a", "b", "c", "d", "e"].map((msg) => event(msg)));
    const ids = (await queue.batch(10)).map((row) => row.id);
    expect(messages(await queue.batch(2, ids[0]))).toEqual(["b", "c"]);
    expect(messages(await queue.batch(10, ids[1], ids[3]))).toEqual(["c", "d"]);
    expect(await queue.batch(10, ids[4])).toEqual([]);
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

  it("keeps tracking the replacement when an old connection closes", async () => {
    const open = vi.spyOn(indexedDB, "open");
    const queue = openQueue("reopened");
    await queue.add([event("one")]);
    const previous: IDBDatabase = open.mock.results[0].value.result;
    previous.onversionchange!(new Event("versionchange") as IDBVersionChangeEvent);
    await queue.tail();
    const replacement: IDBDatabase = open.mock.results[1].value.result;
    const close = vi.spyOn(replacement, "close");

    previous.onclose!(new Event("close"));
    await queue.close();
    expect(close).toHaveBeenCalledOnce();
  });

  describe.each<[string, (request: IDBOpenDBRequest) => void]>([
    ["reports it is blocked", (request) => request.onblocked!({} as IDBVersionChangeEvent)],
    ["gets no answer in time", () => vi.advanceTimersByTime(10_000)],
  ])("an open that %s", (_name, block) => {
    async function givenUp() {
      await openQueue("other").add([event("creates the database")]);
      const database = await new Promise<IDBDatabase>((resolve) => {
        const real = indexedDB.open("logfn-http-queue", 1);
        real.onsuccess = () => resolve(real.result);
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const request = { result: database } as unknown as IDBOpenDBRequest;
      const open = vi.spyOn(indexedDB, "open").mockReturnValueOnce(request);
      const queue = openQueue("blocked");
      const write = queue.add([event("one")]);
      block(request);
      await expect(write).rejects.toThrow("blocked");
      vi.useRealTimers();
      return { queue, request, open, close: vi.spyOn(database, "close") };
    }

    it("is given up, but not asked for again, and used once it succeeds", async () => {
      const { queue, request, open } = await givenUp();
      for (let retry = 0; retry < 3; retry++) await expect(queue.tail()).rejects.toThrow("blocked");
      expect(open).toHaveBeenCalledTimes(1);
      request.onsuccess!({} as Event);
      await queue.add([event("two")]);
      expect(messages(await queue.batch(10))).toEqual(["two"]);
      expect(open).toHaveBeenCalledTimes(1);
    });

    it("is asked for again once it has failed", async () => {
      const { queue, request, open } = await givenUp();
      request.result.close();
      request.onerror!({} as Event);
      await queue.add([event("two")]);
      expect(messages(await queue.batch(10))).toEqual(["two"]);
      expect(open).toHaveBeenCalledTimes(2);
    });

    it("closes a connection that arrives after the queue was closed", async () => {
      const { queue, request, close } = await givenUp();
      await queue.close();
      request.onsuccess!({} as Event);
      expect(close).toHaveBeenCalledTimes(1);
    });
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
    await expect(sink.flush()).rejects.toThrow(`HTTP ${status}`);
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
    await expect(before.sink.close()).rejects.toThrow("HTTP 503");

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
    const add = vi.spyOn(IndexedDbQueue.prototype, "add");
    sink([event("kept")]);
    await expect(sink.close()).rejects.toThrow("HTTP 503");
    const [row] = await (add.mock.contexts[0] as IndexedDbQueue).batch(10);
    expect(row.queue).toContain('"tenant"');
    expect(row.queue).not.toContain("test-");
  });

  it("keeps the queues of collectors apart that differ only in the url query", async () => {
    const outage = offlineSink({ fetch: collector(() => 503).fetch, url: `${URL}?project=a`, offlineKey: "tenant" });
    outage.sink([event("for a")]);
    await expect(outage.sink.close()).rejects.toThrow("HTTP 503");
    for (const [project, expected] of [["b", []], ["a", [["for a"]]]] as const) {
      const { fetch, requests } = collector();
      await offlineSink({ fetch, url: `${URL}?project=${project}`, offlineKey: "tenant" }).sink.close();
      expect(requests).toEqual(expected);
    }
  });

  it.each([
    ["?project=a+b", "?project=a%20b"],
    ["?project=%61", "?project=a"],
    ["?project", "?project="],
    ["?", ""],
  ])("keeps the queues of the url queries %j and %j apart, which a collector can read differently", async (query, other) => {
    const outage = offlineSink({ fetch: collector(() => 503).fetch, url: URL + query, offlineKey: "tenant" });
    outage.sink([event("kept")]);
    await expect(outage.sink.close()).rejects.toThrow("HTTP 503");
    for (const [search, expected] of [[other, []], [query, [["kept"]]]] as const) {
      const { fetch, requests } = collector();
      await offlineSink({ fetch, url: URL + search, offlineKey: "tenant" }).sink.close();
      expect(requests).toEqual(expected);
    }
  });

  it.each<[string, Partial<HttpSinkOptions>]>([
    ["sid", { url: `${URL}?project=a&sid=site-a` }],
    ["token", { url: `${URL}?token=test-token` }],
    ["site", { url: `${URL}?site=site-a`, redact: { keys: ["site"] } }],
  ])("refuses url parameter %s, which may be a secret or select the destination", (name, options) => {
    expect(() => offlineSink({ ...options, offlineKey: "tenant" })).toThrow(`url parameter "${name}"`);
    expect(() => offlineSink({ ...options, offlineBuffer: "memory" })).not.toThrow();
  });

  it("sends stored events without the browser's cookies, and leaves memory mode as it was", async () => {
    const { fetch } = collector();
    for (const offlineBuffer of ["indexeddb", "memory"] as const) {
      const { sink } = offlineSink({ fetch, offlineBuffer });
      sink([event(offlineBuffer)]);
      await sink.close();
    }
    expect(fetch.mock.calls[0][1].credentials).toBe("omit");
    expect(fetch.mock.calls[1][1]).not.toHaveProperty("credentials");
  });

  it("throws when IndexedDB is not available", () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(() => offlineSink()).toThrow("IndexedDB support");
  });

  it("stores redacted values only", async () => {
    const { sink } = offlineSink({ fetch: collector(() => 503).fetch });
    createLogger({ name: "app", sinks: [sink] }).info("login password=test-password", { apiKey: "test-api-key", user: "u1" });
    await expect(sink.close()).rejects.toThrow("HTTP 503");
    const rows = await sinkQueue().batch(10);
    expect(rows).toHaveLength(1);
    expect(rows[0].event.ctx).toMatchObject({ user: "u1" });
    expect(JSON.stringify(rows)).not.toMatch(/test-password|test-api-key/);
  });

  it("drops only the events refused with a declared permanent rejection", async () => {
    const { fetch, requests } = collector((sent) => (sent.includes("bad") ? 422 : 202));
    const { sink, errors } = offlineSink({ fetch, permanentRejections: [422] });
    sink([event("one"), event("bad"), event("three"), event("four")]);
    await sink.close();
    expect(requests.filter((sent) => !sent.includes("bad")).flat()).toEqual(["one", "three", "four"]);
    expect(errors).toEqual(["HTTP 422"]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 3, dropped: 1, droppedByReason: { delivery_failed: 1 } });
    expect(await sinkQueue().batch(10)).toEqual([]);
  });

  it("removes a permanently rejected event so that later ones are delivered and close resolves", async () => {
    const { fetch, requests } = collector((_sent, call) => (call === 1 ? 400 : 202));
    const { sink } = offlineSink({ fetch, batch: 1, permanentRejections: [400] });
    sink([event("rejected")]);
    sink([event("valid")]);
    await sink.close();
    expect(requests).toEqual([["rejected"], ["valid"]]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, droppedByReason: { delivery_failed: 1 } });
  });

  it.each([400, 413, 422] as const)("keeps an event refused with %s while others are accepted, until it is accepted too", async (status) => {
    let limited = true;
    const { fetch } = collector((sent) => (limited && sent.includes("large") ? status : 202));
    // Another status is declared permanent, not this one.
    const { sink } = offlineSink({ fetch, permanentRejections: status === 400 ? [413, 422] : [400] });
    sink([event("small 1"), event("large"), event("small 2")]);
    for (let round = 0; round < 2; round++) {
      await expect(sink.flush()).rejects.toThrow(`HTTP ${status}`);
      expect(messages(await sinkQueue().batch(10))).toEqual(["large"]);
    }
    expect(sink.stats()).toMatchObject({ queued: 1, sent: 2, dropped: 0 });
    limited = false;
    await sink.close();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 3, dropped: 0 });
  });

  it("keeps the permanent rejections it was created with", async () => {
    const permanentRejections: Array<400 | 413 | 422> = [413];
    const { sink } = offlineSink({ fetch: collector(() => 422).fetch, permanentRejections });
    permanentRejections.push(422);
    sink([event("kept")]);
    await expect(sink.flush()).rejects.toThrow("HTTP 422");
    expect(messages(await sinkQueue().batch(10))).toEqual(["kept"]);
    expect(sink.stats().dropped).toBe(0);
  });

  it("only accepts statuses about the events as permanent rejections", () => {
    expect(() => offlineSink({ permanentRejections: [503 as 400] })).toThrow("permanentRejections");
  });

  it("uses the indexed permanent rejections even when the array iterator differs", async () => {
    const permanentRejections: Array<400 | 413 | 422> = [413];
    permanentRejections[Symbol.iterator] = () => [422 as const].values();
    const { sink } = offlineSink({ fetch: collector(() => 422).fetch, permanentRejections });

    sink([event("kept")]);
    await expect(sink.flush()).rejects.toThrow("HTTP 422");
    expect(messages(await sinkQueue().batch(10))).toEqual(["kept"]);
  });

  it("does not send refused events again that another tab has displaced", async () => {
    const { fetch, requests } = collector((sent) => (sent[0].startsWith("bad") ? 413 : 202));
    const { sink } = offlineSink({ fetch, batch: 1 });
    sink(Array.from({ length: 12 }, (_, index) => event(`bad ${index}`)));
    await expect(sink.flush()).rejects.toThrow("HTTP 413");
    await openQueue(JSON.stringify([URL, null]), 2).add([event("new 1"), event("new 2")]);
    requests.length = 0;
    await sink.close();
    expect(requests).toEqual([["new 1"], ["new 2"]]);
  });

  it("does not send the rest of a refused batch that another tab has removed meanwhile", async () => {
    const other = sinkQueue();
    const { fetch, requests } = collector(async (_sent, call) => {
      if (call > 1) return 202;
      await other.acknowledge(await other.batch(3));
      return 413;
    });
    const { sink } = offlineSink({ fetch });
    sink([event("one"), event("two"), event("three"), event("four")]);
    await sink.close();
    expect(requests).toEqual([["one", "two", "three", "four"], ["four"]]);
  });

  it.each([400, 413, 422])("keeps every event while the collector answers all requests with %s", async (status) => {
    let refusing = true;
    const { fetch, requests } = collector(() => (refusing ? status : 202));
    const { sink } = offlineSink({ fetch, batch: 50 });
    const all = Array.from({ length: 40 }, (_, index) => `event ${index}`);
    sink(all.map((msg) => event(msg)));
    await expect(sink.flush()).rejects.toThrow(`HTTP ${status}`);
    expect(requests.length).toBeLessThan(30);
    await expect(sink.flush()).rejects.toThrow(`HTTP ${status}`);
    expect(messages(await sinkQueue().batch(100))).toEqual(all);
    expect(sink.stats()).toMatchObject({ queued: 40, sent: 0, dropped: 0 });
    refusing = false;
    await sink.close();
    expect(await sinkQueue().batch(100)).toEqual([]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 40, dropped: 0 });
  });

  it("keeps the events refused after the collector starts to refuse everything", async () => {
    const { fetch } = collector((_sent, call) => (call === 1 ? 202 : 400));
    const { sink } = offlineSink({ fetch, batch: 1 });
    sink([event("one"), event("two"), event("three")]);
    await expect(sink.close()).rejects.toThrow("HTTP 400");
    expect(messages(await sinkQueue().batch(10))).toEqual(["two", "three"]);
    expect(sink.stats().dropped).toBe(0);
  });

  it("reaches events behind more refused ones than one delivery tries", async () => {
    const { fetch } = collector((sent) => (sent[0].startsWith("bad") ? 422 : 202));
    const { sink } = offlineSink({ fetch, batch: 1 });
    sink([...Array.from({ length: 12 }, (_, index) => event(`bad ${index}`)), event("good")]);
    await expect(sink.flush()).rejects.toThrow("HTTP 422");
    expect(sink.stats().sent).toBe(0);
    await expect(sink.close()).rejects.toThrow("HTTP 422");
    expect(sink.stats()).toMatchObject({ queued: 12, sent: 1, dropped: 0 });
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
    await expect(sink.flush()).rejects.toThrow("ack failed");
    expect(errors).toEqual(["ack failed"]);
    expect(messages(await sinkQueue().batch(10))).toEqual(["one"]);
    await sink.close();
    expect(requests).toEqual([["one"], ["one"]]);
  });

  it("does not send events that could not be stored, and says so to the caller", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValueOnce(new Error("quota exceeded"));
    const { fetch, requests } = collector();
    const { sink, errors } = offlineSink({ fetch });
    const write = sink([event("lost")]);
    await expect(sink.flush()).rejects.toThrow("quota exceeded");
    await expect(write).rejects.toThrow("quota exceeded");
    expect(errors).toEqual(["quota exceeded"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 0, dropped: 0 });
    await sink([event("stored")]);
    await sink.close();
    expect(requests).toEqual([["stored"]]);
  });

  it("lets the logger count each event that could not be stored once", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValueOnce(new Error("quota exceeded"));
    const { sink } = offlineSink({ fetch: collector().fetch, maxQueue: 2 });
    const logger = createLogger({ name: "app", sinks: [sink], onError: () => {} });
    // One write for all three, of which only two would fit.
    for (const msg of ["one", "two", "three"]) logger.info(msg);
    await logger.flush();
    expect(logger.stats().sinks[0].dropped).toEqual({
      queue_full: 0, delivery_failed: 0, closed: 0, redaction_failed: 0, sink_failed: 3,
    });
    for (const msg of ["four", "five", "six"]) logger.info(msg);
    await logger.flush();
    expect(logger.stats().sinks[0].dropped).toMatchObject({ queue_full: 1, delivery_failed: 0, sink_failed: 3 });
    await sink.close();
  });

  it("does not blame a call for a write it added nothing to", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValueOnce(new Error("quota exceeded"));
    const { sink } = offlineSink({ fetch: collector().fetch, redact: unreadable() });
    const write = sink([event("lost")]);
    expect(sink([event("unreadable")])).toBeUndefined();
    expect(sink.stats().droppedByReason.redaction_failed).toBe(1);
    await expect(write).rejects.toThrow("quota exceeded");
  });

  it("close rejects when an event could not be stored during the call, and can be retried", async () => {
    await sinkQueue().add([event("older")]);
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValueOnce(new Error("quota exceeded"));
    const { fetch, requests } = collector();
    const { sink } = offlineSink({ fetch });
    sink([event("lost")]);
    await expect(sink.close()).rejects.toThrow("quota exceeded");
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, dropped: 0 });
    sink([event("late")]);
    await sink.close();
    expect(requests).toEqual([["older"]]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1, droppedByReason: { closed: 1, delivery_failed: 0 } });
  });

  it("close can be retried after a failed delivery", async () => {
    const { fetch, requests } = collector((_sent, call) => (call === 1 ? 503 : 202));
    const { sink } = offlineSink({ fetch });
    sink([event("one")]);
    await expect(sink.close()).rejects.toThrow("HTTP 503");
    expect(sink.stats()).toMatchObject({ queued: 1, dropped: 0 });
    await sink.close();
    expect(requests).toEqual([["one"], ["one"]]);
    expect(sink.stats()).toMatchObject({ queued: 0, sent: 1 });
  });

  it("counts a failed delivery as a failed flush of the logger", async () => {
    const { sink } = offlineSink({ fetch: collector(() => 503).fetch });
    const onError = vi.fn();
    const logger = createLogger({ name: "app", sinks: [sink], onError });
    logger.info("one");
    await logger.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0][0])).toContain("HTTP 503");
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

  it("flush neither fails nor waits for events logged after the call", async () => {
    const answers = new Map<string, (status: number) => void>();
    const { fetch, requests } = collector(([msg]) => new Promise<number>((resolve) => answers.set(msg, resolve)));
    const { sink, errors } = offlineSink({ fetch, batch: 1 });
    sink([event("A")]);
    await vi.waitFor(() => expect(requests).toEqual([["A"]]));
    const flushed = sink.flush();
    sink([event("B")]);
    await vi.waitFor(() => expect(sink.stats().queued).toBe(1));
    answers.get("A")!(202);
    await flushed;
    await vi.waitFor(() => expect(requests).toEqual([["A"], ["B"]]));
    answers.get("B")!(503);
    await vi.waitFor(() => expect(errors).toEqual(["HTTP 503"]));
    expect(messages(await sinkQueue().batch(10))).toEqual(["B"]);
  });

  it("flush covers an event but not a later one that shares its write and its delivery", async () => {
    const answers = new Map<string, (status: number) => void>();
    const { fetch, requests } = collector(([msg]) =>
      msg === "first" ? 202 : new Promise<number>((resolve) => answers.set(msg, resolve))
    );
    const { sink, errors } = offlineSink({ fetch, batch: 1 });
    sink([event("first")]);
    const add = vi.spyOn(IndexedDbQueue.prototype, "add");
    sink([event("A")]);
    const flushed = sink.flush();
    sink([event("B")]);
    await vi.waitFor(() => expect(answers.has("A")).toBe(true));
    expect(add.mock.calls.some(([events]) => events.length > 1)).toBe(true);
    answers.get("A")!(202);
    await vi.waitFor(() => expect(answers.has("B")).toBe(true));
    await flushed; // B has no answer yet
    answers.get("B")!(503);
    await vi.waitFor(() => expect(errors).toEqual(["HTTP 503"]));
    expect(requests).toEqual([["first"], ["A"], ["B"]]);
  });

  it.each([
    [422, 1, [["backlog"], ["B"], ["A"]]], // a full batch is also sent without the flush
    [503, 1, [["backlog"], ["B"], ["A"]]],
    [422, 50, [["backlog", "A"]]],
    [503, 50, [["backlog", "A"]]],
  ])("flush ignores HTTP %s for a later event that another tab stored before its own (batch %s)", async (status, batch, expected) => {
    const other = sinkQueue();
    const { fetch, requests } = collector((sent) => (sent.includes("B") ? status : 202));
    const { sink } = offlineSink({ fetch, batch });
    await other.add([event("backlog")]);
    const tail = vi.spyOn(IndexedDbQueue.prototype, "tail");
    const add = IndexedDbQueue.prototype.add;
    vi.spyOn(IndexedDbQueue.prototype, "add").mockImplementationOnce(async function (this: IndexedDbQueue, ...args) {
      await tail.mock.results[0].value; // the flush has seen what was stored before it
      await other.add([event("B")]);
      return add.apply(this, args);
    });
    sink([event("A")]);
    await sink.flush();
    expect(requests).toEqual(expected);
    expect(messages(await other.batch(10))).toEqual(["B"]);
    // The interval timer or a later flush sends it.
    await expect(sink.flush()).rejects.toThrow(`HTTP ${status}`);
  });

  it.each(["flush", "close"] as const)("%s called while a batch is prepared waits for the events accepted from it", async (method) => {
    const { fetch, requests } = collector();
    const calls: Array<Promise<void>> = [];
    const onError = () => void calls.push(sink[method]());
    const { sink } = offlineSink({ fetch, redact: unreadable(), onError });
    sink([event("accepted"), event("unreadable")]);
    expect(calls).toHaveLength(1);
    await calls[0];
    expect(requests).toEqual([["accepted"]]);
    expect(await sinkQueue().batch(10)).toEqual([]);
  });

  it("close called while a batch is prepared rejects when the events accepted from it cannot be stored", async () => {
    vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValueOnce(new Error("quota exceeded"));
    const calls: Array<Promise<void>> = [];
    const onError = () => void calls.push(sink.close());
    const { sink } = offlineSink({ fetch: collector().fetch, redact: unreadable(), onError });
    void sink([event("accepted"), event("unreadable")]);
    await expect(calls[0]).rejects.toThrow("quota exceeded");
  });

  it.each<[string, Partial<HttpSinkOptions>, boolean, boolean]>([
    ["a flush", {}, true, false],
    ["a flush, with an onError that waits first,", {}, true, true],
    ["the interval timer", { flushIntervalMs: 1 }, false, false],
  ])("calls onError once when %s finds the store unreadable and onError flushes again", async (_name, options, flushes, waits) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("open failed");
    });
    const nested: Array<Promise<unknown>> = [];
    const onError = vi.fn(async () => {
      if (onError.mock.calls.length > 5) return; // ends the loop this guards against
      if (waits) await new Promise((resolve) => setTimeout(resolve, 1));
      nested.push(sink.flush().catch((error: Error) => error.message));
    });
    const { sink } = offlineSink({ fetch: collector().fetch, ...options, onError });
    if (flushes) await expect(sink.flush()).rejects.toThrow("open failed");
    await vi.waitFor(() => expect(nested).toHaveLength(1));
    expect(await nested[0]).toBe("open failed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onError).toHaveBeenCalledTimes(1);

    // A new failure, after the store could be read again, is reported again.
    open.mockRestore();
    await sink.flush();
    vi.spyOn(IndexedDbQueue.prototype, "tail").mockRejectedValue(new Error("read failed"));
    await expect(sink.flush()).rejects.toThrow("read failed");
    expect(onError).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(nested).toHaveLength(2));
    await nested[1];
  });

  it("flush tries its own events after a delivery that failed on later ones", async () => {
    const bad = Array.from({ length: 10 }, (_, index) => `bad ${index}`);
    let refusing = true;
    let answer!: (status: number) => void;
    const { fetch, requests } = collector(([msg]) => {
      if (msg === "later") return new Promise<number>((resolve) => (answer = resolve));
      return refusing ? 422 : 202;
    });
    const { sink } = offlineSink({ fetch, batch: 1 });
    // The next delivery goes on behind these ten and comes back to them last.
    sink(bad.map((msg) => event(msg)));
    await expect(sink.flush()).rejects.toThrow("HTTP 422");
    await sink([event("later")]);
    const later = sink.flush();
    await vi.waitFor(() => expect(answer).toBeDefined());
    vi.spyOn(IndexedDbQueue.prototype, "tail").mockResolvedValueOnce({ size: 11, lastId: 10 });
    const flushed = sink.flush();
    refusing = false;
    requests.length = 0;
    answer(503);
    await expect(later).rejects.toThrow("HTTP 503");
    await flushed;
    expect(requests).toEqual(bad.map((msg) => [msg]));
    expect(messages(await sinkQueue().batch(20))).toEqual(["later"]);
  });

  it("waits before it retries by itself, however many events arrive", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { fetch } = collector(() => 503);
    const { sink, errors } = offlineSink({ fetch, batch: 1, flushIntervalMs: 1 });
    sink([event("one")]);
    await vi.waitFor(() => expect(errors).toEqual(["HTTP 503"]));
    for (const msg of ["two", "three"]) sink([event(msg)]);
    await vi.waitFor(() => expect(sink.stats().queued).toBe(3));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await expect(sink.close()).rejects.toThrow("HTTP 503");
  });

  it("stores what onError, onDrop and fetch log before it is sent, without a request loop", async () => {
    let status = 503;
    const log = (msg: string) => sink([event(msg)]);
    const { fetch, requests } = collector(() => status);
    const { sink } = offlineSink({
      batch: 1,
      maxQueue: 4,
      fetch: (url, init) => {
        log("from fetch");
        return fetch(url, init);
      },
      onError: () => {
        log("from onError");
        void sink.flush();
      },
      onDrop: () => log("from onDrop"),
    });
    sink(["displaced", "one", "two", "three", "four"].map((msg) => event(msg)));
    await expect(sink.flush()).rejects.toThrow("HTTP 503");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests.length).toBeLessThanOrEqual(2);
    const kept = messages(await sinkQueue().batch(10));
    expect(kept).toHaveLength(4);
    expect(kept).toEqual(expect.arrayContaining(["from onDrop", "from fetch", "from onError"]));

    status = 202;
    requests.length = 0;
    await sink.flush();
    expect(requests.flat()).toEqual(kept);
    // What fetch logged during these requests waits for the interval timer.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests).toHaveLength(4);
    await sink.close();
  });

  it("calls onDrop for displaced events unless all of them were logged by callbacks", async () => {
    const diagnostics = [event("diagnostic 1"), event("diagnostic 2"), event("diagnostic 3")];
    await sinkQueue().add(diagnostics, new WeakSet(diagnostics));
    const onDrop = vi.fn();
    const { sink } = offlineSink({ fetch: collector().fetch, maxQueue: 3, onDrop });
    await sink([event("one"), event("two")]);
    expect(sink.stats().droppedByReason.queue_full).toBe(2);
    expect(onDrop).not.toHaveBeenCalled();
    await sink([event("three"), event("four")]);
    expect(onDrop.mock.calls).toEqual([[2, "queue_full"]]);
  });

  it("calls no onDrop for diagnostics that did not fit in the next write", async () => {
    const onDrop = vi.fn();
    const onError = () => void sink([event("diagnostic 1"), event("diagnostic 2")]);
    const { sink } = offlineSink({ fetch: collector().fetch, maxQueue: 2, redact: unreadable(), onError, onDrop });
    await sink([event("unreadable"), event("one")]);
    expect(sink.stats().droppedByReason).toMatchObject({ queue_full: 1, redaction_failed: 1 });
    expect(onDrop.mock.calls).toEqual([[1, "redaction_failed"]]);
    expect(messages(await sinkQueue().batch(10))).toEqual(["diagnostic 2", "one"]);
  });

  it("does not call onError when the removal of what a callback logged fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const diagnostic = event("diagnostic");
    await sinkQueue().add([diagnostic], new WeakSet([diagnostic]));
    vi.spyOn(IndexedDbQueue.prototype, "acknowledge").mockRejectedValueOnce(new Error("ack failed"));
    const { sink, errors } = offlineSink({ fetch: collector().fetch });
    await expect(sink.flush()).rejects.toThrow("ack failed");
    expect(errors).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("calls no callback again for the loss of what a callback logged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetch } = collector(() => 422);
    const onError = vi.fn(() => void sink([event("from onError")]));
    const onDrop = vi.fn(() => void sink([event("from onDrop")]));
    const { sink } = offlineSink({ fetch, batch: 1, flushIntervalMs: 1, permanentRejections: [422], onError, onDrop });
    sink([event("refused")]);
    await vi.waitFor(() => expect(sink.stats().droppedByReason.delivery_failed).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledTimes(1);
    await sink.close();
  });

  it("does not call onError again when the event it logged cannot be stored either", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const add = vi.spyOn(IndexedDbQueue.prototype, "add").mockRejectedValue(new Error("quota exceeded"));
    const onError = vi.fn(() => void sink([event("from onError")]));
    const { sink } = offlineSink({ fetch: collector().fetch, onError });
    sink([event("lost")]);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(add).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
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
