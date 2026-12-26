import { DefaultSerializer, Serializer, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { decodeCookieFrame, encodeCookieFrame } from "../src/runner/assertion-transport.js";
import { createMeter, TRANSPORT_CHUNK_BYTES } from "../src/runner/response-transport.js";

const KIB = 1024;

/** Size of a posted message. Unlike v8.serialize, this writes each view's whole backing buffer, as postMessage does. */
function postedBytes(message: unknown): number {
  const serializer = new Serializer();
  serializer.writeHeader();
  serializer.writeValue(message);
  return serializer.releaseBuffer().byteLength;
}

const EMPTY_MODULE = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const smallView = (backingBytes: number) => new Uint8Array(new ArrayBuffer(backingBytes), 32, 16).fill(7);

/** Objects whose content cannot be sent, by label. */
const unsupportedObjects: [string, () => object][] = [
  ["a promise", () => Promise.resolve()],
  ["a promise from another context", () => runInNewContext("Promise.resolve()")],
  ["a WeakMap", () => new WeakMap()],
  ["a WeakRef", () => new WeakRef({})],
  ["a WeakRef from another context", () => runInNewContext("new WeakRef({})")],
  ["function arguments", () => (function (..._values: number[]) { return arguments; })(1)],
  ["a generator", () => (function* () {})()],
  ["an array iterator", () => [1].values()],
  ["a number format", () => new Intl.NumberFormat("en")],
  ["a URL", () => new URL("https://example.test/")],
  ["URL parameters", () => new URLSearchParams("a=1")],
  ["a Blob", () => new Blob(["a"])],
  ["a WebAssembly memory", () => new WebAssembly.Memory({ initial: 0 })],
  ["a WebAssembly module", () => new WebAssembly.Module(EMPTY_MODULE)],
  ["headers", () => new Headers({ a: "1" })],
  ["form data", () => new FormData()],
  ["a request", () => new Request("https://example.test/")],
  ["a response", () => new Response("a")],
  ["a stream", () => new ReadableStream()],
  ["an event", () => new Event("a")],
  ["an abort signal", () => new AbortController().signal],
  ["a text decoder", () => new TextDecoder()],
  ["a platform exception", () => new DOMException("a")],
  ["an instance of a class that extends a platform class", () => new (class extends EventTarget { b = 1; })()],
];
/** The object as it is, with a property of its own, and nested beside a view. */
const variants = (create: () => object) => [
  create(),
  Object.assign(create(), { a: 1 }),
  { list: [new Uint8Array(4), new Map([["key", Object.assign(create(), { a: 1 })]])] },
];

/** Objects still recognised when their prototype has been replaced, by label. */
const disguisedObjects: [string, () => object][] = [
  ["a promise", () => Promise.resolve()],
  ["a WeakMap", () => new WeakMap()],
  ["a WeakSet", () => new WeakSet()],
  ["a WeakRef", () => new WeakRef({})],
  ["a finalization registry", () => new FinalizationRegistry(() => {})],
  ["a generator", () => (function* () {})()],
  ["an async generator", () => (async function* () {})()],
  ["a Map iterator", () => new Map().entries()],
  ["a Set iterator", () => new Set().values()],
  // These have no type test. The platform's check or a built-in call finds them.
  ["an array iterator", () => [1].values()],
  ["a string iterator", () => "a"[Symbol.iterator]()],
  ["a regular-expression iterator", () => "a".matchAll(/a/g)],
  ["a number format", () => new Intl.NumberFormat("en")],
  ["a date format", () => new Intl.DateTimeFormat("en")],
  ["a collator", () => new Intl.Collator("en")],
  ["a WebAssembly memory", () => new WebAssembly.Memory({ initial: 0 })],
  ["a WebAssembly module", () => new WebAssembly.Module(EMPTY_MODULE)],
  ["a URL", () => new URL("https://example.test/")],
  ["URL parameters", () => new URLSearchParams("a=1")],
  ["empty URL parameters", () => new URLSearchParams()],
  ["a Blob", () => new Blob(["a"])],
  ["part of a Blob", () => new Blob(["ab"]).slice(1)],
  ["a File", () => new File(["a"], "a.txt")],
];
// Node 20 has no iterator helpers.
const { Iterator: BuiltInIterator } = globalThis as Record<string, any>;
if (BuiltInIterator?.from) {
  disguisedObjects.push(
    ["an iterator helper", () => BuiltInIterator.from([1]).map(String)],
    ["a wrapped iterator", () => BuiltInIterator.from({ next() {} })],
  );
}
const disguises = (create: () => object) =>
  [null, Object.prototype, new Place()].map((prototype) => Object.setPrototypeOf(Object.assign(create(), { a: 1 }), prototype));

/** Inherits from a proxy that fails the test when any of its traps runs. */
function inheritsProxy() {
  const trap = vi.fn(() => { throw new Error("script code ran"); });
  const handler = { getPrototypeOf: trap, get: trap, has: trap, getOwnPropertyDescriptor: trap, ownKeys: trap };
  return { trap, value: Object.assign(Object.create(new Proxy({}, handler)), { a: 1 }) };
}

/** Iterators that would run script code if anything read from them. */
function watchedIterators() {
  const run = vi.fn(() => 0);
  const watched = Object.defineProperty({}, "length", { get: run });
  const pattern = Object.assign(/a/g, { exec: run });
  const iterators = [Array.prototype.values.call(watched), Array.prototype.values.call(new Proxy([1], { get: run })), RegExp.prototype[Symbol.matchAll].call(pattern, "a")];
  run.mockClear();
  return { run, values: iterators.map((iterator) => Object.setPrototypeOf(Object.assign(iterator, { a: 1 }), null)) };
}

/** Objects with getters under the symbols where a Blob keeps its state, on the object or on what it inherits from. */
function watchedBlobState() {
  const run = vi.fn(() => 1);
  const watch = (object: object) => {
    for (const key of Object.getOwnPropertySymbols(new Blob([]))) Object.defineProperty(object, key, { get: run, configurable: true });
    return object;
  };
  const own = [watch({ a: 1 }), ...disguises(() => new Blob(["a"])).map(watch)];
  return { run, own, inherited: Object.assign(Object.create(watch({})), { a: 1 }) };
}

/** A module whose exports have `count` long names. */
function moduleWithExports(count: number) {
  const size = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...size(Math.floor(value / 128))]);
  const section = (id: number, content: Buffer) => [Buffer.from([id, ...size(content.length)]), content];
  const names = Array.from({ length: count }, (_, index) => String(index).padStart(1_000, "n"));
  const exported = names.flatMap((name) => [Buffer.from(size(name.length)), Buffer.from(name), Buffer.from([0, 0])]);
  return new WebAssembly.Module(Buffer.concat([
    EMPTY_MODULE,
    ...section(1, Buffer.from([1, 0x60, 0, 0])),
    ...section(3, Buffer.from([1, 0])),
    ...section(7, Buffer.concat([Buffer.from(size(count)), ...exported])),
    ...section(10, Buffer.from([1, 2, 0, 0x0b])),
  ]));
}

