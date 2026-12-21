import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/legacy";

describe("legacy memory storage", () => {
  it("evicts the oldest events to stay within the byte budget", () => {
    const storage = new MemoryStorage(10, 1024);
    const first = { name: "first", properties: { text: "a".repeat(600) } };
    const second = { name: "second", properties: { text: "b".repeat(600) } };
    storage.add(first);
    storage.add(second);

    expect(storage.getAll()).toEqual([second]);
    expect(() => storage.add({ name: "oversized", properties: { text: "c".repeat(1024) } })).toThrow(RangeError);
    expect(storage.getAll()).toEqual([second]);

    storage.clear();
    storage.add(first);
    expect(storage.getAll()).toEqual([first]);
  });

  it("still evicts the oldest events at the count limit", () => {
    const storage = new MemoryStorage(1, 1024);
    storage.add({ name: "first" });
    storage.add({ name: "second" });
    expect(storage.getAll()).toEqual([{ name: "second" }]);
  });

  it("keeps a snapshot across writes, reads and query predicates", () => {
    const storage = new MemoryStorage();
    const input = { name: "test.event", properties: { nested: { value: "recorded" } } };
    storage.add(input);
    input.properties.nested.value = "changed by sender";

    const [read] = storage.getAll();
    expect(read.properties.nested.value).toBe("recorded");
    read.properties.nested.value = "changed by reader";
    storage.query((event) => {
      event.properties.nested.value = "changed by predicate";
      return true;
    });

    expect(storage.getAll()[0].properties.nested.value).toBe("recorded");
  });
});
