import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createSecurityScanner } from "../../src/scanner/scanner.js";
import { readPath, resolveCase, snapshot, type ResolvedSpan } from "./evaluate.js";
import { pythonRequest } from "./drivers/logfn.js";
import { buildInput, type CaseStatus, type RedactionCase } from "./schema.js";
import { credentialAssignments, isSecretName } from "./secret-literals.js";

const CASES_PATH = fileURLToPath(new URL("./floor/logfn-python-cases.json", import.meta.url));
const scanner = createSecurityScanner();

const AUTH_SCHEME_VALUE = /\b(?:bearer|basic|digest|token)\s+\S{4,}/i;
const URL_CREDENTIALS = /:\/\/[^\s/]+@/;
const LONG_HEX = /[0-9a-f]{16,}/i;
const BASE64_LIKE = /[A-Za-z0-9+/]{16,}={0,2}/;
const CREDENTIAL_LIKE_STRING = /(?:password|passwd|pwd|secret|token|apikey|api_key|api-key|credential|authorization|cookie|private[_ -]?key)/i;

export interface ExportedSpan {
  label: string;
  text: unknown;
  path?: string;
  scoped?: true;
  exact?: true;
  maskedAs?: string;
  value?: unknown;
  hasValue?: true;
}

export interface ExportedLogfnPythonCase {
  id: string;
  status: CaseStatus;
  request: {
    input: unknown;
    options: unknown;
    layers: unknown;
  };
  hidden: ExportedSpan[];
  safe: ExportedSpan[];
}

export interface ExportedLogfnPythonFile {
  schema: "logfn-python-cases.v1";
  cases: ExportedLogfnPythonCase[];
}

/** Chunks by code point: Python never rejoins a surrogate pair split across two JSON strings. */
function splitChunks(text: string, size = 3): { $cat: string[] } {
  const points = Array.from(text);
  const parts: string[] = [];
  for (let index = 0; index < points.length; index += size) parts.push(points.slice(index, index + size).join(""));
  return { $cat: parts };
}

function shouldChunk(text: string, underSecretKey: boolean): boolean {
  if (text.length < 4) return false;
  if (underSecretKey) return true;
  if (credentialAssignments(text).length > 0) return true;
  if (AUTH_SCHEME_VALUE.test(text) || URL_CREDENTIALS.test(text) || LONG_HEX.test(text) || BASE64_LIKE.test(text)) return true;
  if (CREDENTIAL_LIKE_STRING.test(text) && /[:=]/.test(text)) return true;
  return scanner.scanContent(text, { path: "export.json" }).length > 0;
}

/**
 * Compresses long repeated runs (e.g. 64 KiB adversarial strings) into `$repeat` and chunks credential-shaped
 * literals into `$cat`. Every cut falls between code points, so no part holds half a surrogate pair.
 */
export function encodeString(text: string, underSecretKey = false): unknown {
  if (text.length >= 256) {
    const points = Array.from(text);
    const mid = Math.floor(points.length / 2);
    const repeats = (left: number, right: number, period: number) => {
      for (let offset = 0; offset < period; offset += 1) if (points[left + offset] !== points[right + offset]) return false;
      return true;
    };
    for (let period = 1; period <= 24 && mid + 2 * period <= points.length; period += 1) {
      if (!repeats(mid, mid + period, period)) continue;
      let start = mid;
      while (start >= period && repeats(start - period, mid, period)) start -= period;
      let end = mid + period;
      while (end + period <= points.length && repeats(end, mid, period)) end += period;
      const count = (end - start) / period;
      if (count >= 32) {
        const parts: unknown[] = [];
        if (start > 0) parts.push(encodeString(points.slice(0, start).join(""), underSecretKey));
        parts.push({ $repeat: [points.slice(mid, mid + period).join(""), count] });
        if (end < points.length) parts.push(encodeString(points.slice(end).join(""), underSecretKey));
        return parts.length === 1 ? parts[0] : { $cat: parts };
      }
    }
  }
  return shouldChunk(text, underSecretKey) ? splitChunks(text) : text;
}

