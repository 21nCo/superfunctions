import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEY_DECISION_EVENT_TYPE,
  KEY_DECISION_EVENT_VERSION,
  KEY_DECISION_STAGES,
  createKeyDecisionEvent,
  createLogger,
  fromKeyDecisionLogEvent,
  sample,
  serverLogger,
  sinkHttp,
  toKeyDecisionLogEvent,
  validateKeyDecisionEvent,
  type HttpSinkOptions,
  type KeyDecisionEvent,
  type LogEvent,
  type Logger,
  type Sink,
} from "../index.js";

const URL = "https://logs.example.com/ingest";
const NONE = { queue_full: 0, delivery_failed: 0, closed: 0, redaction_failed: 0 };

interface Fixtures {
  valid: Array<{ name: string; event: KeyDecisionEvent; logEvent: LogEvent; received?: KeyDecisionEvent }>;
  refused: Array<{ name: string; event: unknown; issues: Array<{ code: string; path: string }> }>;
}
const fixtures = JSON.parse(readFileSync(new globalThis.URL("../../conformance/key-decision-events.json", import.meta.url), "utf8")) as Fixtures;
const { valid, refused } = fixtures;
const DENIED = valid.find(({ name }) => name === "quota-deny")!.event;

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const http = (options: Partial<HttpSinkOptions> = {}) =>
  sinkHttp({ url: URL, fetch: async () => ({ ok: true, status: 200 }), onError: () => {}, ...options });
/** What a producer does: decide, send the event, return the decision */
const decide = (logger: Logger, event = DENIED) => {
  logger.warn(event.eventType, { keyDecision: event });
  return event.decision;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("key-decision fixtures", () => {
  it("cover the current contract version and every stage", () => {
    expect(fixtures).toMatchObject({ eventType: KEY_DECISION_EVENT_TYPE, versions: [KEY_DECISION_EVENT_VERSION] });
    expect(new Set(valid.map(({ event }) => event.stage))).toEqual(new Set(KEY_DECISION_STAGES));
  });

  it.each(valid)("$name round-trips from producer to consumer", ({ event, logEvent }) => {
    const { version: _version, eventType: _eventType, ...input } = event;
    const built = createKeyDecisionEvent(input);
    expect(built).toEqual(event);
    expect(wire(toKeyDecisionLogEvent(built))).toEqual(logEvent);
    expect(fromKeyDecisionLogEvent(wire(logEvent))).toEqual({ valid: true, event, issues: [] });
  });

  it.each(valid)("$name reaches a consumer through a logger and sinkHttp", async ({ event, received }) => {
    const bodies: string[] = [];
    const sink = http({
      fetch: async (_url, init) => {
        bodies.push(init.body);
        return { ok: true, status: 200 };
      },
    });
    const logger = createLogger({ name: "producer", sinks: [sink] });
    decide(logger, event);
    await logger.flush();
    const { events } = JSON.parse(bodies[0]) as { events: LogEvent[] };
    expect(fromKeyDecisionLogEvent(events[0])).toEqual({ valid: true, event: received ?? event, issues: [] });
  });

  it.each(refused)("$name is refused with its issues", ({ event, issues }) => {
    const wrapped = { ...valid[0].logEvent, ctx: { keyDecision: event } };
    for (const result of [validateKeyDecisionEvent(event), fromKeyDecisionLogEvent(wrapped)]) {
      expect(result.valid).toBe(false);
      expect(result.issues.map(({ code, path }) => ({ code, path }))).toEqual(issues);
    }
  });
});

describe("telemetry loss", () => {
  it("counts events that a full queue, a failed delivery and a closed sink dropped", async () => {
    let reply = { ok: false, status: 503 };
    const sink = http({ maxQueue: 2, retry: { attempts: 2, backoffMs: 0 }, fetch: async () => reply });
    const logger = createLogger({ name: "producer", sinks: [sink] });
    for (let index = 0; index < 5; index++) decide(logger);
    expect(sink.stats()).toMatchObject({ dropped: 3, droppedByReason: { ...NONE, queue_full: 3 } });

    await logger.flush();
    reply = { ok: true, status: 200 };
    decide(logger);
    await sink.close();
    decide(logger);
    const droppedByReason = { queue_full: 3, delivery_failed: 2, closed: 1, redaction_failed: 0 };
    expect(sink.stats()).toMatchObject({ sent: 1, dropped: 6, droppedByReason });
    expect(logger.stats()).toEqual({
      dropped: 0,
      sinks: [{ sink: "httpSink", pending: 0, failedFlushes: 0, dropped: { ...droppedByReason, sink_failed: 0 } }],
    });
  });

  it("shows the losses of the HTTP sink that serverLogger creates", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 401 }));
    const logger = serverLogger({ name: "producer", url: URL });
    decide(logger);
    await logger.flush();
    expect(logger.stats().sinks.map(({ dropped }) => dropped.delivery_failed)).toEqual([0, 1]);
  });

  it("counts failing sinks, stages and flushes across child loggers, but not sampled events", async () => {
    const throws: Sink = () => {
      throw new Error("test failure");
    };
    const rejects: Sink = Object.assign(() => Promise.reject(new Error("test failure")), { flush: () => Promise.reject(new Error("test failure")) });
    let failing = false;
    const stage = (event: LogEvent) => {
      if (failing) throw new Error("test failure");
      return event;
    };
    const logger = createLogger({ name: "producer", level: "debug", pipeline: [stage, sample({ debug: 0 })], sinks: [throws, rejects], onError: () => {} });
    decide(logger);
    decide(logger.child({ name: "child" }));
    logger.debug("sampled out");
    failing = true;
    decide(logger);
    await logger.flush();

    const dropped = { ...NONE, sink_failed: 2 };
    expect(logger.stats()).toEqual({
      dropped: 1,
      sinks: [
        { sink: "throws", pending: 0, failedFlushes: 0, dropped },
        { sink: expect.any(String), pending: 0, failedFlushes: 1, dropped },
      ],
    });
    expect(logger.child({ name: "child" }).stats()).toEqual(logger.stats());
  });

  it("keeps the same size and no event content however many events are lost", () => {
    const sink = http({ maxQueue: 1, fetch: () => new Promise(() => {}) });
    const logger = createLogger({ name: "producer", sinks: [sink, () => Promise.reject(new Error(DENIED.identity.keyId))], onError: () => {} });
    const shape = () => JSON.stringify(logger.stats()).replace(/\d+/g, "0");
    const before = shape();
    for (let index = 0; index < 500; index++) decide(logger, { ...DENIED, category: `category_${index}` });
    expect(sink.stats().dropped).toBeGreaterThan(0);
    expect(shape()).toBe(before);
  });

  it("counts events for entries that are not functions, and a repeated sink once", () => {
    const fine: Sink = () => {};
    const logger = createLogger({ name: "producer", sinks: [undefined, fine, {}, fine] as unknown as Sink[], onError: () => {} });
    decide(logger);
    expect(logger.stats().sinks.map(({ sink, dropped }) => [sink, dropped.sink_failed])).toEqual([["invalidSink", 2], ["fine", 0]]);
  });

  it("reads the counts of a custom sink, and survives one whose stats fail", async () => {
    const onError = vi.fn();
    const sink = (stats: () => unknown): Sink => Object.assign(() => {}, { stats });
    const sinks = [
      sink(() => ({ droppedByReason: { queue_full: 4, closed: "many", delivery_failed: Number.NaN, redaction_failed: -1, [DENIED.identity.keyId!]: 1 } })),
      sink(() => {
        throw new Error("test failure");
      }),
      sink(() => Promise.reject(new Error("test failure"))),
      sink(() => undefined),
    ];
    const stats = createLogger({ name: "producer", sinks, onError }).stats();
    const none = { ...NONE, sink_failed: 0 };
    expect(stats.sinks.map(({ dropped }) => dropped)).toEqual([{ ...none, queue_full: 4 }, none, none, none]);
    expect(onError).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve)); // an unhandled rejection would fail the run
  });
});

