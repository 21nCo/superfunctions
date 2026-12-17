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

type StatsQuery = (window?: CollectWindow) => { evictions: EvictionStats };

function expectStats(
  source: { queryWithStats: StatsQuery } | { collectWithStats: StatsQuery },
  window: CollectWindow | undefined,
  expected: EvictionStats,
) {
  const result = "queryWithStats" in source ? source.queryWithStats(window) : source.collectWithStats(window);
  expect(result.evictions).toEqual(expected);
}

function addBreadcrumbsAt(collector: BreadcrumbCollector, ...timestamps: number[]) {
  for (const timestamp of timestamps) {
    clock.mockReturnValue(timestamp);
    collector.add({ type: "custom" });
  }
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
  addBreadcrumbsAt(collector, 300, 100, 100, 500, 250, 450);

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
  addBreadcrumbsAt(collector, 100);
  addBreadcrumbsAt(peer, 100);
  addBreadcrumbsAt(collector, 200);

  expectStats(collector, undefined, { count: 1, exact: true });
  expectStats(peer, undefined, noEvictions);
});

it("captures and counts evictions through a wrap even if the page replaces globals", () => {
  const collector = new BreadcrumbCollector(1);
  const { min, max } = Math;
  const { isNaN } = Number;
  const TimestampArray = globalThis.Float64Array;
  const unexpected = () => { throw new Error("called a replaced global"); };
  const timestamps = Array.from({ length: 515 }, (_, timestamp) => timestamp);

  try {
    Math.min = Math.max = Number.isNaN = unexpected;
    globalThis.Float64Array = new Proxy(TimestampArray, { construct: unexpected });
    addBreadcrumbsAt(collector, ...timestamps);
  } finally {
    Math.min = min;
    Math.max = max;
    Number.isNaN = isNaN;
    globalThis.Float64Array = TimestampArray;
  }

  const report = collector.collectWithStats({ since: 513, until: 514 });
  expect(report.events).toMatchObject([{ timestamp: 514 }]);
  expect(report.evictions).toEqual({ count: 1, exact: true });
  expectStats(collector, { until: 1 }, { count: 2, exact: true });
});

it("keeps capture and known counts when a malformed timestamp reaches an overwrite after a wrap", () => {
  const collector = new BreadcrumbCollector(1);
  addBreadcrumbsAt(collector, ...Array.from({ length: 512 }, (_, timestamp) => timestamp));

  const valueOf = vi.fn(() => { throw new Error("timestamp coerced"); });
  addBreadcrumbsAt(collector, { valueOf } as unknown as number, 600, 601);

  expect(valueOf).not.toHaveBeenCalled();
  expect(collector.collect()).toMatchObject([{ timestamp: 601 }]);
  const windows: [CollectWindow, EvictionStats][] = [
    [{ until: 1 }, { count: 2, exact: false }],
    [{ since: 600 }, { count: 1, exact: false }],
    [{ since: 601, until: 600 }, noEvictions],
  ];
  for (const [window, expected] of windows) expectStats(collector, window, expected);
});

it.each([
  ["read", 1, 0, true],
  ["push", 1, 1, false],
  ["clear", 0, 0, true],
  ["clear and push", 1, 1, true],
  ["throw", 0, 0, false],
  ["interrupt the retry", 0, 0, false],
] as const)("keeps the FIFO consistent when an evicted timestamp getter can %s", (operation, total, countAt200, exact) => {
  const buffer = new RingBuffer(1, { trackEvictions: true });
  let observed: CollectResult<{ timestamp: number }> | undefined;
  let retryReads = 0;
  const original = {
    get timestamp(): number {
      observed = buffer.queryWithStats();
      if (operation === "clear" || operation === "clear and push") buffer.clear();
      if (operation === "push" || operation === "clear and push") buffer.push({ timestamp: 200 });
      if (operation === "interrupt the retry") {
        buffer.push({
          get timestamp(): number {
            retryReads += 1;
            buffer.clear();
            buffer.push({ timestamp: 200 });
            return 150;
          },
        });
      }
      if (operation === "throw") throw new Error("timestamp unavailable");
      return 100;
    },
  };
  buffer.push(original);
  const replacement = { timestamp: 300 };
  buffer.push(replacement);

  expect(observed?.events[0]).toBe(original);
  expect(observed?.evictions).toEqual(noEvictions);
  expect(retryReads).toBe(operation === "interrupt the retry" ? 1 : 0);
  expect(buffer.queryWithStats()).toEqual({ events: [replacement], evictions: { count: total, exact } });
  expectStats(buffer, { since: 200, until: 200 }, { count: countAt200, exact });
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
  const windows: [CollectWindow | undefined, EvictionStats][] = [
    [undefined, { count: 514, exact: true }],
    [{ since: -Infinity }, { count: 513, exact: true }],
  ];
  for (const [window, expected] of windows) expectStats(buffer, window, expected);
});

it("keeps eviction tracking opt-in for standalone buffers", () => {
  const buffer = new RingBuffer(2);
  buffer.push({ get timestamp(): number { throw new Error("timestamp read"); } });
  expectStats(buffer, undefined, noEvictions);

  const retained = [{ timestamp: 2 }, { timestamp: 3 }];
  for (const event of retained) buffer.push(event);
  expect(buffer.queryWithStats()).toEqual({ events: retained, evictions: { count: 0, exact: false } });
  expectStats(buffer, { since: 3, until: 2 }, noEvictions);
  expect(Reflect.get(buffer, "evictionHistory")).toBeUndefined();

  buffer.clear();
  expectStats(buffer, undefined, noEvictions);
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
    expectStats(collector, undefined, noEvictions);

    clock.mockReturnValue(300);
    await fetch("/second");
    const report = collector.collectWithStats({ since: 100, until: 300 });
    expect(report).toEqual({ events: collector.collect(), evictions: { count: 1, exact: true } });
    expect(report.events).toMatchObject([{ kind: "network", timestamp: 300, url: "/second" }]);
    expectStats(collector, { until: 100 }, { count: 1, exact: true });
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
