// @vitest-environment jsdom
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  BreadcrumbCollector,
  ConsoleCollector,
  ErrorCollector,
  NetworkCollector,
  RingBuffer,
  WebSocketCollector,
  type BreadcrumbEvidenceEvent,
  type CollectResult,
  type CollectWindow,
  type EvictionStats,
} from "../src/index.js";

// Some collectors capture Date.now at import so later page patches cannot run.
const clock = vi.hoisted(() => vi.spyOn(Date, "now"));
afterAll(() => clock.mockRestore());
afterEach(() => vi.unstubAllGlobals());

const noEvictions: EvictionStats = { count: 0, exact: true };

function expectStats(buffer: RingBuffer<{ timestamp: number }>, window: CollectWindow, expected: EvictionStats) {
  expect(buffer.queryWithStats(window).evictions).toEqual(expected);
}

it.each([
  [999, 0],
  [1000, 1],
  [2000, 1],
  [2001, 0],
])("distinguishes an evicted observation at %i with identical retained observations", (time, count) => {
  const collector = new BreadcrumbCollector(500);
  const window = { since: 1000, until: 2000 };
  clock.mockReturnValue(time);
  collector.addUser("local-only", "overwritten observation");
  clock.mockReturnValue(1500);
  for (let index = 0; index < 500; index += 1) {
    collector.add({ type: "user", message: `observation ${index}`, data: { action: index === 0 ? "local-only" : "include" } });
  }

  const report: CollectResult<BreadcrumbEvidenceEvent> = collector.collectWithStats(window);
  expect(report.events).toEqual(collector.collect(window));
  expect(report.events.map(({ timestamp, message }) => [timestamp, message])).toEqual(
    Array.from({ length: 500 }, (_, index) => [1500, `observation ${index}`]),
  );
  // A consumer can filter retained rows, but cannot apply its filter to an eviction.
  expect(report.events.filter((event) => event.data?.action !== "local-only")).toHaveLength(499);
  expect(report.evictions).toEqual({ count, exact: true });
});

it("counts duplicate and backward capture times without consuming history or sorting retained events", () => {
  const collector = new BreadcrumbCollector(3);
  for (const timestamp of [300, 100, 100, 500, 250, 450]) {
    clock.mockReturnValue(timestamp);
    collector.add({ type: "custom" });
  }

  const windows: [CollectWindow, number[], number][] = [
    [{ since: 100, until: 100 }, [], 2],
    [{ since: 250 }, [500, 250, 450], 1],
    [{ until: 300 }, [250], 3],
    [{ since: 501, until: 499 }, [], 0],
    [{ since: -Infinity, until: Infinity }, [500, 250, 450], 3],
    [{ since: 100, until: 100 }, [], 2],
  ];
  for (const [window, timestamps, count] of windows) {
    const { events, evictions } = collector.collectWithStats(window);
    expect(events.map((event) => event.timestamp)).toEqual(timestamps);
    expect(evictions).toEqual({ count, exact: true });
  }

  for (const window of [{ since: NaN }, { until: "300" as unknown as number }]) {
    expect(() => collector.collect(window)).toThrow(RangeError);
    expect(() => collector.collectWithStats(window)).toThrow(RangeError);
  }
  const zero = new BreadcrumbCollector(0);
  zero.add({ type: "custom" });
  for (const empty of [zero, new BreadcrumbCollector(3)]) {
    expect(empty.collectWithStats()).toEqual({ events: [], evictions: noEvictions });
  }
});

it("keeps eviction history separate for live collectors", () => {
  const collector = new BreadcrumbCollector(1);
  const peer = new BreadcrumbCollector(1);
  clock.mockReturnValue(100);
  collector.add({ type: "custom" });
  peer.add({ type: "custom" });
  clock.mockReturnValue(200);
  collector.add({ type: "custom" });

  expect(collector.collectWithStats().evictions).toEqual({ count: 1, exact: true });
  expect(peer.collectWithStats().evictions).toEqual(noEvictions);
});

it("captures and counts evictions through a wrap even if the page replaces globals", () => {
  const collector = new BreadcrumbCollector(1);
  const { min, max } = Math;
  const { isNaN } = Number;
  const TimestampArray = globalThis.Float64Array;
  const unexpected = () => { throw new Error("called a replaced global"); };

  try {
    Math.min = Math.max = Number.isNaN = unexpected;
    globalThis.Float64Array = new Proxy(TimestampArray, { construct: unexpected });
    for (let timestamp = 0; timestamp <= 514; timestamp += 1) {
      clock.mockReturnValue(timestamp);
      collector.add({ type: "custom" });
    }
  } finally {
    Math.min = min;
    Math.max = max;
    Number.isNaN = isNaN;
    globalThis.Float64Array = TimestampArray;
  }

  const report = collector.collectWithStats({ since: 513, until: 514 });
  expect(report.events).toMatchObject([{ timestamp: 514 }]);
  expect(report.evictions).toEqual({ count: 1, exact: true });
  expect(collector.collectWithStats({ until: 1 }).evictions).toEqual({ count: 2, exact: true });
});

