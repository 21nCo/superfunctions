import { serialize, setFlagsFromString } from "node:v8";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";
import {
  applyTransportOps,
  chunkOps,
  resolveTransportValue,
  TRANSPORT_CHUNK_BYTES,
  type TransportOp,
  type TransportValue,
} from "../src/runner/response-transport.js";

const postedBytes = (ops: TransportOp[]) => serialize({ kind: "ops", ops }).byteLength;

/** The heap in use, in bytes, once garbage is gone. */
function heapInUse(): number {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc")();
  return process.memoryUsage().heapUsed;
}

/** Sends the operations as separate messages and applies each one on arrival. */
function replay(ops: TransportOp[], objects: object[] = []) {
  const texts: string[][] = [];
  let refused = 0;
  for (const frame of chunkOps(ops)) refused += applyTransportOps(objects, structuredClone(frame), texts);
  return { objects, texts, refused };
}

describe("chunkOps", () => {
  const wide = "\u4e00";
  it.each<[string, number, (index: number) => TransportOp]>([
    ["small numbers", 20_000, (index) => ["p", 0, index, 1]],
    ["fractions and large indices", 20_000, (index) => ["p", 2 ** 31 + index, 2 ** 32 - 2 - index, index + 0.5]],
    ["small BigInts", 20_000, (index) => ["M", 7_000, BigInt(index), -BigInt(index)]],
    ["large BigInts", 200, (index) => ["a", 0, 1n << BigInt(20_000 + index)]],
    ["references", 20_000, (index) => ["M", 2 ** 31, { r: 2 ** 31 + index }, { s: 2 ** 31 + index }]],
    ["single characters", 20_000, () => ["p", 0, "a", wide]],
    ["empty text", 20_000, () => ["p", 0, "", ""]],
    ["long wide text", 12, (index) => ["t", index, wide.repeat(64 * 1024)]],
    ["mixed sizes", 3_000, (index) => ["p", 0, `key${index}`, wide.repeat(index % 700)]],
  ])("keeps every message of %s within the limit, complete and in order", (_label, count, create) => {
    const ops = Array.from({ length: count }, (_, index) => create(index));
    const frames = [...chunkOps(ops)];
    expect(frames.length).toBeGreaterThan(1);
    expect(Math.max(...frames.map(postedBytes))).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
    expect(frames.every((frame) => frame.length > 0)).toBe(true);
    const sent = frames.flat();
    expect(sent.length).toBe(count);
    expect(sent.every((op, index) => isDeepStrictEqual(op, ops[index]))).toBe(true);
  });

  it.each<[string, TransportOp]>([
    ["text", ["t", 0, "a".repeat(TRANSPORT_CHUNK_BYTES)]],
    ["a property name", ["p", 0, "a".repeat(TRANSPORT_CHUNK_BYTES), 1]],
    ["a BigInt", ["p", 0, "a", 1n << BigInt(TRANSPORT_CHUNK_BYTES * 8)]],
  ])("refuses a single operation above the limit because of %s", (_label, op) => {
    expect(() => [...chunkOps([["n", 0, "object"], op])]).toThrow(
      new RangeError("An operation exceeds the script transport chunk limit"),
    );
  });

  const long = "a".repeat(TRANSPORT_CHUNK_BYTES);
  it.each<[string, unknown]>([
    ["a reference with another field", ["p", 0, "a", { r: 0, note: long }]],
    ["a text reference with another field", ["M", 0, { s: 0, note: long }, 1]],
    ["a reference that is not a number", ["a", 0, { r: long }]],
    ["a Map posing as a reference", ["a", 0, Object.assign(new Map([[1, long]]), { r: 0 })]],
    ["a Map without a prototype posing as a reference",
      ["a", 0, Object.setPrototypeOf(Object.assign(new Map([["note", long]]), { r: 0 }), null)]],
    ["an object in place of a property name", ["x", 0, { note: long }]],
    ["an extra part", ["x", 0, "a", { note: long }]],
    ["a named field on the operation", Object.assign(["x", 0, "a"], { note: long })],
  ])("refuses to send %s", (_label, op) => {
    expect(() => [...chunkOps([op as TransportOp])]).toThrow(new TypeError("Script transport operation is not valid"));
  });

  it("measures and sends the parts of an operation, whatever its iterator says", () => {
    const misleading = (op: TransportOp) => Object.defineProperty(op, Symbol.iterator, { value: () => [][Symbol.iterator]() });
    expect(() => [...chunkOps([misleading(["t", 0, long])])]).toThrow(RangeError);
    expect([...chunkOps([misleading(["t", 0, "a"])])]).toEqual([[["t", 0, "a"]]]);
  });

  it("measures the same text that it sends when a part is read through a getter", () => {
    let reads = 0;
    const get = () => (reads++ ? long : "a");
    const op = Object.defineProperty(["t", 0, ""], 2, { get, enumerable: true }) as TransportOp;
    expect([...chunkOps([op])]).toEqual([[["t", 0, "a"]]]);
  });

  it("keeps operations apart when the producer reuses its array and reference", () => {
    function* produce(): Generator<TransportOp> {
      const reference = { r: 1 };
      const op: TransportOp = ["p", 0, "a", reference];
      yield op;
      op[2] = "b";
      reference.r = 2;
      yield op;
    }
    expect([...chunkOps(produce())]).toEqual([[["p", 0, "a", { r: 1 }], ["p", 0, "b", { r: 2 }]]]);
  });

  it("refuses a huge BigInt without converting it to text", () => {
    const convert = vi.spyOn(BigInt.prototype, "toString");
    try {
      for (const value of [1n << BigInt(TRANSPORT_CHUNK_BYTES * 8), -(1n << BigInt(TRANSPORT_CHUNK_BYTES * 8))]) {
        expect(() => [...chunkOps([["a", 0, value]])]).toThrow(RangeError);
      }
      expect(convert).not.toHaveBeenCalled();
    } finally {
      convert.mockRestore();
    }
  });

  it("sends nothing for no operations", () => {
    expect([...chunkOps([])]).toEqual([]);
  });
});

