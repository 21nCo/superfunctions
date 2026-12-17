import { buildInput, type CaseEntry, type HiddenSpec, type Product, type RedactionCase, type SafeSpec } from "./schema.js";

/** What a reader of the product's output sees, and what a detector flagged. */
export interface DriverRun {
  /** Every string a reader of the output can see, joined. */
  output: string;
  /** Detector entries only: the matched text of each finding. */
  findings?: string[];
}

export interface Driver {
  product: Product;
  /**
   * `redact`: hidden means absent from the output. `detect`: hidden means a finding's match covers it.
   * `report`: hidden means the input was reported and no report prints the span.
   */
  mode: "redact" | "detect" | "report";
  entries: readonly CaseEntry[];
  /** Where the shipped implementation comes from, for the README and the floor file. */
  implementation: string;
  /** Resolves to false when the implementation cannot be loaded here (the committed floor is then checked alone). */
  available(): Promise<boolean>;
  run(testCase: RedactionCase, input: unknown): Promise<DriverRun>;
}

/** The floor one case records: which expected spans the shipped implementation hides and which safe spans it keeps. */
export interface CaseFloor {
  hidden: string[];
  missed: string[];
  kept: string[];
  lost: string[];
}

const SEPARATOR = "\n\u0000\n";

/** Collects every string a reader could see in a value, without invoking getters. */
export function flatten(value: unknown): string {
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
    if (current instanceof URL) return void parts.push(current.href);
    if (current instanceof URLSearchParams) return void parts.push(current.toString());
    if (current instanceof Date) return void parts.push(Number.isNaN(current.getTime()) ? "Invalid Date" : current.toISOString());
    if (current instanceof Map) {
      for (const [key, entry] of current) { walk(key); walk(entry); }
      return;
    }
    if (current instanceof Set) {
      for (const entry of current) walk(entry);
      return;
    }
    const isError = current instanceof Error || Object.prototype.toString.call(current) === "[object Error]";
    if (isError) {
      const error = current as Error;
      parts.push(error.name, error.message);
      if (error.stack) parts.push(error.stack);
    }
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(current))) {
      if (!descriptor.enumerable && !(isError && key === "cause")) continue;
      parts.push(key);
      if ("value" in descriptor) walk(descriptor.value);
    }
  };
  walk(value);
  return parts.join(SEPARATOR);
}

/** Reads a dot path (`nested.0.token`) through data descriptors only. */
export function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    if (current instanceof Map) {
      current = current.get(segment);
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(current, segment);
    current = descriptor && "value" in descriptor ? descriptor.value : undefined;
  }
  return current;
}

interface ResolvedSpan {
  label: string;
  text: string;
}

/** Resolves a hidden or safe spec to the text it names and a stable span label in the original input. */
export function resolveSpan(input: unknown, spec: HiddenSpec | SafeSpec): ResolvedSpan {
  const normalized = typeof spec === "string" ? { text: spec } : spec;
  const path = normalized.path;
  const scoped = path === undefined ? input : readPath(input, path);
  const text = normalized.text ?? (typeof scoped === "string" ? scoped : flatten(scoped));
  const base = typeof scoped === "string" ? scoped : flatten(scoped);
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
  return { label: path === undefined ? range : `${path}:${range}`, text };
}

export function evaluate(driver: Driver, testCase: RedactionCase, input: unknown, run: DriverRun): CaseFloor {
  const floor: CaseFloor = { hidden: [], missed: [], kept: [], lost: [] };
  const findings = run.findings ?? [];
  for (const spec of testCase.hidden) {
    const span = resolveSpan(input, spec);
    const absent = !run.output.includes(span.text);
    const hidden = driver.mode === "redact" ? absent
      : driver.mode === "report" ? findings.length > 0 && absent
        : findings.some((match) => match.includes(span.text));
    (hidden ? floor.hidden : floor.missed).push(span.label);
  }
  for (const spec of testCase.safe ?? []) {
    const span = resolveSpan(input, spec);
    const kept = driver.mode === "redact"
      ? run.output.includes(span.text)
      : !findings.some((match) => match.includes(span.text) || span.text.includes(match));
    (kept ? floor.kept : floor.lost).push(span.label);
  }
  return floor;
}

export interface CaseResult {
  floor: CaseFloor;
  elapsedMs: number;
}

export async function runCase(driver: Driver, testCase: RedactionCase): Promise<CaseResult> {
  const input = buildInput(testCase);
  const started = performance.now();
  const run = await driver.run(testCase, input);
  const elapsedMs = performance.now() - started;
  return { floor: evaluate(driver, testCase, buildInput(testCase), run), elapsedMs };
}
