import { isDeepStrictEqual, types } from "node:util";

import { buildInput, type CaseEntry, type HiddenSpec, type Product, type RedactionCase, type SafeSpec } from "./schema.js";

/** What a reader of the product's output sees, and what a detector flagged. */
export interface DriverRun {
  /** Every string a reader of the output can see, joined. */
  output: string;
  /** The serialized event text a sink writes, when the product has one; global exact spans are checked in it instead of `output`. */
  serialized?: string;
  /** Detector entries only: the matched text of each finding. */
  findings?: string[];
  /** Redactor entries: the structured output, for checking named safe fields by path. */
  value?: unknown;
  /** Product-specific facts besides the text (a redaction count, redacted paths, finding IDs), recorded in the floor. */
  details?: Record<string, unknown>;
  /** Serialized output size in UTF-8 bytes, when measured directly by the driver. */
  outputBytes?: number;
  /** Adds to `details` after the run is timed, so extra work for a detail does not count towards a case's `maxMs`. */
  lateDetails?: () => Record<string, unknown>;
}

export interface Driver {
  product: Product;
  /** Floor file name when one product has several runtimes (`logfn-python`); defaults to the product. */
  floor?: string;
  /**
   * `redact`: hidden means absent from the output. `detect`: hidden means a finding's match covers it.
   * `report`: hidden means the input was reported and no report prints the span; spans no single finding
   * covers are also listed as `unflagged`, so one finding never stands in for detecting another span.
   */
  mode: "redact" | "detect" | "report";
  entries: readonly CaseEntry[];
  /** Where the shipped implementation comes from, for the README and the floor file. */
  implementation: string;
  /** Resolves to false when the implementation cannot be loaded here (the committed floor is then checked alone). */
  available(): Promise<boolean>;
  run(testCase: RedactionCase, input: unknown): Promise<DriverRun>;
  /** Releases what `run` started (a worker process); called once the driver's suite is done. */
  close?(): Promise<void>;
}

/** The floor one case records: which expected spans the shipped implementation hides and which safe spans it keeps. */
export interface CaseFloor {
  hidden: string[];
  missed: string[];
  kept: string[];
  lost: string[];
  /** `report` mode only: hidden spans no single finding's match covers. */
  unflagged?: string[];
  /** The driver's `details` for this case, when it reports any. */
  details?: Record<string, unknown>;
}

const SEPARATOR = "\n\u0000\n";
const URL_HREF = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.get as (this: URL) => string;

/** Reads a data property through the prototype chain without invoking a getter. */
function dataProperty(value: object, key: string): unknown {
  for (let current: object | null = value; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return "value" in descriptor ? descriptor.value : undefined;
  }
  return undefined;
}

/**
 * Collects every string a reader could see in a value, without invoking getters.
 * `stacks: false` leaves Error stacks out: they hold machine paths, so span offsets
 * are located without them, while the output a reader sees keeps them.
 */
export function flatten(value: unknown, { stacks = true }: { stacks?: boolean } = {}): string {
  const parts: string[] = [];
  const seen = new WeakSet<object>();
  const walk = (current: unknown): void => {
    if (typeof current === "string") return void parts.push(current);
    if (typeof current === "number" || typeof current === "boolean" || typeof current === "bigint") {
      return void parts.push(String(current));
    }
    if (typeof current === "symbol") return void parts.push(current.toString());
    if (!current || typeof current !== "object") return;
    if (seen.has(current)) return;
    seen.add(current);
    // Built-in accessors and iterators are called directly, so instance overrides never run.
    if (current instanceof URL) return void parts.push(URL_HREF.call(current));
    if (current instanceof URLSearchParams) return void parts.push(URLSearchParams.prototype.toString.call(current));
    if (current instanceof Date) {
      return void parts.push(Number.isNaN(Date.prototype.getTime.call(current)) ? "Invalid Date" : Date.prototype.toISOString.call(current));
    }
    if (current instanceof Map) {
      for (const [key, entry] of Map.prototype.entries.call(current)) { walk(key); walk(entry); }
      return;
    }
    if (current instanceof Set) {
      for (const entry of Set.prototype.values.call(current)) walk(entry);
      return;
    }
    const isError = types.isNativeError(current);
    if (isError) {
      for (const key of stacks ? ["name", "message", "stack"] : ["name", "message"]) {
        const text = dataProperty(current, key);
        if (typeof text === "string") parts.push(text);
      }
    }
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(current))) {
      if (!descriptor.enumerable && !(isError && key === "cause")) continue;
      if (isError && key === "stack") continue;
      parts.push(key);
      if ("value" in descriptor) walk(descriptor.value);
    }
  };
  walk(value);
  return parts.join(SEPARATOR);
}

