import { types } from "node:util";
import { deserialize, serialize } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES } from "./response-transport.js";

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 16 * 1024;
const BRIEF_TEXT_CHARS = 2_000;
const BRIEF_BUDGET_BYTES = 1024 * 1024;
const ASSERTION_OVERHEAD_BYTES = 16;
const FRAME_OVERHEAD_BYTES = 64;

export function boundedDiagnostic(text: string, limit = MAX_TEXT_CHARS): string {
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

/**
 * Conservative preflight for script diagnostics and cookie frames. Stop before
 * cloning large values, and never invoke a getter to calculate a frame size.
 */
export function fitsCloneBudget(value: unknown, limit: number): boolean {
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number): boolean {
    if ((limit -= 8) < 0 || depth > 128) return false;
    if (typeof value === "string") return (limit -= value.length * 2) >= 0;
    if (typeof value === "bigint") {
      const bound = 1n << BigInt(limit * 8);
      if (value <= -bound || value >= bound) return false;
      return (limit -= Math.ceil(value.toString(16).length / 2)) >= 0;
    }
    if (typeof value === "symbol" || typeof value === "function") return false;
    if (typeof value !== "object" || value === null || seen.has(value)) return true;
    if (types.isProxy(value)) return false;
    seen.add(value);
    if (types.isTypedArray(value) || types.isAnyArrayBuffer(value) || types.isDataView(value)) {
      return (limit -= value.byteLength) >= 0;
    }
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
    if (types.isRegExp(value) || types.isNativeError(value) || types.isBoxedPrimitive(value)) return false;
    if (Array.isArray(value) && value.length > limit) return false;
    const keys = Object.keys(value);
    if (keys.length > limit / 8) return false;
    for (const key of keys) {
      limit -= key.length * 2;
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) return false;
    }
    return true;
  }
  return visit(value, 0);
}

/** Cookie traffic shares the same maximum message size as other worker data. */
export function requireCookieFrame(value: unknown, meter: ReturnType<typeof createMeter>): void {
  if (!fitsCloneBudget(value, TRANSPORT_CHUNK_BYTES)) throw new RangeError("Cookie data exceeds the script transport chunk limit");
  const bytes = serialize(value).byteLength;
  if (bytes > TRANSPORT_CHUNK_BYTES) throw new RangeError("Cookie data exceeds the script transport chunk limit");
  meter.spend(bytes);
}

function bounded(value: unknown): unknown {
  try {
    if (value === undefined) return value;
    if (!fitsCloneBudget(value, MAX_DIAGNOSTIC_BYTES * 2)) return "[value too large or cannot be reported]";
    const bytes = serialize(value);
    if (bytes.byteLength <= MAX_DIAGNOSTIC_BYTES) return deserialize(bytes);
    return "[value too large to report]";
  } catch {
    return "[value cannot be reported]";
  }
}

/**
 * Keeps assertion diagnostics cloneable and the whole result within the transport limit.
 * Once the limit is reached, later results keep their outcome and a short message, and
 * a final failed result says that detail was dropped, so no recorded result is lost.
 */
function* boundAssertions(results: AssertionResult[]): Generator<{ assertion: AssertionResult; size: number }> {
  const meter = createMeter("Assertion results", MAX_TRANSPORT_BYTES - BRIEF_BUDGET_BYTES - TRANSPORT_CHUNK_BYTES);
  const briefMeter = createMeter("Shortened assertion results", BRIEF_BUDGET_BYTES);
  let truncated = false;
  for (const { name, passed, expected, actual, error } of results) {
    if (!truncated) {
      const assertion: AssertionResult = {
        name: boundedDiagnostic(name),
        passed,
        expected: bounded(expected),
        actual: bounded(actual),
        error: error === undefined ? undefined : boundedDiagnostic(error),
      };
      try {
        const size = assertionSize(assertion);
        meter.spend(size);
        yield { assertion, size };
        continue;
      } catch {
        truncated = true;
      }
    }
    const assertion: AssertionResult = {
      name: boundedDiagnostic(name, BRIEF_TEXT_CHARS),
      passed,
      error: error === undefined ? undefined : boundedDiagnostic(error, BRIEF_TEXT_CHARS),
    };
    try {
      const size = assertionSize(assertion);
      briefMeter.spend(size);
      yield { assertion, size };
    } catch {
      break;
    }
  }
  if (truncated) {
    const assertion: AssertionResult = {
      name: "assertion results",
      passed: false,
      error: "Assertion results exceeded the transport limit and were shortened",
    };
    yield { assertion, size: assertionSize(assertion) };
  }
}

function assertionSize(assertion: AssertionResult): number {
  return serialize(assertion).byteLength + ASSERTION_OVERHEAD_BYTES;
}

export function* assertionFrames(results: AssertionResult[]): Generator<AssertionResult[]> {
  let frame: AssertionResult[] = [];
  let bytes = FRAME_OVERHEAD_BYTES;
  for (const { assertion, size } of boundAssertions(results)) {
    if (bytes + size > TRANSPORT_CHUNK_BYTES) {
      yield frame;
      frame = [];
      bytes = FRAME_OVERHEAD_BYTES;
    }
    frame.push(assertion);
    bytes += size;
  }
  if (frame.length) yield frame;
}
