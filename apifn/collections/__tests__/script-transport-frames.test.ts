import { serialize, Serializer } from "node:v8";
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

const smallView = (backingBytes: number) => new Uint8Array(new ArrayBuffer(backingBytes), 32, 16).fill(7);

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
    const { received, total } = transmit(Array.from({ length: 800 }, () => ({ name: "n".repeat(20 * KIB), passed: true })));

    expect(total).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
    expect(received.length).toBeLessThan(800);
    expect(received.at(-1)).toMatchObject({ name: "assertion results", passed: false });
  });

  it("shortens a result whose repeated references outgrow the frame only once combined", () => {
    // Each value fits alone, but object 127 needs a longer reference when other objects come before it.
    const repeated = (objects: number, references: number) => {
      const nodes = Array.from({ length: objects }, () => ({}));
      return [...nodes, ...Array(references).fill(nodes[126])];
    };
    const wide = "\u0100".repeat(16 * KIB);
    const result = { name: wide, passed: false, expected: repeated(16_300, 8_000), actual: repeated(127, 32_000), error: wide };
    expect(serialize(result.expected).byteLength).toBeLessThanOrEqual(64 * KIB);
    expect(serialize(result.actual).byteLength).toBeLessThanOrEqual(64 * KIB);
    const { received, sizes } = transmit([result, result]);

    const text = "[value too large to report]";
    expect(received).toEqual(Array(2).fill({ ...result, expected: text, actual: text }));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  });

  it.each([
    ["binary data", new Uint8Array(200 * KIB), "[value too large to report]"],
    ["text", "x".repeat(65 * KIB), "[value too large to report]"],
    ["two-byte text", "\u0100".repeat(40 * KIB), "[value too large to report]"],
    ["a BigInt", 1n << 600_000n, "[value too large to report]"],
    ["many views of one buffer", Array(100).fill(new ArrayBuffer(KIB)).map((buffer) => new Uint8Array(buffer)), "[value too large to report]"],
    ["a function", () => {}, "[value cannot be reported]"],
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

  it("charges no more than the serialized size before serializing", () => {
    const value = Array.from({ length: 2_900 }, (_, index) => ({ id: index, [`k${index}`]: ["", "é", -1, 0.5, 2n ** 70n, null, , true] }));
    expect(serialize(value).byteLength).toBeLessThan(TRANSPORT_CHUNK_BYTES - 64);
    expect(decodeCookieFrame(encodeCookieFrame(value, meter()))).toEqual(value);
  });

  it.each([
    ["one-byte text", () => "x".repeat(257 * KIB)],
    ["two-byte text", () => "\u0100".repeat(129 * KIB)],
    ["the buffer behind a small view", () => smallView(257 * KIB)],
    ["repeated views of one buffer", () => {
      const buffer = new ArrayBuffer(100 * KIB);
      return [new Uint8Array(buffer), new Uint8Array(buffer), new DataView(buffer)];
    }],
    ["arrays made of holes", () => [new Array(150 * KIB), new Array(150 * KIB)]],
  ])("refuses %s above the limit before serializing it", (_label, create) => {
    // The trailing function cannot be sent, so measuring past the oversized value would report that instead.
    expect(() => encodeCookieFrame([create(), () => {}], meter())).toThrow("exceeds the script transport chunk limit");
  });

  it("refuses unsupported values and frames past the total budget", () => {
    expect(() => encodeCookieFrame({ value: () => {} }, meter())).toThrow("cannot be sent");
    const budget = createMeter("Cookie data", 200 * KIB);
    encodeCookieFrame("x".repeat(150 * KIB), budget);
    expect(() => budget.reserve(100 * KIB)).toThrow("Cookie data exceeds");
    expect(() => encodeCookieFrame("x".repeat(150 * KIB), budget)).toThrow("Cookie data exceeds");
    expect(() => decodeCookieFrame(new Uint8Array(TRANSPORT_CHUNK_BYTES))).toThrow("chunk limit");
  });
});
