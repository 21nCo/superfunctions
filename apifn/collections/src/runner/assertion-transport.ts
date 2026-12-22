import { types } from "node:util";
import { deserialize, serialize } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES, type Meter } from "./response-transport.js";
import { scriptErrorMessage } from "./script-worker-protocol.js";

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 16 * 1024;
const BRIEF_TEXT_CHARS = 2_000;
const BRIEF_BUDGET_BYTES = 1024 * 1024;
const MAX_DEPTH = 128;
/** Structured-clone framing around one byte array inside a message. */
const ASSERTION_OVERHEAD_BYTES = 16;
/** Structured-clone framing around the message itself. */
const FRAME_OVERHEAD_BYTES = 64;
const MAX_FRAME_BYTES = TRANSPORT_CHUNK_BYTES - FRAME_OVERHEAD_BYTES;
const TOO_LARGE = "[value too large to report]";
const NOT_REPORTABLE = "[value cannot be reported]";

// Read sizes through the built-in getters: a script can shadow the properties.
const getter = (prototype: object, key: string) => Object.getOwnPropertyDescriptor(prototype, key)!.get!;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = getter(typedArrayPrototype, "buffer");
const typedArrayLength = getter(typedArrayPrototype, "byteLength");
const dataViewBuffer = getter(DataView.prototype, "buffer");
const dataViewLength = getter(DataView.prototype, "byteLength");
const arrayBufferLength = getter(ArrayBuffer.prototype, "byteLength");
const sharedBufferLength = getter(SharedArrayBuffer.prototype, "byteLength");

const bufferLength = (buffer: object): number =>
  (types.isSharedArrayBuffer(buffer) ? sharedBufferLength : arrayBufferLength).call(buffer);

