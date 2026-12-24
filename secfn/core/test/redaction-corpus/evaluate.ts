import { createHash, KeyObject, randomBytes, webcrypto } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";

import ts from "typescript";

import {
  buildInput,
  isIndexBelow,
  readArrayBufferBytes,
  readArrayLength,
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
/** Stands for state the harness cannot read. Text holding it is unknown: never credited as hidden or kept. */
const UNKNOWN_MARKER = `\u0000secfn-unknown:${randomBytes(8).toString("hex")}\u0000`;
const SNAPSHOT = Symbol("snapshot");
const PROTOTYPE_IDS = new WeakMap<object, symbol>();
const URL_HREF = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.get as (this: URL) => string;
/**
 * Whether this engine exposes a native stack as an accessor (Node 22+). Older engines report it as a data
 * property, and reading its descriptor formats the stack. Assigning the probe's stack first keeps any
 * installed formatter from running here.
 */
const NATIVE_STACK_IS_ACCESSOR = (() => {
  const probe = new Error();
  probe.stack = "probe";
  const descriptor = Object.getOwnPropertyDescriptor(probe, "stack");
  return descriptor !== undefined && !("value" in descriptor);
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

/**
 * Looks up an Error's `stack` without running a stack formatter or a custom getter. Where native stacks
 * look like data properties, a non-enumerable one may still be lazy, and reading it would run whichever
 * formatter is configured (own, inherited or from another realm). It is reported as unreadable, the same
 * verdict an accessor stack gets on newer engines.
 */
function readErrorStack(error: object): StackLookup {
  try {
    for (let current: object | null = error; current; current = Object.getPrototypeOf(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, "stack")) continue;
      if (!NATIVE_STACK_IS_ACCESSOR && !Object.prototype.propertyIsEnumerable.call(current, "stack")) {
        return { found: true, unreadable: true };
      }
      const stack = Object.getOwnPropertyDescriptor(current, "stack");
      return stack && "value" in stack
        ? { found: true, unreadable: false, value: stack.value }
        : { found: true, unreadable: true };
    }
    return { found: false };
  } catch {
    return { found: true, unreadable: true };
  }
}

/** JS-implemented built-ins with private state that `snapshot` and `flatten` read through intrinsics. */
const READABLE_PROTOTYPES = new Set<object>([URL.prototype, URLSearchParams.prototype, Buffer.prototype]);

/** Symbol fields Node 18 keeps on every URL and URLSearchParams; the intrinsics already read the state behind them. */
const URL_INTERNAL_KEYS = new Set<PropertyKey>((() => {
  const url = new URL("https://example.test/?q=1");
  return [url.searchParams, url].flatMap((value) => Object.getOwnPropertySymbols(value));
})());

/** Built-ins whose internal state `snapshot` reads through intrinsics. */
function isReadableBuiltIn(value: object): boolean {
  return Array.isArray(value) || types.isDate(value) || types.isRegExp(value) || value instanceof URL || value instanceof URLSearchParams
    || types.isMap(value) || types.isSet(value) || types.isAnyArrayBuffer(value) || types.isArrayBufferView(value)
    || types.isBoxedPrimitive(value) || types.isNativeError(value);
}

/**
 * Whether an object, or anything on its prototype chain, is a proxy. A proxy runs its own code on every read and can
 * show one value through descriptors and another through property reads, so it is unknown and none of its traps run.
 */
function involvesProxy(value: object): boolean {
  for (let current: object | null = value; current; current = Object.getPrototypeOf(current) as object | null) {
    if (types.isProxy(current)) return true;
  }
  return false;
}

/** Node 18 has no global `CryptoKey`; it exposes the class on `webcrypto` instead. */
const CRYPTO_KEY = globalThis.CryptoKey ?? (webcrypto as unknown as { CryptoKey: typeof globalThis.CryptoKey }).CryptoKey;

const PRIVATE_MEMBERS = new WeakMap<object, boolean>();

/** Whether a class itself declares a `#private` member, by its syntax: `#` in a string or comment does not count. */
function declaresPrivateMember(constructor: object, source: string): boolean {
  let found = PRIVATE_MEMBERS.get(constructor);
  if (found === undefined) {
    const statement = ts.createSourceFile("constructor.js", `(${source})`, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS).statements[0];
    const expression = statement && ts.isExpressionStatement(statement) && ts.isParenthesizedExpression(statement.expression)
      ? statement.expression.expression
      : undefined;
    found = expression !== undefined && ts.isClassExpression(expression)
      && expression.members.some((member) => member.name !== undefined && ts.isPrivateIdentifier(member.name));
    PRIVATE_MEMBERS.set(constructor, found);
  }
  return found;
}

/**
 * Whether an object may hold state the harness cannot read. Only recognised built-ins and ordinary objects are
 * readable. Anything else is unknown: an arguments object, a key, a promise, an instance of any other native type,
 * a class with private fields, or an object with non-enumerable own fields. Callers rule out proxies first
 * (`involvesProxy`), so no check here can run code from the value.
 */
function holdsUnreadableState(value: object): boolean {
  const builtIn = isReadableBuiltIn(value);
  if (!builtIn) {
    // Keys are told apart by prototype: `types.isKeyObject` and `types.isCryptoKey` read properties of the value.
    if (types.isArgumentsObject(value) || value instanceof KeyObject || value instanceof CRYPTO_KEY || types.isPromise(value)
      || types.isWeakMap(value) || types.isWeakSet(value) || types.isGeneratorObject(value) || types.isExternal(value)
      || types.isModuleNamespaceObject(value)) return true;
    if (Reflect.ownKeys(value).some((key) => !Object.prototype.propertyIsEnumerable.call(value, key))) return true;
  }
  let proto = Object.getPrototypeOf(value) as object | null;
  while (proto && !READABLE_PROTOTYPES.has(proto)) {
    const parent = Object.getPrototypeOf(proto) as object | null;
    const constructor = Object.getOwnPropertyDescriptor(proto, "constructor")?.value as unknown;
    if (typeof constructor === "function") {
      const source = Function.prototype.toString.call(constructor);
      const isNative = /\{\s*\[native code\]\s*\}\s*$/.test(source);
      // The only native prototype without a parent is a realm's Object.prototype, which holds no state.
      if (isNative ? parent !== null && !builtIn : declaresPrivateMember(constructor, source)) return true;
    } else if (!builtIn && Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)) {
      // Native prototypes without a constructor of their own (iterators) carry a tag; a plain prototype object does not.
      return true;
    }
    proto = parent;
  }
  return false;
}

/** Walks what a reader could see. `onUnknown` hears of each value that cannot be fully read; returning true stops the walk. */
function walkVisible(
  value: unknown,
  stacks: boolean,
  onText: ((text: string) => void) | undefined,
  onUnknown: () => boolean,
): boolean {
  const seen = new WeakSet<object>();
  const walk = (current: unknown): boolean => {
    try {
      return walkValue(current);
    } catch {
      return onUnknown();
    }
  };
  const walkValue = (current: unknown): boolean => {
    if (typeof current === "string") { onText?.(current); return false; }
    if (typeof current === "number" || typeof current === "boolean" || typeof current === "bigint") {
      onText?.(String(current));
      return false;
    }
    if (typeof current === "symbol") { onText?.(current.toString()); return false; }
    if (!current || typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);
    if (involvesProxy(current)) return onUnknown();
    // What can be read of any other unknown value is still walked, so text it shows is found.
    if (holdsUnreadableState(current) && onUnknown()) return true;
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
        const descriptor = propertyDescriptor(current, key);
        if (descriptor && !("value" in descriptor)) {
          if (onUnknown()) return true;
        } else if (typeof descriptor?.value === "string") onText?.(descriptor.value);
      }
      if (stacks) {
        const stack = readErrorStack(current);
        if (stack.found) {
          if (stack.unreadable) {
            if (onUnknown()) return true;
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
      if ("value" in descriptor ? walk(descriptor.value) : onUnknown()) return true;
    }
    return false;
  };
  return walk(value);
}

function holdsUnknown(value: unknown): boolean {
  return walkVisible(value, true, undefined, () => true);
}

/**
 * Collects every string a reader could see in a value, without invoking getters.
 * `stacks: false` leaves Error stacks out: they hold machine paths, so span offsets
 * are located without them, while the output a reader sees keeps them.
 * A value that cannot be fully read (a lazy or accessor stack, a proxy, an object with
 * internal state) adds a marker, so no hidden span is credited as hidden.
 */
export function flatten(value: unknown, { stacks = true }: { stacks?: boolean } = {}): string {
  const parts: string[] = [];
  walkVisible(
    value,
    stacks,
    (text) => void parts.push(text),
    () => { parts.push(UNKNOWN_MARKER); return false; },
  );
  return parts.join(SEPARATOR);
}

/** Whether safe text is in the output itself, not in the marker `flatten` adds for an unknown value. */
function keepsText(output: string, text: string): boolean {
  return output.split(UNKNOWN_MARKER).some((part) => part.includes(text));
}

function isSnapshot(value: object): boolean {
  return Object.getOwnPropertyDescriptor(value, SNAPSHOT)?.value === true;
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

/**
 * Captures a getter-free structural snapshot of a value for path-only safe-field equality checks. Only plain data
 * read in full can equal another snapshot: a value that cannot be fully read, an accessor, a function and a path
 * that could not be read each get a unique `unknown` symbol. Never throws.
 */
export function snapshot(value: unknown): unknown {
  const seen = new Map<object, object>();
  const walk = (current: unknown): unknown => {
    if (typeof current === "function" || (typeof current === "string" && current.includes(UNKNOWN_MARKER))) {
      return { [SNAPSHOT]: true, unknown: Symbol("unknown") };
    }
    if (current === null || typeof current !== "object") return current;
    const existing = seen.get(current);
    if (existing) return existing;
    const record: Record<PropertyKey, unknown> = { [SNAPSHOT]: true };
    seen.set(current, record);
    try {
      if (involvesProxy(current)) {
        record.unknown = Symbol("unknown");
        return record;
      }
      if (isSnapshot(current)) return current;
      if (holdsUnreadableState(current)) record.unknown = Symbol("unknown");
      else capture(current, record);
    } catch {
      record.unknown = Symbol("unknown");
    }
    return record;
  };
  const capture = (current: object, record: Record<PropertyKey, unknown>): void => {
    const props = Object.create(null) as Record<PropertyKey, unknown>;
    record.prototype = prototypeToken(Object.getPrototypeOf(current));
    record.props = props;
    let skipIndices = 0;
    let elements = 0;
    if (Array.isArray(current)) {
      record.kind = "array";
      elements = readArrayLength(current);
      record.length = elements;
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
        // An accessor here (DOMException) computes the text from state that is not read.
        return "value" in desc ? { data: walk(desc.value) } : { unknown: Symbol("unknown") };
      };
      record.name = descriptorOf("name");
      record.message = descriptorOf("message");
      record.cause = descriptorOf("cause");
      record.errors = descriptorOf("errors");
    } else {
      record.kind = "object";
    }
    for (const key of Reflect.ownKeys(current)) {
      if (isIndexBelow(key, skipIndices)) continue;
      if (URL_INTERNAL_KEYS.has(key) && (current instanceof URL || current instanceof URLSearchParams)) continue;
      // An occupied array slot is an element whether or not it is enumerable; a hole has no own key.
      const isElement = isIndexBelow(key, elements);
      if (!isElement && !Object.prototype.propertyIsEnumerable.call(current, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || (!isElement && !descriptor.enumerable)) continue;
      const entry = "value" in descriptor
        ? { data: walk(descriptor.value) }
        : { unknown: Symbol("unknown") };
      Object.defineProperty(props, key, { value: entry, enumerable: true, configurable: true, writable: true });
    }
  };
  return walk(value);
}

/** Whether text stands for, or includes, a value the harness could not read. */
export function holdsUnknownMarker(text: string): boolean {
  return text.includes(UNKNOWN_MARKER);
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

/** Reads a dot path (`nested.0.token`, with keys escaped as in `joinPath`) through data descriptors only. A path through a proxy reads as the unknown marker. */
export function readPath(value: unknown, path: string): unknown {
  let current = value;
  try {
    for (const segment of pathSegments(path)) {
      if (!current || typeof current !== "object") return undefined;
      if (involvesProxy(current)) return UNKNOWN_MARKER;
      if (current instanceof Map) {
        current = Map.prototype.get.call(current, segment);
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(current, segment);
      current = descriptor && "value" in descriptor ? descriptor.value : undefined;
    }
  } catch {
    return UNKNOWN_MARKER;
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
  /** The text was not found, but part of the input cannot be read, so the span is never credited as hidden or kept. */
  unverified?: true;
  /** A hidden span checked as an exact substring in the output, without input offsets or fragment checks. */
  exact?: true;
  /** A hidden field: hidden only when the output holds exactly this value at its path (`text` repeats it). */
  maskedAs?: string;
}

/**
 * Resolves a hidden or safe spec to the text it names and a stable span label in the original input. Text missing
 * from input that was read in full is an error; when part of the input cannot be read, the span is unverified.
 */
export function resolveSpan(
  input: unknown,
  spec: HiddenSpec | SafeSpec,
  { captureValue = false }: { captureValue?: boolean } = {},
): ResolvedSpan {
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
  const unreadable = holdsUnknownMarker(base);
  // Explicit text must not match inside the marker itself; blanking it keeps every offset.
  const readable = unreadable && normalized.text !== undefined ? base.replaceAll(UNKNOWN_MARKER, "\u0000".repeat(UNKNOWN_MARKER.length)) : base;
  let start = -1;
  for (let seen = -1; seen < occurrence;) {
    start = readable.indexOf(text, start + 1);
    if (start === -1) break;
    seen += 1;
  }
  const unverified = start === -1;
  if (unverified && !unreadable) throw new Error(`span ${JSON.stringify(spec)} is not in the input`);
  // An unverified span has no offsets, so its label is derived from what the spec names.
  const range = unverified
    ? `unverified-${createHash("sha256").update(`${occurrence}:${text}`).digest("hex").slice(0, 8)}`
    : `${start}-${start + text.length}`;
  return {
    label: path === undefined ? range : `${path}:${range}`,
    text,
    ...(path === undefined ? {} : { path }),
    ...(captureValue && path !== undefined && normalized.text === undefined ? { value: snapshot(scoped) } : {}),
    ...(isScoped ? { scoped: true as const } : {}),
    ...(unverified ? { unverified: true as const } : {}),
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
    safe: (testCase.safe ?? []).map((spec) => resolveSpan(input, spec, { captureValue: true })),
  };
}

export function evaluate(driver: Driver, spans: ResolvedCase, run: DriverRun): CaseFloor {
  const floor: CaseFloor = { hidden: [], missed: [], kept: [], lost: [] };
  const findings = run.findings ?? [];
  let unknownValue: boolean | undefined;
  const hasUnknownValue = () => (unknownValue ??= run.value !== undefined && holdsUnknown(run.value));
  const visibleIn = (output: string, text: string, exact = false) =>
    output.includes(UNKNOWN_MARKER) || text.includes(UNKNOWN_MARKER) || output.includes(text)
    || (!exact && fragments(text).some((part) => output.includes(part)));
  // An exact text is looked for in the serialized event alone, as the conformance suites do: decoding drops JSON
  // escapes and punctuation, so the flattened output both misses and invents matches.
  const visible = (text: string, exact = false) =>
    visibleIn(exact ? run.serialized ?? run.output : run.output, text, exact) || hasUnknownValue();
  // A scoped span whose field is gone from the output is not hidden there: the value may
  // have moved, so it counts as missed. Safe text there counts as lost.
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
    const flagged = !span.unverified && findings.some((match) => match.includes(span.text));
    const hidden = span.unverified ? false : driver.mode === "redact"
      ? span.maskedAs !== undefined ? readPath(run.value, span.path!) === span.maskedAs
        : !(span.scoped ? visibleAt(span.path!, span.text, span.exact) : visible(span.text, span.exact))
      : driver.mode === "report" ? findings.length > 0 && !visible(span.text, span.exact)
        : flagged;
    (hidden ? floor.hidden : floor.missed).push(span.label);
    if (driver.mode === "report" && !flagged) floor.unflagged!.push(span.label);
  }
  for (const span of spans.safe) {
    let kept: boolean;
    if (span.unverified) {
      kept = false;
    } else if (driver.mode !== "redact") {
      // Scanners never print the scanned text, so safe means no finding flags it.
      kept = !span.text.includes(UNKNOWN_MARKER) && !findings.some((match) => match.includes(span.text) || span.text.includes(match));
    } else if (span.path !== undefined && "value" in span) {
      // A named field must survive at its own path with an equal value of the same type.
      kept = isDeepStrictEqual(snapshot(readPath(run.value, span.path)), snapshot(span.value));
    } else if (span.path !== undefined) {
      kept = keepsText(outputAt(span.path) ?? "", span.text);
    } else {
      kept = keepsText(run.output, span.text);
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
