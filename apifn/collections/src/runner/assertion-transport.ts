import { serialize } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter } from "./response-transport.js";

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 2_000;

function bounded(value: unknown): unknown {
  try {
    if (value === undefined || serialize(value).byteLength <= MAX_DIAGNOSTIC_BYTES) return value;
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
export function boundAssertions(results: AssertionResult[]): AssertionResult[] {
  const meter = createMeter("Assertion results");
  const briefMeter = createMeter("Shortened assertion results", 1024 * 1024);
  const kept: AssertionResult[] = [];
  let truncated = false;
  for (const { name, passed, expected, actual, error } of results) {
    const full: AssertionResult = { name, passed, expected: bounded(expected), actual: bounded(actual), error };
    try {
      if (!truncated) {
        meter.spend(serialize(full).byteLength);
        kept.push(full);
        continue;
      }
    } catch {
      truncated = true;
    }
    const brief: AssertionResult = {
      name: name.slice(0, MAX_TEXT_CHARS),
      passed,
      error: error === undefined ? undefined : error.slice(0, MAX_TEXT_CHARS),
    };
    try {
      briefMeter.spend(serialize(brief).byteLength);
      kept.push(brief);
    } catch {
      break;
    }
  }
  if (truncated || kept.length < results.length) {
    kept.push({ name: "assertion results", passed: false, error: "Assertion results exceeded the transport limit and were shortened" });
  }
  return kept;
}
