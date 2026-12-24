import { describe, expect, it } from "vitest";
import { watchFn } from "../src/legacy";

describe("watchFn", () => {
  it("should initialize with minimal config", () => {
    const watch = watchFn({ name: "test-app" });
    expect(watch).toBeDefined();
  });

  it("should start and stop", () => {
    const watch = watchFn({ name: "test-app" });
    watch.start();
    expect(watch.started).toBe(true);
    watch.stop();
    expect(watch.started).toBe(false);
  });

  it("should store and query events in memory", async () => {
    const watch = watchFn({ name: "test-app", storage: "memory" });
    watch.start();
    watch.track("test.event.stored", { value: 123, zero: 0 });

    const results = await watch.query({
      metric: "test.event.stored",
      where: { value: { gt: 100 }, tags: { exists: false }, zero: 0 },
    });
    expect(results).toHaveLength(1);
    expect(results[0].properties.value).toBe(123);

    const noResults = await watch.query({ metric: "test.event.stored", where: { value: { lt: 100 } } });
    expect(noResults).toHaveLength(0);
    watch.stop();
  });

  it.each([
    { operator: "gt", expected: ["above"] },
    { operator: "gte", expected: ["equal", "above"] },
    { operator: "lt", expected: ["below"] },
    { operator: "lte", expected: ["below", "equal"] },
  ])("matches $operator only for comparable values", async ({ operator, expected }) => {
    const watch = watchFn({ name: "test-app" });
    watch.start();
    for (const [name, value] of Object.entries({ below: 99, equal: 100, above: 101, missing: undefined, invalid: NaN, text: "101", nullable: null })) {
      watch.track(name, value === undefined ? {} : { duration: value });
    }

    const results = await watch.query({ where: { duration: { [operator]: 100 } } });
    expect(results.map((event) => event.name)).toEqual(expected);
    watch.stop();
  });

  it("retains lexical and date range comparisons", async () => {
    const watch = watchFn({ name: "test-app" });
    watch.start();
    watch.track("earlier", { label: "a", date: new Date("2026-01-01T00:00:00Z") });
    watch.track("later", { label: "z", date: new Date("2026-02-01T00:00:00Z") });

    const results = await watch.query({ where: { label: { gte: "m" }, date: { gt: new Date("2026-01-01T00:00:00Z") } } });
    expect(results.map((event) => event.name)).toEqual(["later"]);
    watch.stop();
  });

  it.each([
    { direction: "asc" as const, first: "fast", order: ["fast", "slow", "label", "missing"] },
    { direction: "desc" as const, first: "slow", order: ["slow", "fast", "label", "missing"] },
  ])("sorts comparable values before limiting an $direction query", async ({ direction, first, order }) => {
    const watch = watchFn({ name: "test-app" });
    watch.start();
    watch.track("slow", { duration: 30 });
    watch.track("missing");
    watch.track("fast", { duration: 10 });
    watch.track("label", { duration: "unknown" });

    const orderBy = { field: "duration", direction };
    expect((await watch.query({ orderBy })).map((event) => event.name)).toEqual(order);
    expect((await watch.query({ orderBy, limit: 1 })).map((event) => event.name)).toEqual([first]);
    watch.stop();
  });

  it.each([-1, 1.5, Infinity, NaN])("rejects an invalid query limit of %s", async (limit) => {
    const watch = watchFn({ name: "test-app" });
    await expect(watch.query({ limit })).rejects.toThrow(RangeError);
  });
});