/** Appends a literal key to a dot path; `\` escapes a dot or a backslash in the key, so `{ "a.b": … }` is `a\.b`. */
export function joinPath(path: string | undefined, key: string): string {
  const segment = key.replace(/[\\.]/g, "\\$&");
  return path === undefined ? segment : `${path}.${segment}`;
}

function pathSegments(path: string): string[] {
  const segments = [""];
  for (const [token] of path.matchAll(/\\[\\.]|[^]/g)) {
    if (token === ".") segments.push("");
    else segments[segments.length - 1] += token.length === 2 ? token[1] : token;
  }
  return segments;
}

/** Reads a dot path (`nested.0.token`, with keys escaped as in `joinPath`) through data descriptors only. */
export function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of pathSegments(path)) {
    if (!current || typeof current !== "object") return undefined;
    if (current instanceof Map) {
      current = Map.prototype.get.call(current, segment);
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(current, segment);
    current = descriptor && "value" in descriptor ? descriptor.value : undefined;
  }
  return current;
}

export interface ResolvedSpan {
  label: string;
  text: string;
  path?: string;
  /** The field value for a path-only spec, compared by identity when checking safe fields. */
  value?: unknown;
  /** A hidden span checked only in the output at its path. */
  scoped?: true;
  /** A hidden span checked as an exact substring in the output, without input offsets or fragment checks. */
  exact?: true;
  /** A hidden field: hidden only when the output holds exactly this value at its path (`text` repeats it). */
  maskedAs?: string;
}

/** Resolves a hidden or safe spec to the text it names and a stable span label in the original input. */
export function resolveSpan(input: unknown, spec: HiddenSpec | SafeSpec): ResolvedSpan {
  const normalized = typeof spec === "string" ? { text: spec } : spec;
  const path = normalized.path;
  const isExact = Boolean((normalized as { exact?: true }).exact);
  const isScoped = Boolean((normalized as { scoped?: true }).scoped);
  const maskedAs = (normalized as { maskedAs?: string }).maskedAs;
  if (isExact) {
    const text = normalized.text;
    if (!text) throw new Error(`span ${JSON.stringify(spec)} resolves to no text`);
    return {
      label: path === undefined ? `exact:${text}` : `${path}:exact:${text}`,
      text,
      ...(path === undefined ? {} : { path }),
      ...(isScoped ? { scoped: true as const } : {}),
      exact: true,
    };
  }
  // A masked field names what the output must hold, so it needs no text in the input (a layer may add the field).
  if (maskedAs !== undefined) {
    if (path === undefined) throw new Error(`span ${JSON.stringify(spec)} needs a path`);
    return { label: `${path}:masked`, text: maskedAs, path, scoped: true, maskedAs };
  }
  const scoped = path === undefined ? input : readPath(input, path);
  const base = typeof scoped === "string" ? scoped : flatten(scoped, { stacks: false });
  const text = normalized.text ?? base;
  if (!text) throw new Error(`span ${JSON.stringify(spec)} resolves to no text`);
  const occurrence = (normalized as { occurrence?: number }).occurrence ?? 0;
  let start = -1;
  for (let seen = -1; seen < occurrence;) {
    start = base.indexOf(text, start + 1);
    if (start === -1) break;
    seen += 1;
  }
  if (start === -1) throw new Error(`span ${JSON.stringify(spec)} is not in the input`);
  const range = `${start}-${start + text.length}`;
  return {
    label: path === undefined ? range : `${path}:${range}`,
    text,
    ...(path === undefined ? {} : { path }),
    ...(path !== undefined && normalized.text === undefined ? { value: scoped } : {}),
    ...(isScoped ? { scoped: true as const } : {}),
  };
}

/**
 * Fragments of a hidden span between delimiters. A redactor that masks only part of a
 * credential (`token=[REDACTED],tail`) leaves a fragment behind, which counts as a miss.
 */
