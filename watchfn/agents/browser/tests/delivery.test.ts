import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserClient } from "../src/index";

beforeEach(() => {
  vi.stubGlobal("window", { location: { href: "https://app.test/path", pathname: "/path" } });
  vi.stubGlobal("navigator", { userAgent: "test-browser" });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const setup = (options = {}) => new BrowserClient({ endpoint: "https://watch.test/ingest", projectId: "project", autoTrack: false,
  retryDelayMs: 0, retries: 0, onError: vi.fn(), ...options });

it("joins concurrent flushes and preserves events added while delivery is pending", async () => {
  let release!: (response: Response) => void;
  const fetchMock = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup();
  const properties = { count: 1 };
  client.track("first", properties); properties.count = 2;
  const first = client.flush();
  expect(client.flush()).toBe(first);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  client.track("second");
  expect(client.pendingCount).toBe(2);
  release(new Response(null, { status: 202 }));
  await first;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)[0].properties).toEqual({ count: 1 });
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)[0].name).toBe("second");
  expect(client.pendingCount).toBe(0);
});

it.each([408, 429, 500, 503])("retries transient HTTP %s with bounded attempts and retained batch", async status => {
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ retries: 1 }); client.track("event");
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
  expect(client.pendingCount).toBe(0);
});

it("retains exhausted network failures and permits explicit recovery", async () => {
  const errors = vi.fn();
  const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ retries: 2, onError: errors }); client.track("event");
  await expect(client.flush()).rejects.toThrow("offline");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(client.pendingCount).toBe(1);
  expect(errors).toHaveBeenCalledTimes(1);
  fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
  await client.flush(); expect(client.pendingCount).toBe(0);
});

it("does not retry terminal statuses and reads refreshed authentication on recovery", async () => {
  let key = "expired";
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ retries: 5, apiKey: () => key, headers: { "x-custom": "value" } });
  client.track("event"); await expect(client.flush()).rejects.toMatchObject({ status: 401 });
  expect(fetchMock).toHaveBeenCalledTimes(1); expect(client.pendingCount).toBe(1);
  key = "valid"; await client.flush();
  expect(fetchMock.mock.calls[0][1].headers.get("authorization")).toBe("Bearer expired");
  expect(fetchMock.mock.calls[1][1].headers.get("authorization")).toBe("Bearer valid");
  expect(fetchMock.mock.calls[1][1].headers.get("x-custom")).toBe("value");
});

it("times out, aborts fetch, and retains the unacknowledged event", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(() => new Promise(() => {})); vi.stubGlobal("fetch", fetchMock);
  const client = setup({ timeoutMs: 20 }); client.track("event");
  const result = expect(client.flush()).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(20); await result;
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  expect(client.pendingCount).toBe(1);
});

it("bounds queues without discarding previously accepted events and supports retryable close", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ maxQueueSize: 1 }); client.track("first");
  expect(() => client.track("overflow")).toThrow("queue is full");
  await expect(client.close()).rejects.toMatchObject({ status: 503 });
  expect(client.pendingCount).toBe(1);
  expect(() => client.track("closed")).toThrow("closed");
  await client.close(); expect(client.pendingCount).toBe(0);
});

it("bounds batches by bytes and rejects oversized/circular events synchronously", async () => {
  const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 202 })); vi.stubGlobal("fetch", fetchMock);
  const client = setup({ batchSize: 500 });
  expect(() => client.track("large", { value: "😀".repeat(17000) })).toThrow("64 KiB");
  const cycle: any = {}; cycle.self = cycle;
  expect(() => client.track("cycle", cycle)).toThrow();
  for (let i = 0; i < 30; i++) client.track("event", { value: "a".repeat(60000) });
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [, options] of fetchMock.mock.calls) expect(new TextEncoder().encode(options.body).length).toBeLessThanOrEqual(1024 * 1024);
});

it("disconnects RUM observers on close and isolates error callback exceptions", async () => {
  const disconnect = vi.fn();
  vi.stubGlobal("PerformanceObserver", class { observe() {} disconnect = disconnect; });
  vi.stubGlobal("document", { referrer: "", title: "page" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
  const client = setup({ autoTrack: true, onError: () => { throw new Error("callback failure"); } });
  await expect(client.close()).rejects.toMatchObject({ status: 503 });
  expect(disconnect).toHaveBeenCalledTimes(3); expect(client.pendingCount).toBe(1);
});

it("validates delivery limits and honors explicit zero sampling", async () => {
  expect(() => setup({ retries: -1 })).toThrow("Invalid retries");
  expect(() => setup({ timeoutMs: 0 })).toThrow("Invalid timeoutMs");
  expect(() => setup({ sampleRate: NaN })).toThrow("sampleRate");
  const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
  const client = setup({ sampleRate: 0 }); client.track("ignored"); await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("captures canonical envelopes without a DOM or RUM sampling and awaits acknowledgment", async () => {
  vi.stubGlobal("window", undefined);
  let release!: (response: Response) => void;
  const fetchMock = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ sampleRate: 0 });
  const event = { id: "report", type: "bug_report", report: { title: "Before" }, context: { nested: true } };
  let resolved = false;
  const pending = client.capture(event).then(() => { resolved = true; });
  event.report.title = "After";
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(resolved).toBe(false);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual([{ ...event, report: { title: "Before" } }]);
  release(new Response(null, { status: 202 }));
  await pending;
  expect(client.pendingCount).toBe(0);
});

it("rejects invalid capture admission and retains failed delivery for flush recovery", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 202 })));
  const client = setup({ maxQueueSize: 1 });
  await expect(client.capture({ id: "retained" })).rejects.toMatchObject({ status: 503 });
  await expect(client.capture({ id: "overflow" })).rejects.toThrow("queue is full");
  expect(client.pendingCount).toBe(1);
  await client.flush();
  await expect(client.capture({ value: "x".repeat(65536) })).rejects.toThrow("64 KiB");
  const cycle: any = {}; cycle.self = cycle;
  await expect(client.capture(cycle)).rejects.toThrow();
  await expect(client.capture(null as any)).rejects.toThrow("object");
  await client.close();
  await expect(client.capture({ id: "closed" })).rejects.toThrow("closed");
});

