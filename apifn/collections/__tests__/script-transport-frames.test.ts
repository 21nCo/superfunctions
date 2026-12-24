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

/** Counts how often each object is enumerated, and lists what the platform's own serializer is given. */
function countEnumerations(run: () => void) {
  const counts = new Map<unknown, number>();
  const { keys } = Object;
  const keysSpy = vi.spyOn(Object, "keys").mockImplementation((object: object) => {
    counts.set(object, (counts.get(object) ?? 0) + 1);
    return keys(object);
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

class Place { x = 1; origin = { x: 0 }; }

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

  it("reports sparse arrays and values at the deepest supported level", () => {
    const sparse: number[] = [];
    sparse[300_000] = 1;
    let nested: unknown = 1;
    for (let level = 0; level <= 128; level++) nested = [nested];
    const result = { name: "sample", passed: false, expected: nested, actual: sparse };
    const { received, total } = transmit([result, { ...result, expected: [nested] }]);

    expect(received[0].expected).toEqual(nested);
    expect((received[0].actual as number[]).length).toBe(300_001);
    expect(Object.keys(received[0].actual as number[])).toEqual(["300000"]);
    expect(received[1].expected).toBe("[value cannot be reported]");
    expect(total).toBeLessThan(KIB);
  });

  it.each([
    ["binary data", new Uint8Array(200 * KIB), "[value too large to report]"],
    ["text", "x".repeat(65 * KIB), "[value too large to report]"],
    ["two-byte text", "\u0100".repeat(40 * KIB), "[value too large to report]"],
    ["a BigInt", 1n << 600_000n, "[value too large to report]"],
    ["many views of one buffer", Array(100).fill(new ArrayBuffer(KIB)).map((buffer) => new Uint8Array(buffer)), "[value too large to report]"],
    ["a function", () => {}, "[value cannot be reported]"],
    ["a promise", Promise.resolve(), "[value cannot be reported]"],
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

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: "[value cannot be reported]" }));
  });

  it("reports class instances and small views of large or shared buffers", () => {
    class Point { x = 1; }
    const actual = { point: new Point(), bare: Object.create(null), views: [smallView(1024 * KIB), new Uint8Array(new SharedArrayBuffer(4))] };
    const { received } = transmit([{ name: "sample", passed: false, actual }]);

    expect(received[0].actual).toEqual({ point: { x: 1 }, bare: {}, views: [new Uint8Array(16).fill(7), new Uint8Array(4)] });
  });

  it("enumerates a value once however often its result is shortened", () => {
    const [expected, inner] = [new Place(), { text: "x".repeat(60 * KIB) }];
    const actual = { inner, list: [inner] };
    const result = { name: "n".repeat(200 * KIB), passed: false, expected, actual, error: "failed" };
    let received: AssertionResult[] = [];
    const { counts, platformChecked } = countEnumerations(() => {
      received = [...assertionFrames([result])].flatMap(decodeAssertionFrame);
    });

    expect(received[0]).toMatchObject({ name: result.name, actual: "[value too large to report]", error: "failed" });
    expect([expected, expected.origin, actual, inner, actual.list].map((object) => counts.get(object))).toEqual([1, 1, 1, 1, 1]);
    // The platform's check of a script's value also runs only once.
    expect(platformChecked).toEqual([expected, actual]);
  });

  it("measures a value that cannot be reported once, however many results share it", () => {
    const [large, unsupported] = [{ text: "x".repeat(65 * KIB) }, { nested: { run() {} } }];
    const results = Array.from({ length: 50 }, () => ({ name: "sample", passed: false, expected: unsupported, actual: large }));
    let received: AssertionResult[] = [];
    const { counts } = countEnumerations(() => {
      received = [...assertionFrames(results)].flatMap(decodeAssertionFrame);
    });

    expect(received).toEqual(results.map((result) => ({ ...result, expected: "[value cannot be reported]", actual: "[value too large to report]" })));
    expect([counts.get(large), counts.get(unsupported)]).toEqual([1, 1]);
  });

  it("limits the work for values that are not reported, over all results together", () => {
    const rows = Array.from({ length: 20_000 }, (_, id) => ({ id }));
    const results = Array.from({ length: 60 }, (_, index) => ({ name: `sample ${index}`, passed: false, actual: { rows } as unknown }));
    results.splice(20, 0, { name: "small", passed: false, actual: { id: 1 } });
    let received: AssertionResult[] = [];
    const { counts } = countEnumerations(() => {
      received = [...assertionFrames(results)].flatMap(decodeAssertionFrame);
    });

    expect(received).toEqual(results.map((result) => (result.name === "small" ? result : { ...result, actual: "[value too large to report]" })));
    // One measurement lists about 7,000 of these objects.
    expect([...counts.values()].reduce((sum, count) => sum + count, 0)).toBeLessThan(150_000);
  });

  it("limits the work for values that are dropped to keep a long name", () => {
    const rows = Array.from({ length: 5_000 }, (_, id) => ({ id }));
    const results = Array.from({ length: 60 }, () => ({ name: "n".repeat(300 * KIB), passed: false, actual: { rows } }));
    const { counts } = countEnumerations(() => {
      for (const frame of assertionFrames(results)) expect(decodeAssertionFrame(frame)[0].passed).toBe(false);
    });

    expect([...counts.values()].reduce((sum, count) => sum + count, 0)).toBeLessThan(150_000);
  });

  it("lists an object with too many properties once, however many values contain it", () => {
    const table = Object.fromEntries(Array.from({ length: 100_000 }, (_, id) => [`key ${id}`, id]));
    const results = Array.from({ length: 20 }, () => ({ name: "sample", passed: false, actual: { table } }));
    let received: AssertionResult[] = [];
    const { counts } = countEnumerations(() => {
      received = [...assertionFrames(results)].flatMap(decodeAssertionFrame);
    });

    expect(received).toEqual(results.map((result) => ({ ...result, actual: "[value too large to report]" })));
    expect(counts.get(table)).toBe(1);
  });

  it("limits the listing of properties and prototypes, over all results together", () => {
    const table = Object.fromEntries([["run", () => {}], ...Array.from({ length: 60_000 }, (_, id) => [`key ${id}`, id])]);
    const { counts } = countEnumerations(() => {
      const results = Array.from({ length: 100 }, () => ({ name: "sample", passed: false, actual: { table } }));
      expect([...assertionFrames(results)].flatMap(decodeAssertionFrame)).toHaveLength(100);
    });
    expect(counts.get(table)).toBeLessThan(25);

    let prototype = {};
    for (let level = 0; level < 5_000; level++) prototype = Object.create(prototype);
    const instances = Array.from({ length: 100 }, () => ({ name: "sample", passed: false, actual: Object.assign(Object.create(prototype), { a: 1 }) }));
    const next = vi.spyOn(Object, "getPrototypeOf");
    try {
      expect([...assertionFrames(instances)].flatMap(decodeAssertionFrame).map(({ actual }) => actual)).toEqual(Array(100).fill({ a: 1 }));
      expect(next.mock.calls.length).toBeLessThan(15_000);
    } finally {
      next.mockRestore();
    }
  });

  it("limits the work for long arrays without items, also when they are sent", () => {
    const sparse = new Array(30_000_000);
    const { counts } = countEnumerations(() => {
      const results = Array.from({ length: 50 }, () => ({ name: "sample", passed: false, actual: [sparse] }));
      expect([...assertionFrames(results)].flatMap(decodeAssertionFrame)[0].actual).toEqual([sparse]);
    });
    expect(counts.get(sparse)).toBeLessThan(5);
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
    const cookie = (value: unknown) => encodeCookieFrame(value, createMeter("Cookie data"));

    expect(() => decodeAssertionFrame(Array(20).fill(new Uint8Array(20 * KIB)))).toThrow("chunk limit");
    for (const bytes of [cookie("text"), cookie(null), cookie([]), cookie({ name: 1, passed: true }), cookie({ name: "sample" })]) {
      expect(() => decodeAssertionFrame([result, bytes])).toThrow("not valid");
    }
  });

  it("refuses an unsupported object everywhere it appears in a result", () => {
    const shared = Object.assign(new WeakMap(), { a: 1 });
    const { received } = transmit([{ name: "sample", passed: false, expected: shared, actual: { shared } }]);

    const text = "[value cannot be reported]";
    expect(received).toEqual([{ name: "sample", passed: false, expected: text, actual: text }]);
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

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: "[value cannot be reported]" }));
  });

  it("abbreviates disguised iterators without running script code", () => {
    const { run, values } = watchedIterators();
    const { received } = transmit(values.map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received).toEqual(Array(3).fill({ name: "sample", passed: false, actual: "[value cannot be reported]" }));
    expect(run).not.toHaveBeenCalled();
  });

  it("recognises disguised files without running getters stored in their place", () => {
    const { run, own, inherited } = watchedBlobState();
    const { received } = transmit([...own, inherited].map((actual) => ({ name: "sample", passed: false, actual })));

    expect(received.map(({ actual }) => actual)).toEqual([...Array(4).fill("[value cannot be reported]"), { a: 1 }]);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not run the traps of a proxy that a value inherits from", () => {
    const { trap, value } = inheritsProxy();
    const { received } = transmit([{ name: "sample", passed: false, actual: [value] }, { name: "next", passed: true }]);

    expect(received).toEqual([{ name: "sample", passed: false, actual: "[value cannot be reported]" }, { name: "next", passed: true }]);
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
      holes: [, 1, , "x", ,],
      named: Object.assign([1, 2], { extra: true }),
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
    const [point, sparse] = [new Place(), [, shared]];
    const value = { shared, point, sparse, map: new Map([["key", shared]]) };
    let bytes = new Uint8Array();
    const { counts, platformChecked } = countEnumerations(() => {
      bytes = encodeCookieFrame(value, meter());
    });

    expect(decodeCookieFrame(bytes)).toEqual({ ...value, point: { x: 1, origin: { x: 0 } } });
    expect([value, shared, point, point.origin, sparse].map((object) => counts.get(object))).toEqual([1, 1, 1, 1, 1]);
    expect(platformChecked).toEqual([value]);
  });

  it("accepts ordinary objects that inherit from built-in prototypes", () => {
    class Tagged { a = 1; get [Symbol.toStringTag]() { return "Tagged"; } }
    class Listed { a = 1; }
    // A script's own class may have the name of a platform class.
    class Response { a = 1; }
    Object.assign(Listed.prototype, { [Symbol.iterator]: Array.prototype[Symbol.iterator] });
    const inherited = Object.assign(Object.create(Error.prototype), { a: 1 });
    const value = [new Tagged(), new Listed(), new Response(), inherited];

    expect(decodeCookieFrame(encodeCookieFrame(value, meter()))).toEqual(Array(4).fill({ a: 1 }));
  });

  it("keeps the class that a program put in place of a platform class it never used", () => {
    // No other test uses this name, because Node loads the class behind it only once.
    const original = Object.getOwnPropertyDescriptor(globalThis, "MessageEvent")!;
    const Own = { MessageEvent: class { a = 1; } }.MessageEvent;
    try {
      Object.defineProperty(globalThis, "MessageEvent", { value: Own, writable: true, configurable: true });
      expect(decodeCookieFrame(encodeCookieFrame(new Own(), meter()))).toEqual({ a: 1 });
      expect(globalThis.MessageEvent).toBe(Own);
    } finally {
      Object.defineProperty(globalThis, "MessageEvent", original);
    }
    expect(() => encodeCookieFrame(new MessageEvent("message"), meter())).toThrow("cannot be sent");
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
    for (const value of own) expect(() => encodeCookieFrame(value, meter())).toThrow("cannot be sent");

    expect(decodeCookieFrame(encodeCookieFrame(inherited, meter()))).toEqual({ a: 1 });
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

  it("sends sparse arrays whose items fit", () => {
    const sparse: number[] = [];
    sparse[300_000] = 1;
    const decoded = decodeCookieFrame<unknown[][]>(encodeCookieFrame([sparse, new Array(150 * KIB)], meter()));

    expect(decoded.map((array) => [array.length, Object.keys(array)])).toEqual([[300_001, ["300000"]], [150 * KIB, []]]);
  });

  it("ignores array items that are not enumerable when refusing long arrays", () => {
    const hidden: number[] = [];
    for (let index = 0; index < 300 * KIB; index++) Object.defineProperty(hidden, index, { value: 0, configurable: true });
    hidden[300 * KIB] = 1;
    const decoded = decodeCookieFrame<number[]>(encodeCookieFrame(hidden, meter()));

    expect([decoded.length, Object.keys(decoded)]).toEqual([300 * KIB + 1, [String(300 * KIB)]]);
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
    expect(() => encodeCookieFrame([Object.assign(create(), { label: "marker" })], meter())).toThrow("cannot be sent");
  });

  it("refuses to decode frames that are not valid", () => {
    const [text, list] = [encodeCookieFrame("text", meter()), encodeCookieFrame([1], meter())];
    // A list whose only item is replaced: by a reference to an object that is not there, and by nothing.
    const reference = Uint8Array.from([...list.slice(0, -2), ...encodeCookieFrame([list, list], meter()).slice(-2)]);
    reference[reference.length - 1] = 9;
    const view = encodeCookieFrame(new Uint8Array(1), meter());
    // A view of a number instead of a buffer would allocate that many bytes.
    const viewOfNumber = Uint8Array.from([...view.slice(0, 4), ...encodeCookieFrame(1_000, meter())]);

    for (const bytes of [Uint8Array.from([...text, 0]), reference, list.slice(0, -1), viewOfNumber]) {
      expect(() => decodeCookieFrame(bytes)).toThrow(/not valid|incomplete/);
    }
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
