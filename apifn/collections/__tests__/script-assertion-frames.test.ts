import { Serializer } from "node:v8";
import { runInNewContext } from "node:vm";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { assertionFrames, decodeAssertionFrame, encodeCookieFrame } from "../src/runner/assertion-transport.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES } from "../src/runner/response-transport.js";
import type { AssertionResult } from "../src/types.js";

const KIB = 1024;
const TOO_LARGE = "[value too large to report]";
const LEFT_OUT = "[value left out: the results hold too many objects]";
const NOT_REPORTED = expect.stringMatching(/^\[value cannot be reported(: [\w ,]+)?\]$/);

const sample = (detail: Partial<AssertionResult> = {}): AssertionResult => ({ name: "sample", passed: false, ...detail });
const view = (backingBytes: number) => new Uint8Array(new ArrayBuffer(backingBytes), 32, 16).fill(7);
const receive = (results: AssertionResult[]) => [...assertionFrames(results)].flatMap(decodeAssertionFrame);
const cookie = (value: unknown) => encodeCookieFrame(value, createMeter("Cookie data"));

/** Structured-clone size of a whole message. Unlike `DefaultSerializer`, this counts the buffer behind each view. */
function postedBytes(message: unknown): number {
  const serializer = new Serializer();
  serializer.writeHeader();
  serializer.writeValue(message);
  return serializer.releaseBuffer().byteLength;
}

/** Sends the frames through a real message port and returns what arrives, with the bytes sent in each message. */
function transmit(results: AssertionResult[]) {
  const { port1, port2 } = new MessageChannel();
  const received: AssertionResult[] = [];
  const sizes: number[] = [];
  try {
    for (const assertions of assertionFrames(results)) {
      const posted = { kind: "assertions", assertions };
      port1.postMessage(posted);
      const { message } = receiveMessageOnPort(port2)!;
      expect(message.assertions.buffer.byteLength).toBe(assertions.byteLength);
      sizes.push(postedBytes(posted));
      received.push(...decodeAssertionFrame(message.assertions));
    }
  } finally {
    port1.close();
  }
  return { received, sizes, total: sizes.reduce((sum, size) => sum + size, 0) };
}

class Place { x = 1; }

