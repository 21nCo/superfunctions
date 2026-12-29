import { serialize } from "node:v8";
import { assertionFrames, decodeAssertionFrame } from "../src/runner/assertion-transport.js";
import {
  applyTransportOps,
  chunkOps,
  encodeGraph,
  MAX_TRANSPORT_BYTES,
  resolveTransportValue,
  snapshotGraph,
  TRANSPORT_CHUNK_BYTES,
  type CollectedEdits,
} from "../src/runner/response-transport.js";

it("streams a shared caller object in bounded frames and omits an unsupported root", async () => {
  const caller = { text: "sample".repeat(90_000) };
  const objects: object[] = [];
  const texts: string[][] = [];
  let frames = 0;

  const { roots, live } = await encodeGraph(
    [caller, new Uint8Array([0, 1]), { shared: caller }],
    (ops) => {
      expect(serialize({ kind: "ops", ops }).byteLength).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
      applyTransportOps(objects, ops, texts);
      frames += 1;
    },
    async () => {},
  );

  const [copy, unsupported, holder] = roots.map((root) => resolveTransportValue(objects, root, texts));
  expect(frames).toBeGreaterThan(1);
  expect(copy).toEqual(caller);
  expect(unsupported).toBeUndefined();
  expect((holder as { shared: object }).shared).toBe(copy);
  expect(live.filter((value) => value === caller)).toHaveLength(1);
});

it("keeps a failed assertion reportable when its diagnostic exceeds the frame budget", () => {
  const frames = [...assertionFrames([{ name: "sample", passed: false, actual: new Uint8Array(200_000) }])];

  expect(frames.flatMap(decodeAssertionFrame)).toMatchObject([{
    name: "sample", passed: false, actual: "[value too large to report]",
  }]);
  for (const assertions of frames) {
    expect(serialize({ kind: "assertions", assertions }).byteLength).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  }
});

it("applies collection reinsertion as an indivisible edit", () => {
  const original = new Map([["first", 1], ["last", 2]]);
  const worker = new Map(original);
  const collect = snapshotGraph([worker]);
  worker.set("added", 3);
  worker.delete("last");
  worker.set("last", 4);
  const { edits, skipped } = collect();

  expect(skipped).toBe(0);
  for (const op of edits) {
    applyTransportOps([original], [op]);
    expect(original.has("last")).toBe(true);
  }
  expect([...original]).toEqual([["first", 1], ["added", 3], ["last", 4]]);
});

it("copies and edits Date and URL data through their native accessors", async () => {
  const href = Object.getOwnPropertyDescriptor(URL.prototype, "href")!;
  const date = new Date(100);
  const url = new URL("https://example.test/start");
  for (const [object, key] of [[date, "getTime"], [date, "setTime"], [url, "href"]] as const) {
    Object.defineProperty(object, key, {
      get() { throw new Error("custom getter"); },
      set() { throw new Error("custom setter"); },
    });
  }
  const objects: object[] = [];
  await encodeGraph([date, url], (ops) => { applyTransportOps(objects, ops); }, async () => {});
  const collect = snapshotGraph(objects);

  Date.prototype.setTime.call(objects[0], 200);
  href.set!.call(objects[1], "https://example.test/finish");
  const { edits, skipped } = collect();

  expect(skipped).toBe(0);
  expect(applyTransportOps([date, url], edits)).toBe(0);
  expect(Date.prototype.getTime.call(date)).toBe(200);
  expect(href.get!.call(url)).toBe("https://example.test/finish");
});

it("collects only changed properties and preserves shared new nodes and their cycles", () => {
  const worker: Record<string, unknown> = { untouched: 1, deleted: true };
  const collect = snapshotGraph([worker]);
  const added = { parent: worker, text: "sample".repeat(20_000) };
  worker.first = added;
  worker.second = added;
  delete worker.deleted;

  const live: Record<string, unknown> = { untouched: 2, deleted: true, concurrent: true };
  const objects = [live];
  const texts: string[][] = [];
  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  for (const ops of chunkOps(edits)) expect(applyTransportOps(objects, ops, texts)).toBe(0);

  expect(live).toMatchObject({ untouched: 2, concurrent: true });
  expect(live).not.toHaveProperty("deleted");
  expect(live.first).toBe(live.second);
  expect(live.first).toMatchObject({ text: added.text });
  expect((live.first as typeof added).parent).toBe(live);
});