it("keeps capture and known counts when a malformed timestamp reaches an overwrite after a wrap", () => {
  const collector = new BreadcrumbCollector(1);
  for (let timestamp = 0; timestamp <= 511; timestamp += 1) {
    clock.mockReturnValue(timestamp);
    collector.add({ type: "custom" });
  }

  const valueOf = vi.fn(() => { throw new Error("timestamp coerced"); });
  clock.mockReturnValue({ valueOf } as unknown as number);
  collector.add({ type: "custom" });
  for (const timestamp of [600, 601]) {
    clock.mockReturnValue(timestamp);
    collector.add({ type: "custom" });
  }

  expect(valueOf).not.toHaveBeenCalled();
  expect(collector.collect()).toMatchObject([{ timestamp: 601 }]);
  expect(collector.collectWithStats({ until: 1 }).evictions).toEqual({ count: 2, exact: false });
  expect(collector.collectWithStats({ since: 600 }).evictions).toEqual({ count: 1, exact: false });
  expect(collector.collectWithStats({ since: 601, until: 600 }).evictions).toEqual(noEvictions);
});

it.each(["read", "push", "clear", "throw"] as const)("keeps the FIFO consistent when an evicted timestamp getter can %s", (operation) => {
  const buffer = new RingBuffer(1, { trackEvictions: true });
  let observed: CollectResult<{ timestamp: number }> | undefined;
  const original = {
    get timestamp(): number {
      observed = buffer.queryWithStats();
      if (operation === "push") buffer.push({ timestamp: 200 });
      if (operation === "clear") buffer.clear();
      if (operation === "throw") throw new Error("timestamp unavailable");
      return 100;
    },
  };
  buffer.push(original);
  const replacement = { timestamp: 300 };
  buffer.push(replacement);

  expect(observed?.events[0]).toBe(original);
  expect(observed?.evictions).toEqual(noEvictions);
  const expected = {
    read: { count: 1, exact: true },
    push: { count: 0, exact: false },
    clear: noEvictions,
    throw: { count: 0, exact: false },
  };
  expect(buffer.queryWithStats()).toEqual({ events: [replacement], evictions: expected[operation] });
  buffer.clear();
  expectStats(buffer, {}, noEvictions);
});

it("keeps the first overwrite exact even if the page replaces the timestamp array constructor before import", async () => {
  const construct = vi.fn(() => { throw new RangeError("timestamp array allocation failed"); });
  vi.resetModules();
  vi.stubGlobal("Float64Array", new Proxy(Float64Array, { construct }));
  const { RingBuffer: FreshRingBuffer } = await import("../src/utils/ring-buffer.js");
  const buffer = new FreshRingBuffer(1, { trackEvictions: true });
  buffer.push({ timestamp: 100 });
  buffer.push({ timestamp: 200 });

  expect(construct).not.toHaveBeenCalled();
  expect(buffer.queryWithStats()).toEqual({ events: [{ timestamp: 200 }], evictions: { count: 1, exact: true } });
});

it("retains only 512 numeric timestamps and a scalar summary on repeated wraps", () => {
  const buffer = new RingBuffer<{ timestamp: number; message: string }>(1, { trackEvictions: true });
  buffer.push({ timestamp: 0, message: "overwritten" });
  expect(Reflect.get(buffer, "evictionHistory")).toBeUndefined();
  for (let timestamp = 1; timestamp <= 1600; timestamp += 1) {
    buffer.push({ timestamp, message: "observation" });
  }

  const history = Reflect.get(buffer, "evictionHistory");
  expect(Object.values(history.recent)).toHaveLength(512);
  expect(Object.values(history.recent).every((value) => typeof value === "number")).toBe(true);
  expect(Object.values(history).filter((value) => typeof value !== "number")).toEqual([history.recent]);
  const wrappedWindows: [CollectWindow, EvictionStats][] = [
    [{ since: 1088, until: 1599 }, { count: 512, exact: true }],
    [{}, { count: 1600, exact: true }],
    [{ until: -1 }, noEvictions],
    [{ since: 0, until: 1087 }, { count: 1088, exact: true }],
    [{ since: 1087, until: 1088 }, { count: 1, exact: false }],
  ];
  for (const [window, expected] of wrappedWindows) expectStats(buffer, window, expected);

  // Seed the aged count near its ceiling to exercise saturation without billions of writes.
  history.olderCount = Number.MAX_SAFE_INTEGER - 1;
  const saturated = { count: Number.MAX_SAFE_INTEGER, exact: false };
  expectStats(buffer, {}, saturated);
  buffer.push({ timestamp: 1601, message: "observation" });
  buffer.push({ timestamp: 1602, message: "observation" });
  expectStats(buffer, { until: 1089 }, saturated);
  expectStats(buffer, { since: 1090 }, { count: 512, exact: true });

  buffer.clear();
  expect(Reflect.get(buffer, "evictionHistory")).toBeUndefined();
  expect(buffer.queryWithStats({ since: 1089 })).toEqual({ events: [], evictions: noEvictions });
});