describe("assertion frames", () => {
  it("sends results as they are when they fit", () => {
    const shared = { id: 1 };
    const results = [
      sample({ expected: 1, actual: "1", error: "expected 1" }),
      sample({ name: "", passed: true }),
      sample({ expected: null, actual: { list: [shared, shared], map: new Map([["a", new Date(5)]]), big: 5n } }),
      sample({ actual: Object.assign(Object.create(null), { a: undefined }) }),
    ];

    expect(receive(results)).toEqual(results);
    expect(Object.keys(receive(results)[1])).toEqual(["name", "passed"]);
    expect([...assertionFrames([])]).toEqual([]);
  });

  it("sends a view with only the bytes it shows", () => {
    const { received, total } = transmit([
      sample({ expected: view(1024 * KIB), actual: { bytes: view(200 * KIB), data: new DataView(new ArrayBuffer(200 * KIB), 8, 4) } }),
      sample({ actual: [new Uint8Array(new SharedArrayBuffer(4)), new Uint16Array(new ArrayBuffer(8), 2, 1).fill(3)] }),
    ]);

    const bytes = new Uint8Array(16).fill(7);
    expect(received).toEqual([
      sample({ expected: bytes, actual: { bytes, data: new DataView(new ArrayBuffer(4)) } }),
      sample({ actual: [new Uint8Array(4), Uint16Array.of(3)] }),
    ]);
    expect((received[0].expected as Uint8Array).buffer.byteLength).toBe(16);
    expect(total).toBeLessThan(KIB);
  });

  it("fits every message, and all messages together, in the budgets", () => {
    const results = Array.from({ length: 400 }, (_, index) => ({
      name: `sample ${index}`,
      passed: index % 2 === 0,
      actual: [new Float64Array(30 * KIB / 8), view(64 * KIB), new DataView(new ArrayBuffer(8 * KIB), 8, 8)],
    }));
    const { received, sizes, total } = transmit(results);

    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
    expect(total).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    expect(total).toBeGreaterThan(8 * 1024 * KIB);
    expect(received.slice(0, 400).map(({ name, passed }) => ({ name, passed }))).toEqual(results.map(({ name, passed }) => ({ name, passed })));
    expect([received[0].actual, received[399].actual]).toEqual([expect.any(Array), undefined]);
    expect(received.slice(400)).toEqual([sample({ name: "assertion results", error: expect.stringContaining("shortened") })]);
  });

  it("fits the largest result in one message", () => {
    const text = "\u0100".repeat(16 * KIB);
    const value = new Uint8Array(64 * KIB - 20);
    const { received, sizes } = transmit([sample({ name: text, expected: value, actual: value, error: text })]);

    expect(received).toEqual([sample({ name: text, expected: value, actual: value, error: text })]);
    expect(sizes).toEqual([expect.any(Number)]);
    expect(sizes[0]).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  });

  it("ends with a failed result when even shortened results do not fit", () => {
    const { received, total } = transmit(Array(1_200).fill(sample({ name: "n".repeat(20 * KIB), passed: true })));

    expect(total).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    expect(received.length).toBeLessThan(1_200);
    expect(received.at(-2)).toEqual(sample({ name: `${"n".repeat(1_999)}…`, passed: true }));
    expect(received.at(-1)).toMatchObject({ name: "assertion results", passed: false });
  });

  it.each<[string, () => unknown, unknown]>([
    ["binary data", () => new Uint8Array(200 * KIB), TOO_LARGE],
    ["text", () => "x".repeat(65 * KIB), "[text of 66560 characters left out]"],
    ["two-byte text", () => "\u0100".repeat(40 * KIB), "[text of 40960 characters left out]"],
    ["many views of one buffer", () => Array(100).fill(new ArrayBuffer(KIB)).map((buffer) => new Uint8Array(buffer)), TOO_LARGE],
    ["a long list", () => Array(70_000).fill(0), TOO_LARGE],
    ["an instance of a class", () => new Place(), "[value cannot be reported: class instance]"],
    ["a class instance inside a list", () => [new Place()], "[value cannot be reported: class instance]"],
    ["a list with gaps", () => [1, , 2], "[value cannot be reported: array with gaps or extra properties]"],
    ["a getter", () => ({ get a() { throw new Error("script code ran"); } }), "[value cannot be reported: hidden property or getter]"],
    ["a function", () => () => {}, "[value cannot be reported: unsupported type]"],
    ["a proxy", () => new Proxy({}, {}), "[value cannot be reported: unsupported type]"],
    ["an error from another context", () => runInNewContext("new Error('a')"), NOT_REPORTED],
    ["an iterator that looks plain", () => Object.setPrototypeOf([1].values(), null), NOT_REPORTED],
    ["a detached buffer", () => {
      const bytes = new Uint8Array(8);
      structuredClone(null, { transfer: [bytes.buffer] });
      return bytes.buffer;
    }, NOT_REPORTED],
  ])("describes %s and keeps the rest", (_label, create, text) => {
    const next = sample({ name: "next", passed: true });

    expect(receive([sample({ expected: 1, actual: create(), error: "failed" }), next]))
      .toEqual([sample({ expected: 1, actual: text, error: "failed" }), next]);
  });

  it("reports values, also views, at the deepest supported level only", () => {
    const nest = (value: unknown, levels: number) => {
      for (let level = 0; level < levels; level++) value = [value];
      return value;
    };
    const bytes = new Uint8Array(4);
    const tooDeep = "[value cannot be reported: nested too deeply]";

    expect(receive([sample({ expected: nest(1, 129), actual: nest(1, 130) }), sample({ expected: nest(bytes, 127), actual: nest(bytes, 128) })]))
      .toEqual([sample({ expected: nest(1, 129), actual: tooDeep }), sample({ expected: nest(bytes, 127), actual: tooDeep })]);
  });

  it("cuts long text, and replaces text far above the limit by its length", () => {
    const [cut, long] = ["e".repeat(20 * KIB), "e".repeat(64 * KIB + 1)];

    expect(receive([sample({ name: cut, error: cut }), sample({ name: long, error: long })])).toEqual([
      sample({ name: `${"e".repeat(16 * KIB - 1)}…`, error: `${"e".repeat(16 * KIB - 1)}…` }),
      sample({ name: "[text of 65537 characters left out]", error: "[text of 65537 characters left out]" }),
    ]);
  });

  it("keeps results whose name, error or outcome has another type", () => {
    const run = vi.fn(() => "text");
    const results = [
      { name: 5, passed: 1, error: 42n },
      { name: { toString: run }, passed: undefined, error: new Error("failed") },
      { name: Symbol("a"), passed: () => {}, error: Object.defineProperty(new Error("a"), "message", { get: run }) },
      { name: 1n << 600_000n, passed: null, error: null },
    ];

    expect(receive(results as never)).toEqual([
      { name: "5", passed: true, error: "42" },
      { name: "[not text]", passed: false, error: "failed" },
      { name: "[not text]", passed: true, error: "[not text]" },
      { name: "[not text]", passed: false, error: "null" },
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it("limits the objects looked at in all results together, and keeps text and numbers", () => {
    const lists = () => Array.from({ length: 20_000 }, () => ({}));
    const results = Array.from({ length: 120 }, (_, index) => sample({ name: `sample ${index}`, passed: index % 2 === 0, expected: lists(), actual: lists(), error: "failed" }));
    results.push(sample({ expected: 5, actual: "text" }));

    const start = performance.now();
    const frames = [...assertionFrames(results)];
    const elapsed = performance.now() - start;

    const received = frames.flatMap(decodeAssertionFrame);
    expect(elapsed).toBeLessThan(1_000);
    // The limit is reached within the second list.
    expect(received[0]).toEqual({ ...results[0], actual: LEFT_OUT });
    expect(received.slice(1)).toEqual(results.slice(1).map((result) => (result.error ? { ...result, expected: LEFT_OUT, actual: LEFT_OUT } : result)));
    expect(received).toHaveLength(121);
  });

  it.each<[string, () => unknown]>([
    ["lists that hold something unsupported", () => [...Array(60_000).fill(0), () => {}]],
    ["text next to something unsupported", () => ["x".repeat(60 * KIB), () => {}]],
    ["sets that hold something unsupported", () => new Set([...Array(20_000).keys(), () => {}])],
    ["lists that start with something unsupported", () => [() => {}, ...Array(60_000).fill(0)]],
    ["objects with more properties than fit", () => Object.fromEntries(Array.from({ length: 60_000 }, (_, id) => [`key ${id}`, id]))],
    ["objects with too many properties", () => Object.fromEntries(Array.from({ length: 300_000 }, (_, id) => [`key ${id}`, id]))],
  ])("limits the work for %s, although none is sent", (_label, create) => {
    const actual = create();
    const received = receive(Array(8_000).fill(sample({ actual })));

    expect(received).toHaveLength(8_000);
    expect(received[0].actual).not.toBe(LEFT_OUT);
    expect(received.at(-1)).toEqual(sample({ actual: LEFT_OUT }));
  });

  it.each(["error", "actual"] as const)("does not build a very long text in memory: %s", (key) => {
    // Joined from two parts, so the engine builds the whole text only when something reads it.
    const results = Array.from({ length: 24 }, (_, index) => sample({ [key]: `${index % 10}`.repeat(8_000_000) + "e".repeat(8_000_000) }));

    const before = process.memoryUsage().heapUsed;
    const received = receive(results);
    const added = process.memoryUsage().heapUsed - before;

    expect(added).toBeLessThan(32 * KIB * KIB);
    expect(received).toEqual(Array(24).fill(sample({ [key]: "[text of 16000000 characters left out]" })));
  });

  it("refuses frames that are too large or do not hold results", () => {
    const { buffer } = cookie(1);
    const parts = ["sample", true, undefined, undefined, undefined];
    const change = (index: number, value: unknown) => [parts.with(index, value)];
    expect(decodeAssertionFrame(cookie([parts, ...change(4, buffer)]))).toEqual([{ name: "sample", passed: true }, { name: "sample", passed: true, actual: 1 }]);

    const invalid = [
      "text", {}, [1], [[]], [parts.slice(1)], [[...parts, 1]], change(0, 1), change(1, 1), change(2, 1), change(3, 1),
      change(4, new Uint8Array(buffer)), change(4, new ArrayBuffer(0)), change(4, Uint8Array.of(255).buffer),
    ];
    for (const frame of invalid) expect(() => decodeAssertionFrame(cookie(frame))).toThrow("not valid");
    // Text and values are held to the limits of the encoder, also when the frame has room.
    const longest = "x".repeat(16 * KIB);
    const bytes = (length: number) => cookie(new Uint8Array(length)).buffer;
    const overhead = bytes(60 * KIB).byteLength - 60 * KIB;
    const largest = bytes(64 * KIB - overhead);
    expect(largest.byteLength).toBe(64 * KIB);
    expect(decodeAssertionFrame(cookie([[longest, true, longest, largest, undefined]]))).toEqual([
      { name: longest, passed: true, error: longest, expected: new Uint8Array(64 * KIB - overhead) },
    ]);
    const above = bytes(64 * KIB - overhead + 1);
    for (const frame of [change(0, `${longest}x`), change(2, `${longest}x`), change(3, above), change(4, above)]) {
      expect(() => decodeAssertionFrame(cookie(frame))).toThrow("not valid");
    }
    // One buffer that is referred to over and over.
    const { buffer: large } = cookie("x".repeat(60 * KIB));
    expect(() => decodeAssertionFrame(cookie(Array.from({ length: 5 }, () => parts.with(4, large))))).toThrow("not valid");
    expect(() => decodeAssertionFrame(new Uint8Array(TRANSPORT_CHUNK_BYTES))).toThrow("chunk limit");
  });
});