describe("applyTransportOps", () => {
  it("rebuilds every kind of object with its shared references", () => {
    const { objects, refused } = replay([
      ["n", 0, "object"], ["n", 1, "array"], ["n", 2, "map"], ["n", 3, "set"], ["n", 4, "date"], ["n", 5, "url"], ["n", 6, "bare"],
      ["l", 1, 4], ["p", 1, 0, 1n], ["p", 1, 3, { r: 6 }],
      ["M", 2, { r: 6 }, { r: 4 }], ["M", 2, "self", { r: 2 }],
      ["a", 3, { r: 6 }], ["a", 3, null],
      ["d", 4, 86_400_000],
      ["u", 5, "https://example.test/a?b=1"],
      ["p", 6, "x", undefined],
      ["p", 0, "list", { r: 1 }], ["p", 0, "map", { r: 2 }], ["p", 0, "set", { r: 3 }],
      ["p", 0, "date", { r: 4 }], ["p", 0, "url", { r: 5 }], ["p", 0, "__proto__", { r: 6 }],
    ]);
    const root = objects[0] as Record<string, any>;
    const shared = Object.getOwnPropertyDescriptor(root, "__proto__")!.value;
    expect(refused).toBe(0);
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(shared)).toBeNull();
    expect(Object.keys(shared)).toEqual(["x"]);
    expect(root.list).toHaveLength(4);
    expect(Object.keys(root.list)).toEqual(["0", "3"]);
    expect(root.list[0]).toBe(1n);
    expect(root.list[3]).toBe(shared);
    expect([...root.map.keys()]).toEqual([shared, "self"]);
    expect(root.map.get(shared)).toBe(root.date);
    expect(root.map.get("self")).toBe(root.map);
    expect([...root.set]).toEqual([shared, null]);
    expect(root.date).toEqual(new Date(86_400_000));
    expect(root.url).toBeInstanceOf(URL);
    expect(root.url.href).toBe("https://example.test/a?b=1");
  });

  it("joins long text from pieces in different messages", () => {
    const text = `${"a".repeat(64 * 1024 - 1)}\u{1f600}${"\u4e00".repeat(200_000)}`;
    const pieces: TransportOp[] = [];
    for (let at = 0; at < text.length; at += 64 * 1024) pieces.push(["t", 0, text.slice(at, at + 64 * 1024)]);
    expect([...chunkOps(pieces)].length).toBeGreaterThan(1);
    const { objects, texts } = replay([["n", 0, "object"], ...pieces, ["p", 0, "a", { s: 0 }], ["p", 0, "b", { s: 0 }]]);
    const root = objects[0] as Record<string, string>;
    expect(root.a === text && root.b === text).toBe(true);
    expect(resolveTransportValue(objects, { s: 0 }, texts) === text).toBe(true);
  });

  it("updates live objects in place", () => {
    const kept = { id: 1 };
    const object = { keep: kept, drop: 1 };
    const list = [1, 2, 3];
    const longer = [1, 2, 3];
    const map = new Map<unknown, unknown>([["a", 1], ["b", 2], ["c", 3], ["d", 4]]);
    const set = new Set(["a", "b", "c", "d"]);
    const { refused } = replay([
      ["x", 0, "drop"], ["p", 0, "added", { r: 0 }],
      ["l", 1, 1], ["g", 2, 2], ["g", 2, 5],
      ["M", 3, "b", 20], ["J", 3, "a", 10], ["K", 3, "c"], ["K", 3, "gone"], ["X", 3, "d"],
      ["a", 4, "b"], ["A", 4, "a"], ["K", 4, "c"], ["K", 4, "gone"], ["r", 4, "d"],
    ], [object, list, longer, map, set]);
    expect(refused).toBe(0);
    expect(object).toEqual({ keep: kept, added: object });
    expect(object.keep).toBe(kept);
    expect(list).toEqual([1]);
    expect(longer).toHaveLength(5);
    expect([...map]).toEqual([["b", 20], ["a", 10], ["c", 3]]);
    expect([...set]).toEqual(["b", "a", "c"]);
  });

  it("counts and reports what a read-only target refuses, and applies the rest", () => {
    const getter = vi.fn(() => 1);
    const setter = vi.fn();
    const frozen = Object.freeze({ a: 1 });
    const list = Object.freeze([1, 2]);
    const accessor = Object.defineProperty({}, "a", { get: getter, set: setter, configurable: false });
    const url = new URL("https://example.test/");
    const open: Record<string, unknown> = {};
    const refusedOps: TransportOp[] = [
      ["p", 0, "a", 2], ["p", 0, "b", 2], ["x", 0, "a"], ["l", 1, 0], ["g", 1, 3], ["p", 2, "a", 2], ["u", 3, "not an address"],
    ];
    const objects = [frozen, list, accessor, url, open];
    const reported: [object, TransportOp][] = [];
    const count = applyTransportOps(
      objects,
      refusedOps.flatMap((op, index): TransportOp[] => [op, ["p", 4, `after${index}`, index]]),
      [],
      (target, op) => reported.push([target, op]),
    );
    expect(count).toBe(refusedOps.length);
    expect(reported).toEqual(refusedOps.map((op) => [objects[op[1]], op]));
    expect(Object.values(open)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(frozen).toEqual({ a: 1 });
    expect(list).toEqual([1, 2]);
    expect(url.href).toBe("https://example.test/");
    expect(getter).not.toHaveBeenCalled();
    expect(setter).not.toHaveBeenCalled();
  });

  it.each([["writable", true], ["read-only", false]])("changes a URL's address and keeps its own %s href property", (_label, writable) => {
    const url = Object.defineProperty(new URL("https://example.test/old"), "href", { value: "keep", writable });
    expect(applyTransportOps([url], [["u", 0, "https://example.test/new"]])).toBe(0);
    expect(url.toString()).toBe("https://example.test/new");
    expect(Object.getOwnPropertyDescriptor(url, "href")).toMatchObject({ value: "keep", writable });
  });

  const fixedItem = (list: unknown[], index: number) => Object.defineProperty(list, index, { configurable: false });
  it.each<[string, () => unknown[], number]>([
    ["a short array", () => fixedItem([1, 2, 3, 4], 1), 0],
    ["an array fixed at the new length", () => fixedItem([1, 2, 3, 4], 2), 2],
    ["a long array", () => fixedItem(Array.from({ length: 5_000 }, (_, index) => index), 1_500), 10],
    ["a huge sparse array", () => fixedItem(Object.assign([1, 2], { 5: 6, length: 2 ** 32 - 1 }), 5), 1],
  ])("deletes nothing when %s refuses to shrink", (_label, build, length) => {
    for (const op of [["l", 0, length], ["p", 0, "length", length]] as TransportOp[]) {
      const list = build();
      expect(applyTransportOps([list], [op])).toBe(1);
      expect(list.length).toBe(build().length);
      expect(Object.getOwnPropertyDescriptors(list)).toEqual(Object.getOwnPropertyDescriptors(build()));
    }
  });

  it("shrinks past fixed items and names that are not in the way", () => {
    const long = Object.assign(fixedItem(Array.from({ length: 5_000 }, (_, index) => index), 1), { "1e3": 1, "4294967295": 1 });
    for (const name of ["1e3", "4294967295"]) Object.defineProperty(long, name, { configurable: false });
    const sparse = Object.assign([1, 2], { length: 2 ** 32 - 1 });
    expect(applyTransportOps([long, sparse], [["l", 0, 2], ["p", 1, "length", 1]])).toBe(0);
    expect(Object.keys(long)).toEqual(["0", "1", "1e3", "4294967295"]);
    expect(long).toHaveLength(2);
    expect(sparse).toEqual([1]);
  });

  it.each<[string, unknown[]]>([
    ["a negative object number", ["p", -1, "a", 1]],
    ["a fractional object number", ["n", 0.5, "object"]],
    ["an object number that names a prototype", ["p", "__proto__", "a", 1]],
    ["a text number that names a prototype", ["t", "__proto__", "a"]],
    ["a reference that names a prototype", ["p", 0, "a", { r: "__proto__" }]],
    ["a text reference that names a method", ["p", 0, "a", { s: "concat" }]],
    ["a negative reference", ["p", 0, "a", { r: -1 }]],
    ["a negative length", ["l", 4, -1]],
    ["a length that is not a number", ["p", 4, "length", "0"]],
    ["an object that never arrived", ["p", 9, "a", 1]],
    ["a value that never arrived", ["p", 0, "a", { r: 9 }]],
    ["a text that never arrived", ["p", 0, "a", { s: 9 }]],
    ["a Map entry for a plain object", ["M", 0, "a", 1]],
    ["a Set member for a Map", ["a", 1, "a"]],
    ["a Map entry for a Set", ["M", 2, "a", 1]],
    ["a length for a plain object", ["l", 0, 1]],
    ["an address for a plain object", ["u", 0, "https://example.test/"]],
    ["an address that is not text", ["u", 3, 1]],
    ["a time for a Map", ["d", 1, 1]],
    ["an unknown operation", ["?", 0, 1]],
    ["an unknown kind of object", ["n", 4, "other"]],
  ])("throws for %s", (_label, op) => {
    const build = () => [{}, new Map(), new Set(), new URL("https://example.test/"), [1]];
    const objects = build();
    expect(() => applyTransportOps(objects, [op as TransportOp])).toThrow(
      new TypeError("Script transport operation is not valid"),
    );
    expect(objects).toEqual(build());
  });

  it.each<[string, unknown[]]>([
    ["an object number", ["n", 2 ** 32 - 1, "object"]],
    ["a text number", ["t", 2 ** 32, "a"]],
    ["a reference", ["p", 0, "a", { r: 2 ** 32 - 1 }]],
    ["a text reference", ["p", 0, "a", { s: 2 ** 32 }]],
  ])("refuses %s past the last array index when sending and applying", (_label, op) => {
    const objects = [{}];
    const texts: string[][] = [];
    const error = new TypeError("Script transport operation is not valid");
    expect(() => [...chunkOps([op as TransportOp])]).toThrow(error);
    expect(() => applyTransportOps(objects, [op as TransportOp], texts)).toThrow(error);
    expect(Reflect.ownKeys(objects)).toEqual(["0", "length"]);
    expect(objects).toEqual([{}]);
    expect(Reflect.ownKeys(texts)).toEqual(["length"]);
  });

  it("keeps an object at the last array index", () => {
    const last = 2 ** 32 - 2;
    const { objects } = replay([["n", last, "object"], ["p", last, "self", { r: last }]]);
    expect(objects).toHaveLength(last + 1);
    expect((objects[last] as { self: unknown }).self).toBe(objects[last]);
  });

  /** Runs with something that every array without its own item 3 appears to hold there. */
  function withInheritedItem<T>(value: unknown, run: () => T): T {
    Object.defineProperty(Array.prototype, 3, { value, writable: true, configurable: true });
    try {
      return run();
    } finally {
      delete (Array.prototype as unknown[])[3];
    }
  }

  it.each<[string, unknown[]]>([
    ["a target", ["p", 3, "keep", "overwritten"]],
    ["a deletion", ["x", 3, "keep"]],
    ["a reference", ["p", 0, "a", { r: 3 }]],
    ["a text reference", ["p", 0, "a", { s: 3 }]],
  ])("does not take %s for an empty slot from the array prototype", (_label, op) => {
    const inherited = Object.assign(["b", "c"], { keep: "kept" });
    const objects = [{}];
    const attempt = () => withInheritedItem(inherited, () => applyTransportOps(objects, [op as TransportOp]));
    expect(attempt).toThrow(new TypeError("Script transport operation is not valid"));
    expect(inherited).toEqual(Object.assign(["b", "c"], { keep: "kept" }));
    expect(objects).toEqual([{}]);
  });

  it.each<[string, (objects: object[], op: TransportOp) => unknown]>([
    ["send", (_objects, op) => [...chunkOps([op])]],
    ["apply", (objects, op) => applyTransportOps(objects, [op])],
  ])("does not %s an operation whose name is only inherited", (_label, run) => {
    // The extra field makes the number of fields match, as if the operation held its own name.
    const op = Object.assign([undefined, 0, "keep"], { extra: true });
    delete op[0];
    Object.setPrototypeOf(op, Object.assign(Object.create(Array.prototype), { 0: "x" }));
    const objects = [{ keep: "kept" }];
    expect(() => run(objects, op as unknown as TransportOp)).toThrow(
      new TypeError("Script transport operation is not valid"),
    );
    expect(objects).toEqual([{ keep: "kept" }]);
  });

  it("starts a new text instead of adding to one on the array prototype", () => {
    const inherited = ["b"];
    const texts: string[][] = [];
    withInheritedItem(inherited, () => applyTransportOps([], [["t", 3, "a"], ["t", 3, "c"]], texts));
    expect(inherited).toEqual(["b"]);
    expect(Object.keys(texts)).toEqual(["3"]);
    expect(texts[3]).toEqual(["a", "c"]);
  });

  it.each<[string, unknown]>([
    ["a property name", { r: "length" }],
    ["a text number that names a method", { s: "constructor" }],
    ["a negative number", { r: -1 }],
    ["a fraction", { s: 0.5 }],
    ["a number past the last array index", { r: 2 ** 32 - 1 }],
    ["no number", {}],
    ["an empty object slot", { r: 1 }],
    ["an empty text slot", { s: 1 }],
  ])("refuses to resolve a reference with %s", (_label, value) => {
    expect(() => resolveTransportValue([{}], value as TransportValue, [["a"]])).toThrow(
      new TypeError("Script transport operation is not valid"),
    );
  });

  it.each<[string, unknown[]]>([
    ["M", ["M", 1, "k"]], ["J", ["J", 1, "k"]], ["M with a hole", Object.assign(["M", 1, "k"], { length: 4 })],
    ["X", ["X", 1]], ["K", ["K", 1]], ["a", ["a", 2]], ["A", ["A", 2]], ["r", ["r", 2]],
    ["p", ["p", 0, "k"]], ["x", ["x", 0]], ["l", ["l", 3]], ["g", ["g", 3]],
    ["u", ["u", 4]], ["d", ["d", 5]], ["n", ["n", 0]], ["t", ["t", 0]],
  ])("changes nothing when a part of %s is missing", (_label, op) => {
    const build = () => [
      { k: "v", undefined: 1 }, new Map([["k", "v"], [undefined, "v"]]), new Set(["k", undefined]), [1, 2],
      new URL("https://example.test/"), new Date(0),
    ];
    const objects = build();
    const texts: string[][] = [];
    expect(() => applyTransportOps(objects, [op as TransportOp], texts)).toThrow(
      new TypeError("Script transport operation is not valid"),
    );
    expect(objects).toStrictEqual(build());
    expect((objects[2] as Set<unknown>).size).toBe(2);
    expect(texts).toEqual([]);
  });

  it("keeps a value that is explicitly undefined", () => {
    const { objects, refused } = replay([
      ["M", 0, "k", undefined], ["J", 0, undefined, undefined], ["a", 1, undefined], ["p", 2, "k", undefined],
    ], [new Map([["k", "v"]]), new Set(), { k: "v" }]);
    expect(refused).toBe(0);
    expect([...(objects[0] as Map<unknown, unknown>)]).toEqual([["k", undefined], [undefined, undefined]]);
    expect([...(objects[1] as Set<unknown>)]).toEqual([undefined]);
    expect(objects[2]).toStrictEqual({ k: undefined });
  });

  it("does not reserve memory up to whole-number property names", () => {
    const count = 5_000;
    const ops = Array.from({ length: count }, (_, id): TransportOp[] => [
      ["n", id, "object"], ["p", id, "999", 1], ["p", id, 2_500, 2],
    ]).flat();
    const before = heapInUse();
    const { objects } = replay(ops);
    // About 140 MiB when the engine reserves room for the names in between.
    expect(heapInUse() - before).toBeLessThan(20 * 1024 * 1024);
    expect(objects).toHaveLength(count);
    expect(Object.getOwnPropertyDescriptors(objects[count - 1])).toEqual({
      999: { value: 1, writable: true, enumerable: true, configurable: true },
      2500: { value: 2, writable: true, enumerable: true, configurable: true },
    });
  });

  const invalid = new TypeError("Script transport operation is not valid");
  const withHiddenPart = (op: unknown[], index: number) =>
    Object.assign(Object.defineProperty(op, index, { enumerable: false }), { extra: true });
  const urlReference = Object.setPrototypeOf(Object.assign(new URL("https://example.test/"), { r: 0 }), null);
  it.each<[string, unknown[]]>([
    ["an unknown kind of object", ["n", 5, "other"]],
    ["a kind of object that names a method", ["n", 5, "toString"]],
    ...["l", "g"].flatMap((name) => [-1, 0.5, Number.NaN, 2 ** 32].map((length): [string, unknown[]] =>
      [`the length ${length} for ${name}`, [name, 1, length]])),
    ["a URL without a prototype posing as a reference", ["p", 0, "a", urlReference]],
    ["an extra field in place of a hidden name", withHiddenPart(["x", 0, "keep"], 0)],
    ["an extra field in place of a hidden part", withHiddenPart(["x", 0, "keep"], 2)],
  ])("refuses %s when sending and applying, and changes nothing", (_label, op) => {
    const objects = [{ keep: 1 }, [1, 2, 3]];
    expect(() => [...chunkOps([op as TransportOp])]).toThrow(invalid);
    expect(() => applyTransportOps(objects, [op as TransportOp])).toThrow(invalid);
    expect(objects).toEqual([{ keep: 1 }, [1, 2, 3]]);
  });

  it("does not replace an object that already has the number", () => {
    const live = { keep: 1 };
    const objects: object[] = [live];
    expect(() => applyTransportOps(objects, [["n", 0, "object"]])).toThrow(invalid);
    expect(objects[0]).toBe(live);
    expect(() => applyTransportOps(objects, [["n", 1, "map"], ["p", 0, "map", { r: 1 }], ["n", 1, "map"]])).toThrow(invalid);
    expect((live as { map?: unknown }).map).toBe(objects[1]);
  });

  it.each([["one piece", ["a"]], ["several pieces", ["a", "b"]]])("adds nothing to a text of %s once it is used", (_label, pieces) => {
    const objects: Record<string, unknown>[] = [{}];
    const texts: string[][] = [];
    applyTransportOps(objects, [...pieces.map((piece): TransportOp => ["t", 0, piece]), ["p", 0, "a", { s: 0 }]], texts);
    expect(() => applyTransportOps(objects, [["t", 0, "c"]], texts)).toThrow(invalid);
    applyTransportOps(objects, [["p", 0, "b", { s: 0 }]], texts);
    expect(objects).toEqual([{ a: pieces.join(""), b: pieces.join("") }]);
  });

  it("looks through an array once, however often a message grows and shrinks it", () => {
    const list = Array.from({ length: 2_000 }, (_, index) => index);
    Object.defineProperty(list, 1_500, { configurable: false });
    const ops = Array.from({ length: 50 }, (): TransportOp[] => [["g", 0, 4_000], ["l", 0, 2_000]]).flat();
    const listNames = vi.spyOn(Object, "getOwnPropertyNames");
    try {
      expect(applyTransportOps([list], [...ops, ["l", 0, 1_500], ["l", 0, 1_501]])).toBe(1);
      expect(listNames.mock.calls.filter(([target]) => target === list)).toHaveLength(1);
    } finally {
      listNames.mockRestore();
    }
    expect(list).toEqual(Array.from({ length: 1_501 }, (_, index) => index));
  });
});
