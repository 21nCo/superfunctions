import { randomBytes } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";

import {
  buildInput,
  readArrayBufferBytes,
  readBoxedPrimitive,
  readDataViewBytes,
  readRegExpFlags,
  readRegExpSource,
  readSharedArrayBufferBytes,
  readTypedArrayView,
  type CaseEntry,
  type HiddenSpec,
  type Product,
  type RedactionCase,
  type SafeSpec,
} from "./schema.js";

/** What a reader of the product's output sees, and what a detector flagged. */
export interface DriverRun {
  /** Every string a reader of the output can see, joined. */
  output: string;
  /** Detector entries only: the matched text of each finding. */
  findings?: string[];
  /** Redactor entries: the structured output, for checking named safe fields by path. */
  value?: unknown;
  /** Product-specific facts besides the text (a redaction count, redacted paths, finding IDs), recorded in the floor. */
  details?: Record<string, unknown>;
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
const UNREADABLE_STACK_MARKER = `\u0000secfn-unreadable-native-stack:${randomBytes(8).toString("hex")}\u0000`;
const SNAPSHOT = Symbol("snapshot");
const PROTOTYPE_IDS = new WeakMap<object, symbol>();
const URL_HREF = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.get as (this: URL) => string;
const NATIVE_STACK_IS_ACCESSOR = (() => {
  if (Object.getOwnPropertyDescriptor(Error, "prepareStackTrace") !== undefined) return false;
  const desc = Object.getOwnPropertyDescriptor(new Error(), "stack");
  return desc !== undefined && !("value" in desc);
})();

type StackLookup =
  | { found: false }
  | { found: true; unreadable: true }
  | { found: true; unreadable: false; value: unknown };

/** Looks up a property descriptor along the prototype chain without invoking any getter. */
function propertyDescriptor(value: object, key: string): PropertyDescriptor | undefined {
  for (let current: object | null = value; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return descriptor;
  }
  return undefined;
}

/** Reads a data property through the prototype chain without invoking a getter. */
function dataProperty(value: object, key: string): unknown {
  const descriptor = propertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Looks up a native Error's `stack` descriptor without invoking `Error.prepareStackTrace`
 * or custom getters. On Node 20+, descriptor lookup returns the accessor directly without
 * materializing a lazy stack; on older V8 (Node 18), where descriptor lookup can invoke
 * `prepareStackTrace`, any installed formatter is temporarily suppressed (or, if it cannot
 * be suppressed, the stack is treated as unreadable).
 */
function readErrorStack(error: object): StackLookup {
  const saved: Array<{ target: object; descriptor: PropertyDescriptor; mode: "delete" | "assign" }> = [];
  try {
    if (!NATIVE_STACK_IS_ACCESSOR) {
      const ctors: object[] = [Error];
      for (let proto = Object.getPrototypeOf(error); proto !== null; proto = Object.getPrototypeOf(proto)) {
        const ctor = dataProperty(proto, "constructor");
        if (typeof ctor === "function" && !ctors.includes(ctor)) ctors.push(ctor);
      }
      for (const ctor of ctors) {
        const desc = Object.getOwnPropertyDescriptor(ctor, "prepareStackTrace");
        if (!desc || ("value" in desc && desc.value === undefined)) continue;
        if (desc.configurable && Reflect.deleteProperty(ctor, "prepareStackTrace")) {
          saved.push({ target: ctor, descriptor: desc, mode: "delete" });
          continue;
        }
        if ("value" in desc && desc.writable) {
          (ctor as { prepareStackTrace?: unknown }).prepareStackTrace = undefined;
          saved.push({ target: ctor, descriptor: desc, mode: "assign" });
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(error, "stack") && !Object.prototype.propertyIsEnumerable.call(error, "stack")) {
          return { found: true, unreadable: true };
        }
      }
    }
    const stack = propertyDescriptor(error, "stack");
    if (!stack) return { found: false };
    if ("value" in stack) return { found: true, unreadable: false, value: stack.value };
    return { found: true, unreadable: true };
  } catch {
    return { found: true, unreadable: true };
  } finally {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const entry = saved[i];
      if (entry.mode === "delete") Object.defineProperty(entry.target, "prepareStackTrace", entry.descriptor);
      else (entry.target as { prepareStackTrace?: unknown }).prepareStackTrace = entry.descriptor.value;
    }
  }
}

function walkVisible(
  value: unknown,
  stacks: boolean,
  onText: ((text: string) => void) | undefined,
  onUnreadableStack: () => boolean,
): boolean {
  const seen = new WeakSet<object>();
  const walk = (current: unknown): boolean => {
    if (typeof current === "string") { onText?.(current); return false; }
    if (typeof current === "number" || typeof current === "boolean" || typeof current === "bigint") {
      onText?.(String(current));
      return false;
    }
    if (typeof current === "symbol") { onText?.(current.toString()); return false; }
    if (!current || typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);
    // Built-in accessors and iterators are called directly, so instance overrides never run.
    // Built-ins still fall through to the own-property walk so enumerable own fields (including
    // on cross-realm built-ins) are never dropped from visible output.
    if (current instanceof URL) {
      onText?.(URL_HREF.call(current));
    } else if (current instanceof URLSearchParams) {
      onText?.(URLSearchParams.prototype.toString.call(current));
    } else if (types.isDate(current)) {
      onText?.(Number.isNaN(Date.prototype.getTime.call(current)) ? "Invalid Date" : Date.prototype.toISOString.call(current));
    } else if (types.isMap(current)) {
      for (const [key, entry] of Map.prototype.entries.call(current)) {
        if (walk(key) || walk(entry)) return true;
      }
    } else if (types.isSet(current)) {
      for (const entry of Set.prototype.values.call(current)) {
        if (walk(entry)) return true;
      }
    }
    const isError = types.isNativeError(current);
    if (isError) {
      for (const key of ["name", "message"]) {
        const text = dataProperty(current, key);
        if (typeof text === "string") onText?.(text);
      }
      if (stacks) {
        const stack = readErrorStack(current);
        if (stack.found) {
          if (stack.unreadable) {
            if (onUnreadableStack()) return true;
          } else if (typeof stack.value === "string") {
            onText?.(stack.value);
          } else if (stack.value !== undefined && walk(stack.value)) {
            return true;
          }
        }
      }
    }
    for (const key of Object.getOwnPropertyNames(current)) {
      if (isError && key === "stack") continue;
      if (!Object.prototype.propertyIsEnumerable.call(current, key) && !(isError && key === "cause")) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || (!descriptor.enumerable && !(isError && key === "cause"))) continue;
      onText?.(key);
      if ("value" in descriptor && walk(descriptor.value)) return true;
    }
    return false;
  };
  return walk(value);
}

