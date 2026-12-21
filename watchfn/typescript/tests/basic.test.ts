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
});