it("counts uncarryable edits and keeps both the live values and unrelated edits", () => {
  const original = { direct: "keep", nested: "also keep", valid: 0 };
  const worker: Record<string, unknown> = { ...original };
  const collect = snapshotGraph([worker]);
  const nested = {
    parent: {} as { back?: object },
    get unavailable() { throw new Error("must not read this accessor"); },
  };
  nested.parent.back = nested;
  worker.direct = new Uint8Array([1]);
  worker.nested = nested.parent;
  worker.valid = 1;

  const { edits, skipped } = collect();
  expect(skipped).toBe(2);
  expect(edits).toEqual([["p", 0, "valid", 1]]);
  expect(applyTransportOps([original], edits)).toBe(0);
  expect(original).toEqual({ direct: "keep", nested: "also keep", valid: 1 });
});

it("skips edits with oversized property names and carries names at the limit", () => {
  const worker: Record<string, number> = {};
  const live: Record<string, number> = {};
  const collect = snapshotGraph([worker]);
  const longestName = "a".repeat(64 * 1024);
  worker[`${longestName}a`] = 1;
  worker[longestName] = 2;

  const { edits, skipped } = collect();
  expect(skipped).toBe(1);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(Object.keys(live)).toHaveLength(1);
  expect(live[longestName]).toBe(2);
});

it("won't move a reinserted Map entry when its new value cannot be carried", () => {
  const original = new Map<string, unknown>([["first", 1], ["last", 2]]);
  const worker = new Map(original);
  const collect = snapshotGraph([worker]);
  worker.delete("first");
  worker.set("first", () => {});

  expect(collect()).toEqual({ edits: [], skipped: 1 });
});

it("replays sparse array changes and Set ordering without sending untouched entries", () => {
  const array = [1, , 3, 4];
  const set = new Set(["first", "last"]);
  const collect = snapshotGraph([array, set]);
  array.length = 3;
  delete array[2];
  array[1] = 2;
  set.add("new");
  set.delete("last");
  set.add("last");

  const liveArray = [9, , 3, 4];
  const liveSet = new Set(["first", "last", "concurrent"]);
  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  expect(applyTransportOps([liveArray, liveSet], edits)).toBe(0);
  expect(liveArray).toStrictEqual([9, 2, ,]);
  expect([...liveSet]).toEqual(["first", "concurrent", "new", "last"]);
});

it("refuses edits whose combined text exceeds the edit budget", () => {
  const worker = { left: "", right: "" };
  const collect = snapshotGraph([worker]);
  worker.left = "a".repeat(MAX_TRANSPORT_BYTES / 2);
  worker.right = "b".repeat(MAX_TRANSPORT_BYTES / 2);

  expect(collect).toThrow(new RangeError("Script edit data exceeds the 10 MiB script transport limit"));
});

it("refuses to scan an array whose new length exceeds the edit budget", () => {
  const worker: unknown[] = [];
  const collect = snapshotGraph([worker]);
  worker.length = MAX_TRANSPORT_BYTES + 1;

  expect(collect).toThrow(/Script edit scan exceeds the 10 MiB script transport limit/);
});

it("carries hidden own values and keeps holes in a newly assigned array", () => {
  const worker: { value: unknown } = { value: "original" };
  const live = { ...worker };
  const collect = snapshotGraph([worker]);
  const array = new Array(3);
  Object.defineProperty(array, 1, { value: "hidden" });
  worker.value = array;

  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live.value).toStrictEqual([, "hidden", ,]);
});

it.each<PropertyDescriptor>([
  { value: new Uint8Array([1]) },
  { get() { throw new Error("must not read this accessor"); } },
])("skips a new array with an uncarryable hidden index", (descriptor) => {
  const worker: { value: unknown } = { value: "original" };
  const collect = snapshotGraph([worker]);
  worker.value = Object.defineProperty([], 0, descriptor);

  expect(collect()).toEqual({ edits: [], skipped: 1 });
});

it.each([() => {}, { nested: new Uint8Array([1]) }])(
  "leaves indexed changes out of a resize with an uncarryable item",
  (unavailable) => {
    const worker: unknown[] = ["first", "last"];
    const collect = snapshotGraph([worker]);
    worker.unshift(unavailable);
    Object.assign(worker, { label: "updated" });

    const live = ["first", "last"];
    const { edits, skipped } = collect();
    expect(skipped).toBe(4);
    expect(applyTransportOps([live], edits)).toBe(0);
    expect(live).toStrictEqual(Object.assign(["first", "last"], { label: "updated" }));
  },
);