function hasUnreadableNativeStack(value: unknown): boolean {
  return walkVisible(value, true, undefined, () => true);
}

/**
 * Collects every string a reader could see in a value, without invoking getters.
 * `stacks: false` leaves Error stacks out: they hold machine paths, so span offsets
 * are located without them, while the output a reader sees keeps them.
 * A native Error whose `stack` cannot be read as a data property marks the output
 * unverified so no hidden span is credited as hidden.
 */
export function flatten(value: unknown, { stacks = true }: { stacks?: boolean } = {}): string {
  const parts: string[] = [];
  walkVisible(
    value,
    stacks,
    (text) => void parts.push(text),
    () => { parts.push(UNREADABLE_STACK_MARKER); return false; },
  );
  return parts.join(SEPARATOR);
}

function isSnapshot(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.getOwnPropertyDescriptor(value, SNAPSHOT)?.value === true;
}

/** Maps each distinct prototype object to a unique symbol so snapshot comparisons preserve prototype identity. */
function prototypeToken(proto: object | null): symbol | null {
  if (proto === null) return null;
  let token = PROTOTYPE_IDS.get(proto);
  if (token === undefined) {
    token = Symbol("prototype");
    PROTOTYPE_IDS.set(proto, token);
  }
  return token;
}

/** Captures a getter-free structural snapshot of a value for path-only safe-field equality checks. */
export function snapshot(value: unknown): unknown {
  if (isSnapshot(value)) return value;
  const seen = new Map<object, object>();
  const walk = (current: unknown): unknown => {
    if (current === null || typeof current !== "object") return current;
    const existing = seen.get(current);
    if (existing) return existing;
    const props = Object.create(null) as Record<PropertyKey, unknown>;
    const record: Record<PropertyKey, unknown> = {
      [SNAPSHOT]: true,
      prototype: prototypeToken(Object.getPrototypeOf(current)),
      props,
    };
    seen.set(current, record);
    let skipIndices = -1;
    if (Array.isArray(current)) {
      record.kind = "array";
      record.length = current.length;
    } else if (types.isDate(current)) {
      record.kind = "date";
      record.time = Date.prototype.getTime.call(current);
    } else if (types.isRegExp(current)) {
      record.kind = "regexp";
      record.source = readRegExpSource(current);
      record.flags = readRegExpFlags(current);
      const lastIndex = Object.getOwnPropertyDescriptor(current, "lastIndex");
      record.lastIndex = lastIndex && "value" in lastIndex ? walk(lastIndex.value) : undefined;
    } else if (current instanceof URL) {
      record.kind = "url";
      record.href = URL_HREF.call(current);
    } else if (current instanceof URLSearchParams) {
      record.kind = "urlSearchParams";
      record.text = URLSearchParams.prototype.toString.call(current);
    } else if (types.isMap(current)) {
      record.kind = "map";
      const entries = new Map<unknown, unknown>();
      record.entries = entries;
      for (const [k, v] of Map.prototype.entries.call(current)) entries.set(walk(k), walk(v));
    } else if (types.isSet(current)) {
      record.kind = "set";
      const items = new Set<unknown>();
      record.items = items;
      for (const item of Set.prototype.values.call(current)) items.add(walk(item));
    } else if (types.isArrayBuffer(current)) {
      record.kind = "arrayBuffer";
      const bytes = readArrayBufferBytes(current);
      if (bytes) record.bytes = bytes;
      else record.detached = true;
    } else if (types.isSharedArrayBuffer(current)) {
      record.kind = "sharedArrayBuffer";
      record.bytes = readSharedArrayBufferBytes(current);
    } else if (types.isDataView(current)) {
      record.kind = "dataView";
      const bytes = readDataViewBytes(current);
      if (bytes) record.bytes = bytes;
      else record.detached = true;
    } else if (types.isArrayBufferView(current)) {
      record.kind = "typedArray";
      const view = readTypedArrayView(current);
      record.tag = view.tag;
      if (view.bytes) record.bytes = view.bytes;
      else record.detached = true;
      skipIndices = view.length;
    } else if (types.isBoxedPrimitive(current)) {
      record.kind = "boxed";
      record.primitive = readBoxedPrimitive(current);
    } else if (types.isNativeError(current)) {
      record.kind = "error";
      const descriptorOf = (key: string) => {
        const desc = propertyDescriptor(current, key);
        if (!desc) return undefined;
        return "value" in desc ? { data: walk(desc.value) } : { accessor: [desc.get, desc.set] };
      };
      record.name = descriptorOf("name");
      record.message = descriptorOf("message");
      record.cause = descriptorOf("cause");
      record.errors = descriptorOf("errors");
    } else {
      record.kind = "object";
    }
    for (const key of Reflect.ownKeys(current)) {
      if (skipIndices > 0 && typeof key === "string") {
        const index = Number(key);
        if (Number.isInteger(index) && index >= 0 && index < skipIndices && String(index) === key) continue;
      }
      if (!Object.prototype.propertyIsEnumerable.call(current, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor?.enumerable) continue;
      const entry = "value" in descriptor
        ? { data: walk(descriptor.value) }
        : { accessor: [descriptor.get, descriptor.set] };
      Object.defineProperty(props, key, { value: entry, enumerable: true, configurable: true, writable: true });
    }
    return record;
  };
  return walk(value);
}

/** Reads a dot path (`nested.0.token`) through data descriptors only. */
export function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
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
  /** Getter-free snapshot of the field value for a path-only spec, compared when checking safe fields. */
  value?: unknown;
  /** A hidden span checked only in the output at its path. */
  scoped?: true;
}