export function fragments(text: string): string[] {
  return text.split(/[\s,;&#"'=:/@?]+/).filter((part) => part.length >= 3 && part !== text);
}

/** Entries whose driver reports the `serialized` event, where global exact spans are checked. */
export const SERIALIZED_ENTRIES: ReadonlySet<CaseEntry> = new Set<CaseEntry>(["logfn.redactEvent"]);

/** Whether text that survives unchanged puts an exact span in the serialized event, where JSON escapes the text. */
export function serializedHolds(kept: string, exactText: string): boolean {
  return JSON.stringify(kept).slice(1, -1).includes(exactText);
}

/** Span labels a case declares, in manifest order, for checking a floor entry accounts for each exactly once. */
export function declaredLabels(testCase: RedactionCase, input: unknown): { hidden: string[]; safe: string[] } {
  return {
    hidden: testCase.hidden.map((spec) => resolveSpan(input, spec).label),
    safe: (testCase.safe ?? []).map((spec) => resolveSpan(input, spec).label),
  };
}

interface ResolvedCase {
  hidden: ResolvedSpan[];
  safe: ResolvedSpan[];
}

/** Resolves every declared span of a case once, from the exact input the driver will receive. */
export function resolveCase(testCase: RedactionCase, input: unknown): ResolvedCase {
  return {
    hidden: testCase.hidden.map((spec) => resolveSpan(input, spec)),
    safe: (testCase.safe ?? []).map((spec) => resolveSpan(input, spec)),
  };
}

export function evaluate(driver: Driver, spans: ResolvedCase, run: DriverRun): CaseFloor {
  const floor: CaseFloor = { hidden: [], missed: [], kept: [], lost: [] };
  const findings = run.findings ?? [];
  const visibleIn = (output: string, text: string, exact = false) =>
    output.includes(text) || (!exact && fragments(text).some((part) => output.includes(part)));
  // An exact text is looked for in the serialized event alone, as the conformance suites do: decoding drops JSON
  // escapes and punctuation, so the flattened output both misses and invents matches.
  const visible = (text: string, exact = false) => visibleIn(exact ? run.serialized ?? run.output : run.output, text, exact);
  // A scoped span whose field is gone from the output is not hidden there: the value may have moved, so it counts as missed.
  const outputAt = (path: string): string | undefined => {
    const scoped = readPath(run.value, path);
    return scoped === undefined ? undefined : typeof scoped === "string" ? scoped : flatten(scoped);
  };
  const visibleAt = (path: string, text: string, exact = false) => {
    const scoped = outputAt(path);
    return scoped === undefined || visibleIn(scoped, text, exact);
  };
  if (driver.mode === "report") floor.unflagged = [];
  for (const span of spans.hidden) {
    // A span is flagged only when one finding's match covers all of it.
    const flagged = findings.some((match) => match.includes(span.text));
    const hidden = driver.mode === "redact"
      ? span.maskedAs !== undefined ? readPath(run.value, span.path!) === span.maskedAs
        : !(span.scoped ? visibleAt(span.path!, span.text, span.exact) : visible(span.text, span.exact))
      : driver.mode === "report" ? findings.length > 0 && !visible(span.text, span.exact)
        : flagged;
    (hidden ? floor.hidden : floor.missed).push(span.label);
    if (driver.mode === "report" && !flagged) floor.unflagged!.push(span.label);
  }
  for (const span of spans.safe) {
    let kept: boolean;
    if (driver.mode !== "redact") {
      // Scanners never print the scanned text, so safe means no finding flags it.
      kept = !findings.some((match) => match.includes(span.text) || span.text.includes(match));
    } else if (span.path !== undefined && "value" in span) {
      // A named field must survive at its own path with an equal value of the same type.
      kept = isDeepStrictEqual(readPath(run.value, span.path), span.value);
    } else if (span.path !== undefined) {
      const scoped = readPath(run.value, span.path);
      kept = (typeof scoped === "string" ? scoped : flatten(scoped)).includes(span.text);
    } else {
      kept = run.output.includes(span.text);
    }
    (kept ? floor.kept : floor.lost).push(span.label);
  }
  if (run.details !== undefined || run.lateDetails) floor.details = { ...run.details, ...run.lateDetails?.() };
  return floor;
}

export function measureOutputBytes(run: DriverRun): number {
  if (run.outputBytes !== undefined) return run.outputBytes;
  if (run.serialized !== undefined) return Buffer.byteLength(run.serialized, "utf8");
  if (run.value !== undefined) {
    try {
      const serialized = JSON.stringify(run.value);
      if (serialized !== undefined) return Buffer.byteLength(serialized, "utf8");
    } catch {
      // Non-JSON values (cycles, BigInt) fall back to the flattened text length.
    }
  }
  return Buffer.byteLength(run.output, "utf8");
}

export interface CaseResult {
  floor: CaseFloor;
  elapsedMs: number;
  outputBytes?: number;
}

export async function runCase(driver: Driver, testCase: RedactionCase): Promise<CaseResult> {
  // One input per run; spans are resolved from it before the driver runs and are not re-read afterwards.
  const input = buildInput(testCase);
  const spans = resolveCase(testCase, input);
  const started = performance.now();
  const run = await driver.run(testCase, input);
  const elapsedMs = performance.now() - started;
  const outputBytes = run.outputBytes !== undefined || testCase.bounds?.maxOutputBytes !== undefined
    ? measureOutputBytes(run)
    : undefined;
  return { floor: evaluate(driver, spans, run), elapsedMs, ...(outputBytes !== undefined ? { outputBytes } : {}) };
}
