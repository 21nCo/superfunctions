import { describe, expect, it } from "vitest";
import { createLogger, Logger, withRequestIds, type LogCorrelation, type LogEvent } from "../src/index.js";

function capture() {
  const events: LogEvent[] = [];
  return { events, sinks: [(batch: LogEvent[]) => void events.push(...batch)] };
}

describe("correlation", () => {
  it("writes top-level fields that children inherit and override, isolated from the inputs", () => {
    const { events, sinks } = capture();
    const ids: LogCorrelation = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      requestId: "request",
      userId: "parent",
      tenantId: "tenant",
    };
    const logger = createLogger({ name: "app", sinks, correlation: ids });
    ids.requestId = "mutated";
    const override: LogCorrelation = { userId: "child" };
    const child = logger.child({ correlation: override });
    override.userId = "mutated";
    child.child({}).info("child", { requestId: "context-only" });
    logger.info("parent");
    const shared = { traceId: "a".repeat(32), spanId: "b".repeat(16), requestId: "request", tenantId: "tenant" };
    expect(events).toMatchObject([
      { ...shared, userId: "child", ctx: { requestId: "context-only" } },
      { ...shared, userId: "parent" },
    ]);
    expect(events[1]).not.toHaveProperty("ctx");
  });

  it("reaches the pipeline, where supplied ids are preserved", () => {
    const { events, sinks } = capture();
    const logger = new Logger({ name: "app", sinks, correlation: { requestId: "supplied" }, pipeline: [withRequestIds()] });
    logger.info("first");
    logger.info("second");
    expect(events.map((event) => event.requestId)).toEqual(["supplied", "supplied"]);
  });

  it("clears an inherited field set to undefined or null", () => {
    const { events, sinks } = capture();
    const logger = new Logger({ name: "app", sinks, correlation: { userId: "user", tenantId: "tenant", requestId: "request" } });
    logger.child({ correlation: { userId: undefined, tenantId: null as never } }).info("cleared");
    expect(events[0].requestId).toBe("request");
    expect(events[0]).not.toHaveProperty("userId");
    expect(events[0]).not.toHaveProperty("tenantId");
  });

  it("reads a class getter for both root and child correlation", () => {
    class RequestScope {
      constructor(private readonly id: string) {}

      get requestId() {
        return this.id;
      }
    }
    const { events, sinks } = capture();
    const logger = new Logger({ name: "app", sinks, correlation: new RequestScope("root") });
    logger.info("root");
    logger.child({ correlation: new RequestScope("child") }).info("child");
    expect(events.map((event) => event.requestId)).toEqual(["root", "child"]);
  });

  it("keeps logging when a correlation getter throws", () => {
    const { events, sinks } = capture();
    const faulty = {
      get requestId(): string {
        throw new Error("unavailable");
      },
    };
    new Logger({ name: "app", sinks, correlation: faulty }).info("root");
    const logger = new Logger({ name: "app", sinks, correlation: { requestId: "parent" } });
    logger.child({ correlation: faulty }).info("child");
    expect(events).toMatchObject([{ msg: "root" }, { msg: "child", requestId: "parent" }]);
    expect(events[0]).not.toHaveProperty("requestId");
  });

  it("does not read correlation from Object.prototype", () => {
    const { events, sinks } = capture();
    Object.defineProperty(Object.prototype, "requestId", { value: "prototype", writable: true, configurable: true });
    try {
      const logger = new Logger({ name: "app", sinks, correlation: {} });
      logger.info("root");
      logger.child({ correlation: {} }).info("child");
    } finally {
      Reflect.deleteProperty(Object.prototype, "requestId");
    }
    expect(events).toHaveLength(2);
    expect(events.every((event) => !Object.hasOwn(event, "requestId"))).toBe(true);
  });

  it("ignores keys that are not correlation fields and values that are not records", () => {
    const { events, sinks } = capture();
    const extra = { level: "fatal", msg: "spoofed", other: 1, requestId: "request" } as LogCorrelation;
    new Logger({ name: "app", sinks, correlation: extra }).info("real");
    new Logger({ name: "app", sinks, correlation: "text" as never }).child({ correlation: null as never }).info("none");
    expect(events[0]).toMatchObject({ level: "info", msg: "real", requestId: "request" });
    expect(events[0]).not.toHaveProperty("other");
    expect(Object.keys(events[1]).sort()).toEqual(["level", "msg", "name", "ts", "version"]);
  });

  it("writes an id that is not a string as text, and never the parent's", () => {
    const { events, sinks } = capture();
    const logger = new Logger({ name: "app", sinks, correlation: { userId: "parent", tenantId: "parent" } });
    logger.child({ correlation: { userId: 42, tenantId: { id: 1 } } as never }).info("child");
    expect(events[0]).toMatchObject({ userId: "42", tenantId: "[unserializable]" });
  });
});