/** Resolves a hidden or safe spec to the text it names and a stable span label in the original input. */
export function resolveSpan(
  input: unknown,
  spec: HiddenSpec | SafeSpec,
  { captureValue = false }: { captureValue?: boolean } = {},
): ResolvedSpan {
  const normalized = typeof spec === "string" ? { text: spec } : spec;
  const path = normalized.path;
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
    ...(captureValue && path !== undefined && normalized.text === undefined ? { value: snapshot(scoped) } : {}),
    ...((normalized as { scoped?: true }).scoped ? { scoped: true as const } : {}),
  };
}

/**
 * Fragments of a hidden span between delimiters. A redactor that masks only part of a
 * credential (`token=[REDACTED],tail`) leaves a fragment behind, which counts as a miss.
 */
export function fragments(text: string): string[] {
  return text.split(/[\s,;&#"'=:/@?]+/).filter((part) => part.length >= 3 && part !== text);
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
    safe: (testCase.safe ?? []).map((spec) => resolveSpan(input, spec, { captureValue: true })),
  };
}

export function evaluate(driver: Driver, spans: ResolvedCase, run: DriverRun): CaseFloor {
  const floor: CaseFloor = { hidden: [], missed: [], kept: [], lost: [] };
  const findings = run.findings ?? [];
  let unreadableValue: boolean | undefined;
  const hasUnreadableValue = () => (unreadableValue ??= run.value !== undefined && hasUnreadableNativeStack(run.value));
  const visibleIn = (output: string, text: string) =>
    output.includes(UNREADABLE_STACK_MARKER) || output.includes(text) || fragments(text).some((part) => output.includes(part));
  const visible = (text: string) => visibleIn(run.output, text) || hasUnreadableValue();
  // A scoped span whose field is gone from the output is not hidden there: the value may have moved, so it counts as missed.
  const outputAt = (path: string): string | undefined => {
    const scoped = readPath(run.value, path);
    return scoped === undefined ? undefined : typeof scoped === "string" ? scoped : flatten(scoped);
  };
  const visibleAt = (path: string, text: string) => {
    const scoped = outputAt(path);
    return scoped === undefined || visibleIn(scoped, text);
  };
  if (driver.mode === "report") floor.unflagged = [];
  for (const span of spans.hidden) {
    // A span is flagged only when one finding's match covers all of it.
    const flagged = findings.some((match) => match.includes(span.text));
    const hidden = driver.mode === "redact" ? !(span.scoped ? visibleAt(span.path!, span.text) : visible(span.text))
      : driver.mode === "report" ? findings.length > 0 && !visible(span.text)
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
      kept = isDeepStrictEqual(snapshot(readPath(run.value, span.path)), snapshot(span.value));
    } else if (span.path !== undefined) {
      const scoped = readPath(run.value, span.path);
      kept = (typeof scoped === "string" ? scoped : flatten(scoped)).includes(span.text);
    } else {
      kept = run.output.includes(span.text);
    }
    (kept ? floor.kept : floor.lost).push(span.label);
  }
  if (run.details !== undefined) floor.details = run.details;
  return floor;
}

export interface CaseResult {
  floor: CaseFloor;
  elapsedMs: number;
}

export async function runCase(driver: Driver, testCase: RedactionCase): Promise<CaseResult> {
  // One input per run; spans are resolved from it before the driver runs and are not re-read afterwards.
  const input = buildInput(testCase);
  const spans = resolveCase(testCase, input);
  const started = performance.now();
  const run = await driver.run(testCase, input);
  const elapsedMs = performance.now() - started;
  return { floor: evaluate(driver, spans, run), elapsedMs };
}
