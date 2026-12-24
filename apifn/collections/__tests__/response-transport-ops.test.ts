import { serialize } from "node:v8";
import {
  applyTransportOps,
  chunkOps,
  resolveTransportValue,
  TRANSPORT_CHUNK_BYTES,
  type TransportOp,
} from "../src/runner/response-transport.js";

const postedBytes = (ops: TransportOp[]) => serialize({ kind: "ops", ops }).byteLength;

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
    expect(sent.every((op, index) => op === ops[index])).toBe(true);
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

  it.each<[string, unknown[]]>([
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
    const objects = [{}, new Map(), new Set(), new URL("https://example.test/")];
    expect(() => applyTransportOps(objects, [op as TransportOp])).toThrow(
      new TypeError("Script transport operation is not valid"),
    );
    expect(objects).toEqual([{}, new Map(), new Set(), new URL("https://example.test/")]);
  });
});
