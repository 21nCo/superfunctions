import { constants } from "node:buffer";
import { DefaultSerializer, Serializer } from "node:v8";
import { runInNewContext } from "node:vm";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import {
  assertionFrames,
  decodeAssertionFrame,
  decodeCookieFrame,
  encodeCookieFrame,
} from "../src/runner/assertion-transport.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES } from "../src/runner/response-transport.js";
import type { AssertionResult } from "../src/types.js";

const KIB = 1024;

/** Size of a posted message. Unlike v8.serialize, this writes each view's whole backing buffer, as postMessage does. */
function postedBytes(message: unknown): number {
  const serializer = new Serializer();
  serializer.writeHeader();
  serializer.writeValue(message);
  return serializer.releaseBuffer().byteLength;
}

/** Sends the frames through a real message port and returns what arrives with the bytes sent. */
function transmit(results: AssertionResult[]) {
  const { port1, port2 } = new MessageChannel();
  const received: AssertionResult[] = [];
  const sizes: number[] = [];
  for (const assertions of assertionFrames(results)) {
    const message = { kind: "assertions", assertions };
    sizes.push(postedBytes(message));
    port1.postMessage(message);
    received.push(...decodeAssertionFrame(receiveMessageOnPort(port2)!.message.assertions));
  }
  port1.close();
  return { received, sizes, total: sizes.reduce((sum, size) => sum + size, 0) };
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
    return { counts, total: [...counts.values()].reduce((sum, count) => sum + count, 0), platformChecked: platformSpy.mock.calls.map(([value]) => value) };
  } finally {
    keysSpy.mockRestore();
    platformSpy.mockRestore();
  }
}

class Place { x = 1; }

const NOT_REPORTED = expect.stringMatching(/^\[value cannot be reported(: class instance)?\]$/);
const TOO_LARGE = "[value too large to report]";
const LEFT_OUT = "[value left out after too many that could not be reported]";