it("matches unordered timestamps only with both bounds omitted, even after history wraps", () => {
  const buffer = new RingBuffer(1, { trackEvictions: true });
  buffer.push({ timestamp: NaN });
  for (let timestamp = 0; timestamp <= 513; timestamp += 1) buffer.push({ timestamp });
  expect(buffer.queryWithStats().evictions).toEqual({ count: 514, exact: true });
  expect(buffer.queryWithStats({ since: -Infinity }).evictions).toEqual({ count: 513, exact: true });
});

it("keeps eviction tracking opt-in for standalone buffers", () => {
  const buffer = new RingBuffer(2);
  buffer.push({ get timestamp(): number { throw new Error("timestamp read"); } });
  expect(buffer.queryWithStats().evictions).toEqual(noEvictions);

  const retained = [{ timestamp: 2 }, { timestamp: 3 }];
  for (const event of retained) buffer.push(event);
  expect(buffer.queryWithStats()).toEqual({ events: retained, evictions: { count: 0, exact: false } });
  expect(buffer.queryWithStats({ since: 3, until: 2 }).evictions).toEqual(noEvictions);
  expect(Reflect.get(buffer, "evictionHistory")).toBeUndefined();

  buffer.clear();
  expect(buffer.queryWithStats().evictions).toEqual(noEvictions);
});

const delegates = {
  console() {
    const collector = new ConsoleCollector(1);
    return { collector, observe: () => collector.record("info", 1) };
  },
  error() {
    const collector = new ErrorCollector(1);
    return { collector, observe: () => window.dispatchEvent(new ErrorEvent("error", { message: "benign" })) };
  },
  websocket() {
    class LocalSocket extends EventTarget {
      readonly url = "ws://example.test";
      readonly readyState = 1;
      send(_message: string): void {}
    }
    vi.stubGlobal("WebSocket", LocalSocket);
    const collector = new WebSocketCollector(1);
    return { collector, observe: () => new WebSocket("ws://example.test").send("benign") };
  },
};

it.each(Object.entries(delegates))("reports FIFO eviction through the %s collector", (kind, create) => {
  const { collector, observe } = create();
  collector.start();
  try {
    for (const timestamp of [100, 200]) {
      clock.mockReturnValue(timestamp);
      observe();
    }
    const window = { since: 100, until: 200 };
    const report = collector.collectWithStats(window);
    expect(report.events).toMatchObject([{ kind, timestamp: 200 }]);
    expect(report.events).toEqual(collector.collect(window));
    expect(report.evictions).toEqual({ count: 1, exact: true });
  } finally {
    collector.stop();
  }
});

it("keeps network history across stop/start and counts only observations admitted to the buffer", async () => {
  const fetchStub = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetchStub);
  const collector = new NetworkCollector(1, { blockUrls: ["/ignore"] });
  let settle!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { settle = resolve; });
  collector.start();
  try {
    clock.mockReturnValue(100);
    await fetch("/first");
    clock.mockReturnValue(200);
    fetchStub.mockReturnValueOnce(response);
    const pending = fetch("/pending");
    await fetch("/ignore");
    expect(collector.collectWithStats().evictions).toEqual(noEvictions);

    clock.mockReturnValue(300);
    await fetch("/second");
    const report = collector.collectWithStats({ since: 100, until: 300 });
    expect(report).toEqual({ events: collector.collect(), evictions: { count: 1, exact: true } });
    expect(report.events).toMatchObject([{ kind: "network", timestamp: 300, url: "/second" }]);
    expect(collector.collectWithStats({ until: 100 }).evictions).toEqual({ count: 1, exact: true });
    collector.stop();
    await fetch("/while-stopped");
    collector.start();
    settle(new Response("ok"));
    await pending;
    expect(collector.collectWithStats()).toEqual(report);
    collector.clear();
    expect(collector.collectWithStats()).toEqual({ events: [], evictions: noEvictions });
  } finally {
    collector.stop();
    settle(new Response("ok"));
  }
});