export function encodeExportValue(value: unknown, underSecretKey = false): unknown {
  if (typeof value === "string") return encodeString(value, underSecretKey);
  if (Array.isArray(value)) return value.map((item) => encodeExportValue(item, underSecretKey));
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  if (entries.length === 1 && (entries[0]![0] === "$cat" || entries[0]![0] === "$repeat" || entries[0]![0] === "$entries")) {
    throw new Error(`cannot encode object with reserved export key ${entries[0]![0]}`);
  }
  if (entries.some(([key]) => shouldChunk(key, false))) {
    return {
      $entries: entries.map(([key, item]) => [
        encodeString(key, shouldChunk(key, false)),
        encodeExportValue(item, underSecretKey || isSecretName(key)),
      ]),
    };
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    Object.defineProperty(result, key, {
      value: encodeExportValue(item, underSecretKey || isSecretName(key)),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

export function decodeExportValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeExportValue);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  if (entries.length === 1) {
    const [key, item] = entries[0]!;
    if (key === "$repeat" && Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "number") {
      return item[0].repeat(item[1]);
    }
    if (key === "$cat" && Array.isArray(item)) {
      return item.map((part) => String(decodeExportValue(part))).join("");
    }
    if (key === "$entries" && Array.isArray(item)) {
      const result: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of item as Array<[unknown, unknown]>) {
        Object.defineProperty(result, String(decodeExportValue(rawKey)), {
          value: decodeExportValue(rawVal),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    Object.defineProperty(result, key, {
      value: decodeExportValue(item),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function encodeSpan(span: ResolvedSpan, isSafe: boolean, input: unknown): ExportedSpan {
  const encoded: ExportedSpan = {
    label: span.label,
    // A masked field's text is its masked value, not input text.
    text: encodeString(span.text, !isSafe && span.maskedAs === undefined),
  };
  if (span.path !== undefined) encoded.path = span.path;
  if (span.scoped) encoded.scoped = true;
  if (span.exact) encoded.exact = true;
  if (span.maskedAs !== undefined) encoded.maskedAs = span.maskedAs;
  if (isSafe && "value" in span) {
    // The span holds a snapshot for comparison; Python needs the field value itself.
    encoded.value = encodeExportValue(readPath(input, span.path!));
    encoded.hasValue = true;
  }
  return encoded;
}

/** Builds the portable JSON case file consumed by `test_logfn_python.py`. */
export function buildLogfnPythonCases(cases: readonly RedactionCase[]): ExportedLogfnPythonFile {
  return {
    schema: "logfn-python-cases.v1",
    cases: cases.map((testCase) => {
      const input = buildInput(testCase);
      const spans = resolveCase(testCase, input);
      const request = pythonRequest(testCase, input);
      return {
        id: testCase.id,
        status: testCase.status,
        request: {
          input: encodeExportValue(request.input),
          options: encodeExportValue(request.options),
          layers: encodeExportValue(request.layers),
        },
        hidden: spans.hidden.map((span) => encodeSpan(span, false, input)),
        safe: spans.safe.map((span) => encodeSpan(span, true, input)),
      };
    }),
  };
}

export function writeLogfnPythonCases(cases: readonly RedactionCase[]): void {
  const file = buildLogfnPythonCases(cases);
  const lines = file.cases.map((entry) => `    ${JSON.stringify(entry)}`);
  const body = `{\n  "schema": ${JSON.stringify(file.schema)},\n  "cases": [\n${lines.join(",\n")}\n  ]\n}\n`;
  writeFileSync(CASES_PATH, body);
}

export function readLogfnPythonCases(): ExportedLogfnPythonFile {
  return JSON.parse(readFileSync(CASES_PATH, "utf8")) as ExportedLogfnPythonFile;
}

export function decodeLogfnPythonCase(entry: ExportedLogfnPythonCase): {
  id: string;
  status: CaseStatus;
  request: { input: unknown; options: unknown; layers: unknown };
  hidden: ResolvedSpan[];
  safe: ResolvedSpan[];
} {
  return {
    id: entry.id,
    status: entry.status,
    request: {
      input: decodeExportValue(entry.request.input),
      options: decodeExportValue(entry.request.options),
      layers: decodeExportValue(entry.request.layers),
    },
    hidden: entry.hidden.map((span) => ({
      label: span.label,
      text: String(decodeExportValue(span.text)),
      ...(span.path !== undefined ? { path: span.path } : {}),
      ...(span.scoped ? { scoped: true as const } : {}),
      ...(span.exact ? { exact: true as const } : {}),
      ...(span.maskedAs !== undefined ? { maskedAs: span.maskedAs } : {}),
    })),
    safe: entry.safe.map((span) => ({
      label: span.label,
      text: String(decodeExportValue(span.text)),
      ...(span.path !== undefined ? { path: span.path } : {}),
      ...(span.hasValue ? { value: snapshot(decodeExportValue(span.value)) } : {}),
    })),
  };
}