it("does not lose a capture admitted while a preceding drain is settling", async () => {
  const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup();
  // drain() resolves synchronously for an empty queue; capture joins the still
  // registered pending promise before its finally callback clears ownership.
  const empty = client.flush();
  let captured!: Promise<void>;
  await Promise.resolve().then(() => { captured = client.capture({ id: "late" }); });
  await Promise.all([empty, captured]);
  expect(client.pendingCount).toBe(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([400, 409, 413, 422])("removes a batch permanently rejected with HTTP %s and keeps delivering later events", async status => {
  const errors = vi.fn();
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ retries: 3, onError: errors });
  await expect(client.capture({ id: "refused" })).rejects.toMatchObject({ name: "BrowserDeliveryRejectedError", status, count: 1 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(client.pendingCount).toBe(0);
  expect(client.rejectedCount).toBe(1);
  client.track("later"); await client.flush();
  await client.capture({ id: "after" });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(client.pendingCount).toBe(0);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)[0].name).toBe("later");
});

it("reports an automatic rejected batch to onError and resolves captures already acknowledged", async () => {
  const errors = vi.fn();
  let release!: (response: Response) => void;
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ batchSize: 1, onError: errors });
  const delivered = client.capture({ id: "first" });
  client.track("bad");
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  release(new Response(null, { status: 400 }));
  await delivered;
  expect(errors).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledWith(expect.objectContaining({ name: "BrowserDeliveryRejectedError", status: 400 }));
  expect(client.pendingCount).toBe(0);
});

it("isolates the invalid event of a refused batch and still delivers its valid co-batched events", async () => {
  const errors = vi.fn();
  const delivered: string[] = [];
  // Like the server, refuse a whole batch when any event lacks a name.
  const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
    const events = JSON.parse(init.body as string);
    if (events.some((event: any) => !event.name)) return new Response(null, { status: 400 });
    delivered.push(...events.map((event: any) => event.name));
    return new Response(null, { status: 202 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ onError: errors });
  const first = client.capture({ name: "valid-1" });
  const nameless = client.capture({ id: "nameless" });
  const last = client.capture({ name: "valid-2" });
  await expect(nameless).rejects.toMatchObject({ name: "BrowserDeliveryRejectedError", status: 400, count: 1 });
  await expect(first).resolves.toBeUndefined();
  await expect(last).resolves.toBeUndefined();
  expect(delivered.sort()).toEqual(["valid-1", "valid-2"]);
  expect(client.rejectedCount).toBe(1);
  expect(client.pendingCount).toBe(0);
  expect(errors).toHaveBeenCalledTimes(1);
});

it("keeps events queued when a transient failure interrupts isolating a refused batch", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 400 })) // [a, b, c] refused
    .mockResolvedValueOnce(new Response(null, { status: 202 })) // [a, b] accepted
    .mockResolvedValueOnce(new Response(null, { status: 503 })) // [c] transient
    .mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup();
  client.track("a"); client.track("b"); client.track("c");
  await expect(client.flush()).rejects.toMatchObject({ status: 503 });
  // Only the acknowledged half left the queue; the transient remainder is retried.
  expect(client.pendingCount).toBe(1);
  await client.flush();
  expect(JSON.parse(fetchMock.mock.calls[3][1].body).map((event: any) => event.name)).toEqual(["c"]);
  expect(client.pendingCount).toBe(0);
});

it("does not treat a redirected ingestion response as delivery", async () => {
  const errors = vi.fn();
  const login = new Response("<html>login</html>", { status: 200 });
  Object.defineProperty(login, "redirected", { value: true });
  const fetchMock = vi.fn().mockResolvedValueOnce(login).mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = setup({ retries: 3, onError: errors });
  await expect(client.capture({ name: "kept" })).rejects.toThrow("redirected");
  expect(fetchMock.mock.calls[0][1].redirect).toBe("error");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(client.pendingCount).toBe(1);
  await client.flush();
  expect(client.pendingCount).toBe(0);
});
