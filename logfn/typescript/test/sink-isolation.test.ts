import { expect, it } from "vitest";
import { Logger, type LogEvent, type Sink } from "../src/index.js";

it("isolates every configured sink from nested changes by the others", () => {
  const seen: string[] = [];
  const received: LogEvent[] = [];
  const mutate: Sink = (batch) => {
    const [event] = batch;
    seen.push(JSON.stringify(event));
    event.msg = "mutated";
    (event.ctx!.user as { roles: string[] }).roles.push("mutated");
    event.tags!.push("mutated");
    event.requestId = "mutated";
    batch.length = 0;
    received.push(event);
  };
  const logger = new Logger({ name: "app", sinks: [mutate, mutate], correlation: { requestId: "request" } });
  const ctx = { user: { roles: ["reader"] } };
  logger.info("original", ctx, ["tag"]);

  expect(seen).toHaveLength(2);
  expect(seen[0]).toEqual(seen[1]);
  expect(JSON.parse(seen[0])).toMatchObject({ msg: "original", ctx, tags: ["tag"], requestId: "request" });
  expect(new Set(received).size).toBe(2);
  expect(ctx).toEqual({ user: { roles: ["reader"] } });
});

it("preserves negative zero and an own __proto__ key in each copy", () => {
  const events: LogEvent[] = [];
  const collect: Sink = (batch) => {
    events.push(...batch);
  };
  const logger = new Logger({ name: "app", sinks: [collect, collect] });
  const fields = JSON.parse('{"__proto__":{"nested":[1,null,true]},"text":"value"}') as Record<string, unknown>;
  const ctx = { ...fields, offset: -0, list: [-0] };
  logger.info("measured", ctx);

  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(event.ctx).toStrictEqual(ctx);
    expect(Object.getPrototypeOf(event.ctx)).toBe(Object.prototype);
  }
});