describe("assertion frames", () => {
  it("sends a small view without the buffer behind it", () => {
    const actual = { text: "x".repeat(40 * KIB), view: smallView(200 * KIB) };
    const { received, total } = transmit([{ name: "sample", passed: false, expected: smallView(200 * KIB), actual }]);

    expect(received).toEqual([{ name: "sample", passed: false, expected: new Uint8Array(16).fill(7), actual: { ...actual, view: new Uint8Array(16).fill(7) } }]);
    expect(total).toBeLessThan(41 * KIB);
  });

  it("fits every frame, and all frames together, in the budgets", () => {
    const results = Array.from({ length: 400 }, (_, index) => ({
      name: `sample ${index}`,
      passed: index % 2 === 0,
      actual: [new Uint8Array(30 * KIB), smallView(64 * KIB), new DataView(new ArrayBuffer(8 * KIB), 8, 8)],
    }));
    const { received, sizes, total } = transmit(results);

    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
    expect(total).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    expect(received.slice(0, 400).map(({ name, passed }) => ({ name, passed })))
      .toEqual(results.map(({ name, passed }) => ({ name, passed })));
    expect(received[0].actual).toBeDefined();
    expect(received[399].actual).toBeUndefined();
    expect(received.slice(400)).toEqual([expect.objectContaining({ passed: false, error: expect.stringContaining("shortened") })]);
  });

  it("ends with a failed result when even shortened results do not fit", () => {
    const { received, total } = transmit(Array.from({ length: 1_200 }, () => ({ name: "n".repeat(20 * KIB), passed: true })));

    expect(total).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    expect(received.length).toBeLessThan(1_200);
    expect(received.at(-1)).toMatchObject({ name: "assertion results", passed: false });
  });

  it("shortens values that fit alone but not together with the name", () => {
    const value = "x".repeat(60 * KIB);
    const result = { name: "n".repeat(150 * KIB), passed: false, expected: value, actual: value, error: "failed" };
    const { received, sizes } = transmit([result, result]);

    const text = "[value too large to report]";
    expect(received).toEqual(Array(2).fill({ ...result, expected: text, actual: text }));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  });

  it("keeps a long name in full whenever it fits without the detail", () => {
    const value = new Uint8Array(200 * KIB);
    const error = "\u0100".repeat(20 * KIB);
    const send = (name: string) => transmit([{ name, passed: false, actual: value, error }]).received[0];

    expect(send("n".repeat(17 * KIB))).toMatchObject({ name: "n".repeat(17 * KIB), passed: false });
    // This name leaves too little room for the usual error text.
    const long = send("n".repeat(240 * KIB));
    expect(long).toMatchObject({ name: "n".repeat(240 * KIB), passed: false });
    expect(long.error).toHaveLength(2_000);
    expect(send("n".repeat(300 * KIB))).toMatchObject({ name: `${"n".repeat(16 * KIB - 1)}…`, passed: false });
  });

  it("shortens the error text as far as needed before the name", () => {
    const limit = TRANSPORT_CHUNK_BYTES;
    const send = (length: number) =>
      transmit([{ name: "n".repeat(length), passed: false, actual: new Uint8Array(100 * KIB), error: "e".repeat(20 * KIB) }]);

    for (const [room, errorLength] of [[1_000, 100], [200, 1]]) {
      const { received, sizes } = send(limit - room);
      expect(received).toEqual([{
        name: "n".repeat(limit - room), passed: false, actual: "[value too large to report]", error: `${"e".repeat(errorLength - 1)}…`,
      }]);
      expect(sizes[0]).toBeLessThanOrEqual(limit);
    }
    // With room for nothing else, the whole name and the outcome still arrive.
    expect(send(limit - 110).received).toEqual([{ name: "n".repeat(limit - 110), passed: false }]);
    // A name that is cut leaves room for the error text again.
    const [cut] = send(limit).received;
    expect(cut.name).toBe(`${"n".repeat(16 * KIB - 1)}…`);
    expect(cut.error).toHaveLength(2_000);
  });

  it("sends the other results when one holds a detached buffer or an error that is not text", () => {
    const view = new Uint8Array(8);
    const data = new DataView(new ArrayBuffer(8));
    const buffer = new ArrayBuffer(8);
    structuredClone(null, { transfer: [view.buffer, data.buffer, buffer] });
    const { received } = transmit([
      { name: "detached", passed: false, expected: { view }, actual: buffer },
      { name: "data view", passed: false, actual: data },
      { name: "number", passed: false, error: 42 as never },
      { name: "unreadable", passed: false, error: { toString: null, valueOf: null } as never },
      { name: "next", passed: true },
    ]);

    const text = "[value cannot be reported]";
    expect(received).toEqual([
      { name: "detached", passed: false, expected: text, actual: text },
      { name: "data view", passed: false, actual: text },
      { name: "number", passed: false, error: "42" },
      { name: "unreadable", passed: false, error: expect.any(String) },
      { name: "next", passed: true },
    ]);
  });

  it("reports values at the deepest supported level", () => {
    let nested: unknown = 1;
    for (let level = 0; level <= 128; level++) nested = [nested];
    const { received } = transmit([{ name: "sample", passed: false, expected: nested, actual: [nested] }]);

    expect(received).toEqual([{ name: "sample", passed: false, expected: nested, actual: "[value cannot be reported]" }]);
  });

  it.each([
    ["binary data", new Uint8Array(200 * KIB), "[value too large to report]"],
    ["text", "x".repeat(65 * KIB), "[value too large to report]"],
    ["two-byte text", "\u0100".repeat(40 * KIB), "[value too large to report]"],
    ["a BigInt", 1n << 600_000n, "[value too large to report]"],
    ["many views of one buffer", Array(100).fill(new ArrayBuffer(KIB)).map((buffer) => new Uint8Array(buffer)), "[value too large to report]"],
    ["a function", () => {}, "[value cannot be reported]"],
    ["a promise", Promise.resolve(), "[value cannot be reported: class instance]"],
    ["an instance of a class", new Place(), "[value cannot be reported: class instance]"],
    ["a proxy", new Proxy({}, {}), "[value cannot be reported]"],
  ])("abbreviates %s and keeps the name and outcome", (_label, actual, text) => {
    const { received } = transmit([
      { name: "sample", passed: false, expected: 1, actual, error: "e".repeat(20 * KIB) },
      { name: "next", passed: true },
    ]);

    expect(received).toEqual([
      { name: "sample", passed: false, expected: 1, actual: text, error: `${"e".repeat(16 * KIB - 1)}…` },
      { name: "next", passed: true },
    ]);
  });

  it.each(unsupportedObjects)("abbreviates %s with or without properties", (_label, create) => {
    const { received } = transmit(variants(create).map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: NOT_REPORTED }));
  });

  it("reports objects without a prototype and small views of large or shared buffers", () => {
    const actual = { bare: Object.assign(Object.create(null), { a: 1 }), views: [smallView(1024 * KIB), new Uint8Array(new SharedArrayBuffer(4))] };
    const { received } = transmit([{ name: "sample", passed: false, actual }]);

    expect(received[0].actual).toEqual({ bare: { a: 1 }, views: [new Uint8Array(16).fill(7), new Uint8Array(4)] });
  });

  it("examines a value once however often its result is shortened, and keeps a small one", () => {
    const [expected, inner] = [{ id: 1 }, { text: "x".repeat(60 * KIB) }];
    const actual = { inner, list: [inner] };
    const result = { name: "n".repeat(200 * KIB), passed: false, expected, actual, error: "failed" };
    let received: AssertionResult[] = [];
    const { counts, platformChecked } = countListings(() => {
      received = [...assertionFrames([result])].flatMap(decodeAssertionFrame);
    });

    expect(received).toEqual([{ ...result, actual: TOO_LARGE }]);
    expect([expected, actual, inner, actual.list].map((object) => counts.get(object))).toEqual([1, 1, 1, 1]);
    expect([expected, actual].map((object) => platformChecked.filter((value) => value === object).length)).toEqual([1, 1]);
  });

  it("leaves out objects after too many that could not be reported, and keeps text and numbers", () => {
    const small = { name: "small", passed: false, expected: { id: 1 }, actual: "text" };
    const large = { name: "large", passed: false, expected: 5, actual: { text: "x".repeat(65 * KIB) } };
    const { received } = transmit([...Array(31).fill(large), small, large, small]);

    expect(received.slice(0, 32)).toEqual([...Array(31).fill({ ...large, actual: TOO_LARGE }), small]);
    expect(received.slice(32)).toEqual([{ ...large, actual: TOO_LARGE }, { ...small, expected: LEFT_OUT }]);
  });

  it.each<[string, (rows: object[]) => Partial<AssertionResult>]>([
    ["are too large", (rows) => ({ actual: { rows } })],
    ["cannot be sent", (rows) => ({ actual: [rows.slice(0, 3_000), () => {}] })],
    ["are dropped to keep a long name", (rows) => ({ name: "n".repeat(300 * KIB), actual: rows.slice(0, 5_000) })],
  ])("limits the work for objects that %s, over all results together", (_label, create) => {
    const rows = Array.from({ length: 20_000 }, (_, id) => ({ id }));
    const results = Array.from({ length: 200 }, () => ({ name: "sample", passed: false, ...create(rows) }));
    const { total } = countListings(() => {
      const received = [...assertionFrames(results)].flatMap(decodeAssertionFrame);
      expect(received.filter(({ passed, actual }) => !passed && typeof actual === "string")).toHaveLength(200);
    });

    // One of these objects takes at most about 8,000 listings, and 32 of them are examined.
    expect(total).toBeLessThan(280_000);
  });

  it("lists an object with too many properties once, also when they are hidden", () => {
    const table = Object.fromEntries(Array.from({ length: 100_000 }, (_, id) => [`key ${id}`, id]));
    const hidden = Object.defineProperties({}, Object.fromEntries(Object.keys(table).map((key) => [key, { value: 1 }])));
    const results = [table, hidden].flatMap((object) => Array.from({ length: 10 }, () => ({ name: "sample", passed: false, actual: { object } })));
    let received: AssertionResult[] = [];
    const { counts } = countListings(() => {
      received = [...assertionFrames(results)].flatMap(decodeAssertionFrame);
    });

    expect(received).toEqual(results.map((result) => ({ ...result, actual: TOO_LARGE })));
    expect([counts.get(table), counts.get(hidden)]).toEqual([1, 1]);
  });

  it("does not convert a BigInt that is just too large to text", () => {
    const convert = vi.spyOn(BigInt.prototype, "toString");
    try {
      const { received } = transmit([{ name: "sample", passed: false, actual: (1n << 524_288n) - 1n }]);
      expect(received[0].actual).toBe("[value too large to report]");
      expect(convert).not.toHaveBeenCalled();
    } finally {
      convert.mockRestore();
    }
  });

  it("sends an outcome that is not a boolean as one", () => {
    const { received } = transmit([{ name: "sample", passed: (() => {}) as never }, { name: "next", passed: undefined as never }]);

    expect(received).toEqual([{ name: "sample", passed: true }, { name: "next", passed: false }]);
  });

  it("refuses to decode frames that are too large or do not hold results", () => {
    const [[result]] = [...assertionFrames([{ name: "sample", passed: true }])];
    const text = [...assertionFrames([{ name: "sample", passed: true, actual: "x".repeat(20 * KIB) }])][0][0];
    const cookie = (value: unknown) => encodeCookieFrame(value, createMeter("Cookie data"));
    const parts = (...values: unknown[]) => Uint8Array.from(values.flatMap((value) => [...cookie(value)]));

    expect(() => decodeAssertionFrame(Array(20).fill(text))).toThrow("chunk limit");
    expect(decodeAssertionFrame([parts(["sample", true, "error"], undefined, 1)])).toEqual([{ name: "sample", passed: true, error: "error", actual: 1 }]);
    const headers = ["text", null, {}, [], [1, true, undefined], ["sample", 1, undefined], ["sample", true, 5], ["sample", true, { toString: 1 }], ["sample", true]];
    const damaged = [...headers.map((header) => parts(header, undefined, undefined)), parts(["sample", true, undefined], 1), parts(["sample", true, undefined], 1, 1, 1)];
    for (const bytes of [...damaged, "text", undefined]) expect(() => decodeAssertionFrame([result, bytes as never])).toThrow("not valid");
    expect(() => decodeAssertionFrame([result, , result] as never)).toThrow("not valid");
  });

  it("refuses an unsupported object everywhere it appears in a result", () => {
    const shared = Object.assign(new WeakMap(), { a: 1 });
    const { received } = transmit([{ name: "sample", passed: false, expected: shared, actual: { shared } }]);

    expect(received).toEqual([{ name: "sample", passed: false, expected: NOT_REPORTED, actual: NOT_REPORTED }]);
  });

  it("does not run script code to turn a name or an error into text", () => {
    const run = vi.fn(() => "converted");
    const object = { toString: run, valueOf: run, [Symbol.toPrimitive]: run };
    const failure = Object.defineProperty(new Error(), "message", { get: run });
    const values = [object, Object.assign(() => {}, object), failure, new Proxy(new Error(), { get: run, getOwnPropertyDescriptor: run as never }),
      Object.assign(new Error(), { message: object }), 1n << 10_000_000n];
    const { received } = transmit([
      ...values.map((value) => ({ name: value as never, passed: false, error: value as never })),
      { name: Symbol("sample") as never, passed: false, error: new TypeError("own message") as never },
      { name: null as never, passed: true, error: 5n as never },
    ]);

    expect(received).toEqual([
      ...values.map(() => ({ name: "[not text]", passed: false, error: "[not text]" })),
      { name: "Symbol(sample)", passed: false, error: "own message" },
      { name: "null", passed: true, error: "5" },
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it("sends the other results when a symbol has the longest possible description", () => {
    const symbol = Symbol("x".repeat(constants.MAX_STRING_LENGTH - 3)) as never;
    const { received } = transmit([{ name: symbol, passed: false, error: symbol }, { name: "next", passed: true }]);

    expect(received).toEqual([{ name: "[not text]", passed: false, error: "[not text]" }, { name: "next", passed: true }]);
  });

  it.each(disguisedObjects)("abbreviates %s whose prototype was replaced", (_label, create) => {
    const { received } = transmit(disguises(create).map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: NOT_REPORTED }));
  });

  it("abbreviates disguised iterators without running script code", () => {
    const { run, values } = watchedIterators();
    const { received } = transmit(values.map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: NOT_REPORTED }));
    expect(run).not.toHaveBeenCalled();
  });

  it("recognises disguised files without running getters stored in their place", () => {
    const { run, own, inherited } = watchedBlobState();
    const { received } = transmit([...own, inherited].map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received.map(({ actual }) => actual)).toEqual([...Array(4).fill(NOT_REPORTED), "[value cannot be reported: class instance]"]);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not run the traps of a proxy that a value inherits from", () => {
    const { trap, value } = inheritsProxy();
    const { received } = transmit([{ name: "sample", passed: false, actual: [value] }, { name: "next", passed: true }]);

    expect(received).toEqual([{ name: "sample", passed: false, actual: NOT_REPORTED }, { name: "next", passed: true }]);
    expect(trap).not.toHaveBeenCalled();
  });

  it("does not run getters and accepts a test name that is not a string", () => {
    const read = vi.fn();
    const actual = Object.defineProperty({}, "value", { enumerable: true, get: read });
    const { received } = transmit([{ name: 42 as never, passed: false, actual }]);

    expect(received).toEqual([{ name: "42", passed: false, actual: "[value cannot be reported]" }]);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("cookie frames", () => {
  const meter = () => createMeter("Cookie data");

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
    ["an object with a getter", () => ({ get a() { return 1; } })],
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

  it("names a class instance as the cause", () => {
    expect(() => encodeCookieFrame({ place: new Place() }, meter())).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringContaining("instance of a class") }) }));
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
    const count = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...count(Math.floor(value / 128))]);
    const shared = {};
    const [listTag, mapTag, objectTag] = [[], new Map(), {}].map((value) => encoded(value)[0]);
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
    // A frame that is part of a larger buffer brought all of it along.
    expect(() => decodeCookieFrame(encodeCookieFrame("text", meter()).subarray(1))).toThrow("not valid");
  });

  it("refuses detached buffers", () => {
    const view = new Uint8Array(8);
    structuredClone(null, { transfer: [view.buffer] });
    for (const value of [view, view.buffer]) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");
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