it("copies native Map and Set contents without calling their replaceable iterator methods", () => {
  const map = new Map([["first", 1]]);
  const set = new Set(["first"]);
  const unexpected = () => { throw new Error("must use the native collection contents"); };
  const entries = vi.spyOn(Map.prototype, "entries").mockImplementation(unexpected);
  const values = vi.spyOn(Set.prototype, "values").mockImplementation(unexpected);
  let result: CollectedEdits;
  try {
    const collect = snapshotGraph([map, set]);
    map.set("second", 2);
    set.add("second");
    result = collect();
  } finally {
    entries.mockRestore();
    values.mockRestore();
  }

  expect(result).toEqual({ edits: [["J", 0, "second", 2], ["A", 1, "second"]], skipped: 0 });
});

it("carries newly assigned Map and Set entries through captured native iterators", () => {
  const worker = { map: new Map<string, number>(), set: new Set<string>() };
  const live = { ...worker };
  const collect = snapshotGraph([worker]);
  worker.map = new Map([["first", 1], ["second", 2]]);
  worker.set = new Set(["first", "second"]);

  const unexpected = () => { throw new Error("must use the captured collection iterator"); };
  const mapIterator = Object.getPrototypeOf(worker.map.entries());
  const setIterator = Object.getPrototypeOf(worker.set.values());
  const traversal = [
    vi.spyOn(Map.prototype, "entries").mockImplementation(unexpected),
    vi.spyOn(Set.prototype, "values").mockImplementation(unexpected),
    vi.spyOn(mapIterator, "next").mockImplementation(unexpected),
    vi.spyOn(setIterator, "next").mockImplementation(unexpected),
  ];
  let result: CollectedEdits;
  try {
    result = collect();
  } finally {
    for (const method of traversal) method.mockRestore();
  }

  expect(result.skipped).toBe(0);
  expect(applyTransportOps([live], result.edits)).toBe(0);
  expect([...live.map]).toEqual([["first", 1], ["second", 2]]);
  expect([...live.set]).toEqual(["first", "second"]);
});

it("replays hidden indexed values added to an existing array", () => {
  const worker = ["first"];
  const collect = snapshotGraph([worker]);
  Object.defineProperty(worker, 2, { value: "hidden" });
  Object.defineProperty(worker, "label", { value: "private" });

  const live = ["concurrent"];
  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual(["concurrent", , "hidden"]);
  expect(live).not.toHaveProperty("label");
});

it.each<PropertyDescriptor>([
  { value: () => {} },
  { get() { throw new Error("must not read this accessor"); } },
])("skips growth that depends on an uncarryable hidden index", (descriptor) => {
  const worker = ["first"];
  const collect = snapshotGraph([worker]);
  Object.defineProperty(worker, 1, descriptor);

  expect(collect()).toEqual({ edits: [], skipped: 2 });
});

it("collects separate indexed edits when the final array length is unchanged", () => {
  const worker: unknown[] = ["first", "last"];
  const collect = snapshotGraph([worker]);
  worker.unshift(() => {});
  worker.pop();

  const live = ["concurrent", "last"];
  const { edits, skipped } = collect();
  expect(skipped).toBe(1);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual(["concurrent", "first"]);
});

it("compares Map and Set snapshots without calling replaceable iterators", () => {
  const map = new Map([["first", 1], ["last", 2]]);
  const set = new Set(["first", "last"]);
  const collect = snapshotGraph([map, set]);
  map.delete("first");
  map.set("last", 3);
  set.delete("first");
  set.add("added");

  const mapKeys = Map.prototype.keys;
  const mapIterator = Map.prototype[Symbol.iterator];
  const setIterator = Set.prototype[Symbol.iterator];
  const unexpected = () => { throw new Error("must use native snapshot traversal"); };
  let result: CollectedEdits;
  try {
    Map.prototype.keys = unexpected;
    Map.prototype[Symbol.iterator] = unexpected;
    Set.prototype[Symbol.iterator] = unexpected;
    result = collect();
  } finally {
    Set.prototype[Symbol.iterator] = setIterator;
    Map.prototype[Symbol.iterator] = mapIterator;
    Map.prototype.keys = mapKeys;
  }

  expect(result).toEqual({
    edits: [["X", 0, "first"], ["M", 0, "last", 3], ["r", 1, "first"], ["A", 1, "added"]],
    skipped: 0,
  });
});