describe("a failing sink", () => {
  const failures: ReadonlyArray<readonly [string, Sink, { pending: number; failed: number }]> = [
    ["throws", () => { throw new Error("test failure"); }, { pending: 0, failed: 1 }],
    ["rejects", () => Promise.reject(new Error("test failure")), { pending: 0, failed: 1 }],
    ["never settles", () => new Promise<void>(() => {}), { pending: 1, failed: 0 }],
    ["cannot deliver", http({ fetch: () => { throw new Error("test failure"); }, batch: 1 }), { pending: 0, failed: 0 }],
  ];

  it.each(failures)("that %s does not change the decision, which awaits no sink", async (_name, sink, { pending, failed }) => {
    const received: LogEvent[] = [];
    const logger = createLogger({ name: "producer", sinks: [sink, (batch) => void received.push(...batch)], onError: () => {} });
    // No await: the decision and the other sink's event are there before any promise can settle.
    expect(decide(logger)).toBe("deny");
    expect(fromKeyDecisionLogEvent(received[0])).toEqual({ valid: true, event: DENIED, issues: [] });

    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.stats().sinks[0]).toMatchObject({ pending, dropped: { sink_failed: failed } });
  });

  it("stays contained when async error and drop handlers reject", async () => {
    const unhandled: unknown[] = [];
    const listeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection").on("unhandledRejection", (reason) => unhandled.push(reason));
    try {
      const rejects = async () => {
        throw new Error("test handler failure");
      };
      const sink = http({ fetch: async () => ({ ok: false, status: 401 }), onError: rejects, onDrop: rejects });
      const throws: Sink = () => {
        throw new Error("test failure");
      };
      const logger = createLogger({ name: "producer", sinks: [throws, sink], onError: rejects });
      expect(decide(logger)).toBe("deny");
      await logger.flush();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(logger.stats().sinks.map(({ dropped }) => dropped)).toMatchObject([{ sink_failed: 1 }, { delivery_failed: 1 }]);
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of listeners) process.on("unhandledRejection", listener);
    }
  });
});