export function boundedDiagnostic(text: string, limit = MAX_TEXT_CHARS): string {
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

/**
 * Checks a value before serialization copies it, without invoking its getters.
 * Charges never exceed the serialized size, so a value that fits is not refused for
 * its size; callers still check the serialized bytes. The exception is `countBacking`,
 * which also charges the storage behind a view that the serializer would leave out.
 */
function preflight(value: unknown, budget: number, countBacking: boolean): "ok" | "too-large" | "unsupported" {
  const seen = new WeakSet<object>();
  const backings = new WeakSet<object>();
  let left = budget;
  let unsupported = false;

  const spend = (bytes: number): boolean => (left -= bytes) >= 0;
  const refuse = (): false => {
    unsupported = true;
    return false;
  };
  // The length check comes first so that only text within the budget is scanned.
  const spendText = (text: string): boolean =>
    spend(text.length + 1) && (!/[^\u0000-\u00ff]/.test(text) || spend(text.length));

  function visitView(view: object): boolean {
    const typed = types.isTypedArray(view);
    const length: number = (typed ? typedArrayLength : dataViewLength).call(view);
    // Every view is written out separately, even when several share one buffer.
    if (!spend(length)) return false;
    const backing: object = (typed ? typedArrayBuffer : dataViewBuffer).call(view);
    if (!countBacking || backings.has(backing)) return true;
    backings.add(backing);
    return spend(bufferLength(backing) - length);
  }

  function visitProperties(value: object, depth: number): boolean {
    const isArray = Array.isArray(value);
    if (isArray && value.length > left) return false;
    const keys = Object.keys(value);
    if (keys.length > left) return false;
    // A hole in an array still takes a byte.
    if (isArray && !spend(Math.max(0, value.length - keys.length))) return false;
    for (const key of keys) {
      const isIndex = /^\d+$/.test(key);
      if (!(isIndex ? spend(isArray ? 0 : 2) : spendText(key))) return false;
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) return refuse();
      if (!visit(descriptor.value, depth + 1)) return false;
    }
    return true;
  }

  function visit(value: unknown, depth: number): boolean {
    if (!spend(1)) return false;
    if (typeof value === "string") return spendText(value);
    if (typeof value === "bigint") {
      if (BigInt.asIntN(left * 8 + 1, value) !== value) return false;
      return spend(Math.floor(value.toString(16).length / 2));
    }
    if (typeof value === "symbol" || typeof value === "function") return refuse();
    if (typeof value !== "object" || value === null || seen.has(value)) return true;
    if (depth > MAX_DEPTH || types.isProxy(value)) return refuse();
    seen.add(value);
    if (types.isArrayBufferView(value)) return visitView(value);
    if (types.isAnyArrayBuffer(value)) return spend(bufferLength(value));
    if (types.isMap(value)) {
      for (const [key, item] of Map.prototype.entries.call(value)) {
        if (!visit(key, depth + 1) || !visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (types.isSet(value)) {
      for (const item of Set.prototype.values.call(value)) if (!visit(item, depth + 1)) return false;
      return true;
    }
    if (types.isDate(value)) return true;
    if (types.isRegExp(value) || types.isNativeError(value) || types.isBoxedPrimitive(value)) return refuse();
    return visitProperties(value, depth);
  }

  if (visit(value, 0)) return "ok";
  return unsupported ? "unsupported" : "too-large";
}

/** Copies the bytes into a buffer of exactly their size, because posting a view sends its whole buffer. */
function toBytes(value: unknown): Uint8Array {
  return new Uint8Array(serialize(value));
}

function cookieFrameTooLarge(): RangeError {
  return new RangeError("Cookie data exceeds the script transport chunk limit");
}

/** Serializes a cookie call or reply into the bytes that are both metered and sent. */
export function encodeCookieFrame(value: unknown, meter: Meter): Uint8Array {
  const verdict = preflight(value, MAX_FRAME_BYTES, true);
  if (verdict === "too-large") throw cookieFrameTooLarge();
  if (verdict === "unsupported") throw new TypeError("Cookie data contains a value that cannot be sent to or from a script");
  const bytes = toBytes(value);
  if (bytes.byteLength > MAX_FRAME_BYTES) throw cookieFrameTooLarge();
  meter.spend(bytes.byteLength + FRAME_OVERHEAD_BYTES);
  return bytes;
}

export function decodeCookieFrame<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > MAX_FRAME_BYTES) throw cookieFrameTooLarge();
  return deserialize(bytes) as T;
}

/** Returns the value when it can be reported in full, and a short description otherwise. */
function reportable(value: unknown): unknown {
  try {
    const verdict = preflight(value, MAX_DIAGNOSTIC_BYTES, false);
    if (verdict !== "ok") return verdict === "too-large" ? TOO_LARGE : NOT_REPORTABLE;
    return serialize(value).byteLength <= MAX_DIAGNOSTIC_BYTES ? value : TOO_LARGE;
  } catch {
    return NOT_REPORTABLE;
  }
}

function encodeAssertion(result: AssertionResult, textLimit: number, withValues: boolean): Uint8Array {
  const { name, passed, expected, actual, error } = result;
  // The type declares a string, but JavaScript scripts can name a test with any value.
  const assertion: AssertionResult = {
    name: boundedDiagnostic(typeof name === "string" ? name : scriptErrorMessage(name), textLimit),
    passed,
  };
  if (withValues && expected !== undefined) assertion.expected = reportable(expected);
  if (withValues && actual !== undefined) assertion.actual = reportable(actual);
  if (error !== undefined) assertion.error = boundedDiagnostic(error, textLimit);
  const bytes = toBytes(assertion);
  if (bytes.byteLength + ASSERTION_OVERHEAD_BYTES <= MAX_FRAME_BYTES) return bytes;
  // Repeated references take more bytes in a larger graph, so two values that each fit can overflow together.
  if ("expected" in assertion) assertion.expected = TOO_LARGE;
  if ("actual" in assertion) assertion.actual = TOO_LARGE;
  return toBytes(assertion);
}

/**
 * Serializes each result within the transport limit. Once the detail budget is spent,
 * later results keep their name, outcome and a short message, and a final failed result
 * says so. That result also covers any that no longer fit in the shortened budget.
 */
function* encodeAssertions(results: AssertionResult[]): Generator<Uint8Array> {
  const detailed = createMeter("Assertion results", MAX_TRANSPORT_BYTES - BRIEF_BUDGET_BYTES - TRANSPORT_CHUNK_BYTES);
  const brief = createMeter("Shortened assertion results", BRIEF_BUDGET_BYTES);
  const fits = (meter: Meter, bytes: Uint8Array): boolean => {
    try {
      meter.spend(bytes.byteLength + ASSERTION_OVERHEAD_BYTES);
      return true;
    } catch {
      return false;
    }
  };
  let shortened = false;
  for (const result of results) {
    if (!shortened) {
      const bytes = encodeAssertion(result, MAX_TEXT_CHARS, true);
      if (fits(detailed, bytes)) {
        yield bytes;
        continue;
      }
      shortened = true;
    }
    const bytes = encodeAssertion(result, BRIEF_TEXT_CHARS, false);
    if (!fits(brief, bytes)) break;
    yield bytes;
  }
  if (shortened) {
    yield toBytes({
      name: "assertion results",
      passed: false,
      error: "Assertion results exceeded the transport limit and were shortened",
    } satisfies AssertionResult);
  }
}

/**
 * Groups serialized results into messages. The worker sends these bytes rather than the
 * values, so the metered size is the size sent, whatever buffers the values refer to.
 */
export function* assertionFrames(results: AssertionResult[]): Generator<Uint8Array[]> {
  let frame: Uint8Array[] = [];
  let used = 0;
  for (const bytes of encodeAssertions(results)) {
    const size = bytes.byteLength + ASSERTION_OVERHEAD_BYTES;
    if (frame.length && used + size > MAX_FRAME_BYTES) {
      yield frame;
      frame = [];
      used = 0;
    }
    frame.push(bytes);
    used += size;
  }
  if (frame.length) yield frame;
}

export function decodeAssertionFrame(frame: Uint8Array[]): AssertionResult[] {
  return frame.map((bytes) => deserialize(bytes) as AssertionResult);
}