/** Counts how often the properties of each object are listed, and what the platform's own serializer is given. */
function countListings(run: () => void) {
  const counts = new Map<unknown, number>();
  const { ownKeys } = Reflect;
  const keysSpy = vi.spyOn(Reflect, "ownKeys").mockImplementation((object: object) => {
    counts.set(object, (counts.get(object) ?? 0) + 1);
    return ownKeys(object);
  });
  const platformSpy = vi.spyOn(DefaultSerializer.prototype, "writeValue");
  try {
    run();
    return { counts, platformChecked: platformSpy.mock.calls.map(([value]) => value) };
  } finally {
    keysSpy.mockRestore();
    platformSpy.mockRestore();
  }
}

class Place { x = 1; }

/** Lists inside each other, `levels` deep. */
const nest = (levels: number, inner: unknown = 1): unknown => (levels ? [nest(levels - 1, inner)] : inner);

/** Heap in MiB that is still in use after collecting garbage. */
function heapInUse(): number {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc")();
  return process.memoryUsage().heapUsed / KIB / KIB;
}

/** A number as it is written in a frame. */
const count = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...count(Math.floor(value / 128))]);

describe("cookie frames", () => {
  const meter = () => createMeter("Cookie data");
  const causedBy = (text: string) => expect.objectContaining({
    message: expect.stringContaining("cannot be sent"),
    cause: expect.objectContaining({ message: expect.stringContaining(text) }),
  });

  it.each([
    ["one-byte text", "x".repeat(250 * KIB)],
    ["two-byte text", "\u0100".repeat(125 * KIB)],
    ["numbers", Array.from({ length: 80 * KIB }, (_, index) => index % 50)],
    ["a cookie list", [{ name: "demo", expires: new Date(0), preview: smallView(128 * KIB), ids: new Set([1n, -2n]), tags: new Map([["a", { 7: null }]]) }]],
  ])("round-trips %s within the limit in a buffer of its own size", (_label, value) => {
    const budget = meter();
    const bytes = encodeCookieFrame({ value }, budget);

    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    expect(postedBytes(bytes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
    expect(postedBytes(bytes)).toBeLessThanOrEqual(budget.used);
    expect(decodeCookieFrame(bytes)).toEqual({ value });
  });

  it("round-trips every supported kind of value", () => {
    const shared = { id: 1 };
    const value: Record<string, unknown> = {
      primitives: [undefined, null, true, false, "", "é", "\u0100", "\ud800"],
      numbers: [0, -0, 1, 127, 128, 2 ** 31, 2 ** 53, -1, 0.5, NaN, Infinity],
      bigints: [0n, 255n, 256n, -(2n ** 70n)],
      references: [shared, shared, new Map([[shared, new Set([shared])]])],
      dates: [new Date(5), new Date(NaN)],
      views: [new Float64Array([0.5, -1]), new BigInt64Array([-5n]), new Uint8Array(0), Uint8Array.of(1, 2).buffer],
    };
    value.self = value;
    Object.defineProperty(value, "__proto__", { value: "own", enumerable: true });
    const decoded = decodeCookieFrame<Record<string, any>>(encodeCookieFrame(value, meter()));

    expect(decoded).toStrictEqual(value);
    expect(decoded.self).toBe(decoded);
    expect(decoded.references[0]).toBe(decoded.references[1]);
    expect(decoded.references[2].get(decoded.references[0]).has(decoded.references[0])).toBe(true);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  });

  it("lists each object of a frame once, and has the platform check the frame once", () => {
    const shared = { id: 1 };
    const list = [shared];
    const value = { shared, list, map: new Map([["key", shared]]) };
    let bytes = new Uint8Array();
    const { counts, platformChecked } = countListings(() => {
      bytes = encodeCookieFrame(value, meter());
    });

    expect(decodeCookieFrame(bytes)).toEqual(value);
    expect([value, shared, list, value.map].map((object) => counts.get(object))).toEqual([1, 1, 1, 1]);
    expect(platformChecked).toEqual([value]);
  });

  it.each<[string, () => unknown]>([
    ["primitives", () => [undefined, null, true, "text", 1.5, -0, 5n]],
    ["a plain object", () => ({ a: { b: [1] } })],
    ["an object without a prototype", () => Object.assign(Object.create(null), { a: 1 })],
    ["a Node Buffer", () => Buffer.from("text")],
    ["a Node Buffer with a buffer of its own", () => Buffer.alloc(8, 1)],
    ["views of one buffer", () => { const { buffer } = new Uint8Array(16); return [new Uint16Array(buffer, 2, 3), new DataView(buffer, 1, 4), buffer]; }],
    ["an instance of an Array subclass", () => new (class List extends Array {})(1, 2, 3)],
    ["an instance of a Map subclass", () => new (class Table extends Map {})([["a", 1]])],
    ["an instance of a Set subclass", () => new (class Group extends Set {})([1])],
    ["an instance of a Date subclass", () => new (class Day extends Date {})(5)],
    ["an instance of a typed array subclass", () => new (class Bytes extends Uint8Array {})([1, 2])],
    ["an instance of an ArrayBuffer subclass", () => new (class Memory extends ArrayBuffer {})(4)],
    ["a Map with a list as its key and itself as a value", () => { const map = new Map<unknown, unknown>([[[1], 2]]); return map.set("self", map); }],
  ])("delivers %s as structured clone does", (_label, create) => {
    const value = create();
    const [decoded, cloned] = [decodeCookieFrame<object>(encodeCookieFrame(value, meter())), structuredClone(value) as object];

    expect(decoded).toStrictEqual(cloned);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.getPrototypeOf(cloned));
    if (ArrayBuffer.isView(decoded)) expect(decoded.buffer).toEqual((cloned as Uint8Array).buffer);
  });

  it("accepts BigInts of up to 8,192 bits, of either sign", () => {
    const largest = (1n << 8_192n) - 1n;
    const convert = vi.spyOn(BigInt.prototype, "toString");
    try {
      for (const value of [largest, -largest, 1n << 8_191n, -(1n << 8_191n)]) {
        expect(decodeCookieFrame(encodeCookieFrame(value, meter())) === value).toBe(true);
      }
      convert.mockClear();
      for (const value of [largest + 1n, -largest - 1n, 1n << 10_000_000n]) {
        expect(() => encodeCookieFrame(value, meter())).toThrow(causedBy("BigInt of more than 8,192 bits"));
      }
      expect(convert).not.toHaveBeenCalled();
    } finally {
      convert.mockRestore();
    }
  });

  it("accepts values up to the deepest supported level", () => {
    const deepest = nest(129);

    expect(decodeCookieFrame(encodeCookieFrame(deepest, meter()))).toEqual(deepest);
    // An object that was already sent is only referred to, so it adds no level.
    const shared = {};
    const referring = [shared, nest(128, shared)];
    expect(decodeCookieFrame(encodeCookieFrame(referring, meter()))).toEqual(referring);
    expect(() => encodeCookieFrame(nest(130), meter())).toThrow(causedBy("nested this deeply"));
  });

  it("accepts plain objects of another context", () => {
    const value = runInNewContext("({ list: [{ id: 1 }], map: new Map([['a', new Date(0)]]), bytes: Uint8Array.of(1, 2) })");

    expect(decodeCookieFrame(encodeCookieFrame(value, meter()))).toStrictEqual({ list: [{ id: 1 }], map: new Map([["a", new Date(0)]]), bytes: Uint8Array.of(1, 2) });
  });

  it.each<[string, () => unknown]>([
    ["an instance of a class", () => new Place()],
    ["an instance of a class from another context", () => runInNewContext("new (class Place { x = 1; })()")],
    ["an object that inherits from another", () => Object.create({ a: 1 })],
    ["an error", () => new Error("a")],
    ["an error without a prototype", () => Object.setPrototypeOf(new Error("a"), null)],
    ["a wrapped number without a prototype", () => Object.setPrototypeOf(Object.assign(Object(1), { a: 1 }), null)],
    ["a regular expression", () => /x/],
    ["an object with a hidden property", () => Object.defineProperty({ a: 1 }, "b", { value: 1 })],
    ["an object with a symbol property", () => ({ a: 1, [Symbol("b")]: 1 })],
    ["an object with a getter", () => ({ get a() { throw new Error("script code ran"); } })],
    ["an array with a gap", () => [1, , 2]],
    ["an array with only gaps", () => new Array(1_000)],
    ["an array with a named property", () => Object.assign([1], { extra: true })],
    ["an array with a named property and a gap", () => Object.assign([1, , 2], { extra: true })],
    ["an array with a hidden item", () => Object.defineProperty([1, 2], 0, { enumerable: false })],
    ["a resizable buffer", () => new (ArrayBuffer as any)(4, { maxByteLength: 16 })],
    ["a view of a resizable buffer", () => new Uint8Array(new (ArrayBuffer as any)(4, { maxByteLength: 16 }))],
    ["a shared buffer", () => new SharedArrayBuffer(4)],
    ["a symbol", () => Symbol("a")],
  ])("refuses %s", (_label, create) => {
    for (const value of [create(), { list: [create()] }]) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
  });

  it.each<[string, () => unknown]>([
    ["instance of a class", () => new Place()],
    ["array with gaps", () => [1, , 2]],
    ["array with gaps", () => Object.assign([1, , 2], { extra: true })],
    ["properties of its own", () => Object.assign([1], { extra: true })],
    ["hidden property", () => Object.defineProperty({}, "b", { value: 1 })],
    ["symbol property", () => ({ [Symbol("b")]: 1 })],
    ["shared or resizable buffer", () => new SharedArrayBuffer(4)],
  ])("names the cause: %s", (text, create) => {
    expect(() => encodeCookieFrame({ value: create() }, meter())).toThrow(causedBy(text));
  });

  it.each(disguisedObjects)("refuses %s whose prototype was replaced", (_label, create) => {
    for (const value of disguises(create)) {
      expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
      expect(() => encodeCookieFrame({ list: [value] }, meter())).toThrow("cannot be sent");
    }
  });

  const large = "x".repeat(16 * KIB * KIB);
  const changedUrl = () => {
    // Adding a parameter leaves the address text out of date, so reading it would build it again.
    const url = new URL("https://example.test/");
    url.searchParams.append("a", large);
    return url;
  };
  it.each<[string, () => object[]]>([
    ["URLs", () => Array.from({ length: 40 }, changedUrl)],
    ["URL parameters", () => Array(40).fill(new URLSearchParams({ a: large }))],
    ["lists of many URL parameters", () => Array(40).fill(new URLSearchParams("a=1&".repeat(KIB * KIB)))],
    ["WebAssembly modules", () => Array(40).fill(moduleWithExports(50_000))],
  ])("refuses large disguised %s without reading their content", (_label, create) => {
    const values = create().map((value) => Object.setPrototypeOf(Object.assign(value, { a: 1 }), null));
    // Processor time, so that a busy machine does not count. Building the text of these takes far longer than the limit.
    const before = process.cpuUsage();
    for (const value of values) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
    const { user, system } = process.cpuUsage(before);

    expect((user + system) / 1_000).toBeLessThan(400);
  });

  it("recognises disguised files without running getters stored in their place", () => {
    const { run, own, inherited } = watchedBlobState();
    for (const value of [...own, inherited]) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");

    expect(run).not.toHaveBeenCalled();
  });

  it("refuses disguised iterators without running script code", () => {
    const { run, values } = watchedIterators();
    for (const value of values) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");

    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the stack trace limit, also when it cannot be changed", () => {
    const original = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")!;
    const read = vi.fn(() => 7);
    try {
      for (const limit of [{ value: 7, writable: true }, { value: 7, writable: false }, { get: read, set: read }]) {
        Object.defineProperty(Error, "stackTraceLimit", { ...limit, configurable: true });
        const before = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
        encodeCookieFrame({ a: 1 }, meter());
        expect(Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")).toEqual(before);
        delete (Error as { stackTraceLimit?: number }).stackTraceLimit;
      }
    } finally {
      Object.defineProperty(Error, "stackTraceLimit", original);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a value that inherits from a proxy without running its traps", () => {
    const { trap, value } = inheritsProxy();

    expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
    expect(trap).not.toHaveBeenCalled();
  });

  it("keeps the buffer behind views, their offsets and their sharing", () => {
    const buffer = Uint8Array.from({ length: 64 }, (_, index) => index).buffer;
    const value = { small: new Uint8Array(buffer, 32, 16), wide: new Uint16Array(buffer, 8, 4), data: new DataView(buffer, 3, 5), buffer };
    const decoded = decodeCookieFrame<typeof value>(encodeCookieFrame(value, meter()));

    expect(decoded).toEqual(value);
    expect([decoded.small.byteOffset, decoded.wide.byteOffset, decoded.data.byteOffset]).toEqual([32, 8, 3]);
    expect(new Uint8Array(decoded.buffer)).toEqual(new Uint8Array(buffer));
    for (const view of [decoded.small, decoded.wide, decoded.data]) expect(view.buffer).toBe(decoded.buffer);
  });

  it.each<[string, number, (buffer: ArrayBuffer) => ArrayBuffer | ArrayBufferView]>([
    ["buffer", 4, (buffer) => buffer],
    ["view", 10, (buffer) => new Uint8Array(buffer)],
    ["data view", 10, (buffer) => new DataView(buffer)],
  ])("accepts one %s up to the frame limit", (_label, overhead, create) => {
    const largest = TRANSPORT_CHUNK_BYTES - 64 - overhead;
    const value = create(new Uint8Array(largest).fill(7).buffer);
    const bytes = encodeCookieFrame(value, meter());

    expect(bytes.byteLength).toBe(TRANSPORT_CHUNK_BYTES - 64);
    // Compared as bytes, because comparing this many items one by one is slow.
    const decoded = decodeCookieFrame<ArrayBuffer | ArrayBufferView>(bytes);
    const content = (data: ArrayBuffer | ArrayBufferView) => Buffer.from(ArrayBuffer.isView(data) ? data.buffer as ArrayBuffer : data);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.getPrototypeOf(value));
    expect(decoded.byteLength).toBe(largest);
    expect(content(decoded).equals(content(value))).toBe(true);
    expect(() => encodeCookieFrame(create(new ArrayBuffer(largest + 1)), meter())).toThrow("chunk limit");
  });

  it.each<[string, (inner: unknown) => object, number]>([
    ["arrays", (inner) => Object.assign(Array(200 * KIB).fill(0), [inner]), 1],
    // The number of properties is known only once they are listed, so the second object is listed too.
    ["objects", (inner) => ({ ...Array(60 * KIB).fill(0), 0: inner }), 2],
  ])("does not list long %s again at every level", (_label, wrap, listed) => {
    const levels = Array.from({ length: 5 }).reduce<unknown[]>((list) => [wrap(list[0]), ...list], []);
    const { counts } = countListings(() => {
      expect(() => encodeCookieFrame(levels[0], meter())).toThrow("chunk limit");
    });

    expect(levels.map((level) => counts.get(level) ?? 0)).toEqual(levels.map((_, index) => (index < listed ? 1 : 0)));
  });

  it("accepts the longest list that fits, also inside another one", () => {
    // Each of these items takes one byte, and a list four more, with its length.
    const length = TRANSPORT_CHUNK_BYTES - 64 - 4;
    const [list, inner] = [Array(length).fill(null), Array(length - 100).fill(null)];

    expect(encodeCookieFrame(list, meter()).byteLength).toBe(TRANSPORT_CHUNK_BYTES - 64);
    // The outer list takes the 100 bytes that the inner one leaves.
    expect(encodeCookieFrame([inner, ...Array(98).fill(null)], meter()).byteLength).toBe(TRANSPORT_CHUNK_BYTES - 64);
    expect(() => encodeCookieFrame([...list, null], meter())).toThrow("chunk limit");
  });

  it("accepts an object with as many properties as fit", () => {
    // Four bytes for the object with its count, and six for each property: a kind, a length, three letters and null.
    const count = Math.floor((TRANSPORT_CHUNK_BYTES - 64 - 4) / 6);
    const value = Object.fromEntries(Array.from({ length: count }, (_, index) => [index.toString(36).padStart(3, "_"), null]));
    const bytes = encodeCookieFrame(value, meter());

    expect(bytes.byteLength).toBe(4 + count * 6);
    expect(Object.keys(decodeCookieFrame<object>(bytes))).toEqual(Object.keys(value));
    expect(() => encodeCookieFrame({ ...value, more: null }, meter())).toThrow("chunk limit");
  });

  it("accepts overlapping views and refuses them once listing their items would take long", () => {
    const buffer = new ArrayBuffer(128 * KIB);
    const views = (count: number) => Array.from({ length: count }, () => new Uint8Array(buffer));
    expect(decodeCookieFrame(encodeCookieFrame(views(15), meter()))).toHaveLength(15);

    const list = views(400);
    const { counts } = countListings(() => {
      expect(() => encodeCookieFrame(list, meter())).toThrow(causedBy("overlapping views"));
    });
    expect(list.filter((view) => counts.has(view)).length).toBeLessThan(20);
  });

  it("refuses a long array before looking at its items", () => {
    const { counts } = countListings(() => {
      for (const list of [new Array(300 * KIB), Array(300 * KIB).fill(0), new Array(2 ** 32 - 1)]) {
        expect(() => encodeCookieFrame(list, meter())).toThrow("chunk limit");
      }
    });

    expect(counts.size).toBe(0);
  });

  it.each(unsupportedObjects)("refuses %s with or without properties", (_label, create) => {
    for (const value of variants(create)) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
  });

  it.each<[string, () => object]>([
    ["a Map", () => new Map([["x", 3]])],
    ["a Set", () => new Set([1])],
    ["a date", () => new Date(0)],
    ["a buffer", () => new ArrayBuffer(8)],
    ["a typed array", () => new Uint16Array(4)],
    ["a data view", () => new DataView(new ArrayBuffer(8))],
  ])("refuses %s with properties of its own, which would be lost", (_label, create) => {
    expect(decodeCookieFrame(encodeCookieFrame(create(), meter()))).toEqual(create());
    for (const key of ["label", Symbol("label")]) {
      for (const enumerable of [true, false]) {
        expect(() => encodeCookieFrame([Object.defineProperty(create(), key, { value: 1, enumerable })], meter())).toThrow("cannot be sent");
      }
    }
  });

  it("refuses to decode frames that are not valid", () => {
    const encoded = (value: unknown) => [...encodeCookieFrame(value, meter())];
    const bigint = encoded(1n << 8_191n);
    const shared = {};
    const [listTag, mapTag, setTag, objectTag] = [[], new Map(), new Set(), {}].map((value) => encoded(value)[0]);
    const referenceTag = encoded([shared, shared]).at(-2)!;
    const [viewTag, uint8] = encoded(new Uint8Array(1));
    const [, int16] = encoded(new Int16Array(1));
    const eightBytes = encoded(new ArrayBuffer(8));
    const view = (kind: number, offset: number, length: number, buffer = eightBytes) => [viewTag, kind, ...count(offset), ...count(length), ...buffer];
    expect(decodeCookieFrame(Uint8Array.from(view(int16, 2, 4)))).toEqual(new Int16Array(2));

    const frames: [string, number[]][] = [
      ["bytes left over", [...encoded("text"), 0]],
      ["nothing", []],
      ["an unknown kind", [200]],
      ["a missing item", [listTag, 2, ...encoded(1)]],
      ["a list longer than its frame", [listTag, ...count(2 ** 32), ...encoded(1)]],
      ["a map longer than its frame", [mapTag, ...count(2 ** 50)]],
      ["a count that is too large", [listTag, ...Array(20).fill(255), 1]],
      ["a count without an end", [listTag, ...Array(400).fill(128)]],
      ["a count that is not a number", [listTag, ...Array(400).fill(128), 1]],
      ["a reference to nothing", [listTag, 1, referenceTag, 9]],
      ["a repeated property", [objectTag, 2, ...encoded("a"), ...encoded(1), ...encoded("a"), ...encoded(1)]],
      ["a repeated map key", [mapTag, 2, ...encoded("a"), ...encoded(1), ...encoded("a"), ...encoded(1)]],
      ["a repeated set item", [setTag, 2, ...encoded(0), ...encoded(-0)]],
      ["a BigInt that is too large", [bigint[0], ...count(1_025), 0, ...bigint.slice(3)]],
      ["a BigInt without digits", [bigint[0], 0]],
      ["lists nested too deeply", [...Array(130).fill([listTag, 1]).flat(), ...encoded(1)]],
      ["lists nested as deeply as a frame can hold", Array(100_000).fill([listTag, 1]).flat()],
      ["maps nested too deeply in their keys", Array(130).fill([mapTag, 1]).flat()],
      ["a key that is not text", [objectTag, 1, ...encoded(1), ...encoded(1)]],
      ["a view of a number", view(uint8, 0, 1, encoded(1_000_000))],
      ["a view of itself", view(uint8, 0, 1, [referenceTag, 0])],
      ["a view of an unknown kind", view(99, 0, 1)],
      ["a view that ends inside an item", view(int16, 0, 1)],
      ["a view that starts inside an item", view(int16, 1, 2)],
      ["a view that starts after its buffer", view(uint8, 9, 0)],
      ["a view longer than its buffer", view(uint8, 0, 9)],
      ["a view that ends after its buffer", view(uint8, 4, 8)],
    ];
    for (const [label, bytes] of frames) expect(() => decodeCookieFrame(Uint8Array.from(bytes)), label).toThrow();
    // The same frames with nothing repeated and one level less are valid.
    expect(decodeCookieFrame(Uint8Array.from([setTag, 2, ...encoded(0), ...encoded(1)]))).toEqual(new Set([0, 1]));
    expect(decodeCookieFrame(Uint8Array.from([...Array(129).fill([listTag, 1]).flat(), ...encoded(1)]))).toEqual(nest(129));
    // A frame that is part of a larger buffer brought all of it along.
    expect(() => decodeCookieFrame(encodeCookieFrame("text", meter()).subarray(1))).toThrow("not valid");
  });

  const sparse = () => ({ "999": null, "2500": null });
  it.each<[string, () => unknown, number?]>([
    ["a list", sparse],
    ["lists", () => [sparse()]],
    ["Map values", () => new Map([[1, sparse()]]), 4_096],
    ["Map keys", () => new Map([[sparse(), 1]]), 4_096],
    ["Sets", () => new Set([sparse()]), 4_096],
    ["objects", () => ({ "998": sparse() })],
  ])("decodes many objects with whole-number keys in %s without reserving memory for the keys between", (_label, create, length = 5_000) => {
    const value = Array.from({ length }, create);
    const bytes = encodeCookieFrame(value, meter());
    const before = heapInUse();
    const decoded = decodeCookieFrame(bytes);

    // Reserving it takes about 140 MiB.
    expect(heapInUse() - before).toBeLessThan(20);
    expect(decoded).toEqual(value);
  });

  it("keeps the order and the kind of whole-number keys", () => {
    const value = { b: 1, "2500": 2, "10": 3, "01": 4, "4294967294": 5, "4294967295": 6, "99999999999": 7, "9": 8, a: 9 };
    const decoded = decodeCookieFrame<object>(encodeCookieFrame(value, meter()));

    expect(Object.entries(decoded)).toEqual(Object.entries(value));
    expect(Object.getOwnPropertyDescriptors(decoded)).toEqual(Object.getOwnPropertyDescriptors(value));
  });

  it("limits the items that the views of a frame show, as encoding does", () => {
    const encoded = (value: unknown) => [...encodeCookieFrame(value, meter())];
    const shared = {};
    const [listTag, , , , referenceTag] = encoded([shared, shared]);
    const length = 64 * KIB;
    const [viewTag, kind, , ...rest] = encoded(new Uint8Array(length));
    const buffer = rest.slice(count(length).length);
    // The list is object 0, the first view 1, and its buffer 2.
    const frame = (views: number) => Uint8Array.from([
      listTag, views, viewTag, kind, 0, ...count(length), ...buffer,
      ...Array.from({ length: views - 1 }, () => [viewTag, kind, 0, ...count(length), referenceTag, 2]).flat(),
    ]);

    expect(decodeCookieFrame(frame(31))).toHaveLength(31);
    expect(() => decodeCookieFrame(frame(32))).toThrow("not valid");
  });

  it("refuses detached buffers", () => {
    const [view, data] = [new Uint8Array(8), new DataView(new ArrayBuffer(8))];
    structuredClone(null, { transfer: [view.buffer, data.buffer] });
    for (const value of [view, view.buffer, data]) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
  });

  it("accepts a frame of exactly the limit and refuses one more byte without serializing it", () => {
    // One byte for the kind of text and three for its length.
    const largest = TRANSPORT_CHUNK_BYTES - 64 - 4;
    expect(encodeCookieFrame("x".repeat(largest), meter()).byteLength).toBe(TRANSPORT_CHUNK_BYTES - 64);

    const allocate = vi.spyOn(Buffer, "from");
    try {
      expect(() => encodeCookieFrame("x".repeat(largest + 1), meter())).toThrow("chunk limit");
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      allocate.mockRestore();
    }
  });

  it.each([
    ["one-byte text", () => "x".repeat(257 * KIB)],
    ["two-byte text", () => "\u0100".repeat(129 * KIB)],
    ["the buffer behind a small view", () => smallView(257 * KIB)],
    ["fractional numbers", () => Array(200_000).fill(0.5)],
    ["a long array", () => Array(300 * KIB).fill(0)],
    ["a long property name made of digits", () => ({ ["1".repeat(257 * KIB)]: 1 })],
  ])("refuses %s above the limit before serializing it", (_label, create) => {
    // The trailing function cannot be sent, so measuring past the oversized value would report that instead.
    expect(() => encodeCookieFrame([create(), () => {}], meter())).toThrow("exceeds the script transport chunk limit");
  });

  it("copies nothing of a frame that is past the total budget, and charges it", () => {
    const budget = createMeter("Cookie data", KIB);
    encodeCookieFrame("x".repeat(800), budget);
    const { used } = budget;
    const spies = [vi.spyOn(Buffer, "from"), vi.spyOn(DefaultSerializer.prototype, "writeValue")];
    try {
      expect(() => encodeCookieFrame(new ArrayBuffer(KIB), budget)).toThrow("Cookie data exceeds");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(budget.used).toBeGreaterThan(used + KIB);
  });

  it("writes no number of a list that is above the limit", () => {
    const write = vi.spyOn(Buffer.prototype, "writeDoubleLE");
    try {
      expect(() => encodeCookieFrame(Array(30_000).fill(0.5), meter())).toThrow("chunk limit");
      expect(write).not.toHaveBeenCalled();
      expect(decodeCookieFrame(encodeCookieFrame([0.5], meter()))).toEqual([0.5]);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });

  it("refuses unsupported values and frames past the total budget", () => {
    for (const value of [() => {}, new SharedArrayBuffer(8), new WeakRef({}), /x/]) {
      expect(() => encodeCookieFrame({ value }, meter())).toThrow("cannot be sent");
    }
    const budget = createMeter("Cookie data", 200 * KIB);
    encodeCookieFrame("x".repeat(150 * KIB), budget);
    expect(() => budget.reserve(100 * KIB)).toThrow("Cookie data exceeds");
    expect(() => encodeCookieFrame("x".repeat(150 * KIB), budget)).toThrow("Cookie data exceeds");
    expect(() => decodeCookieFrame(new Uint8Array(TRANSPORT_CHUNK_BYTES))).toThrow("chunk limit");
  });
});
