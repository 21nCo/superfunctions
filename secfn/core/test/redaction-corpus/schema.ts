import { types } from "node:util";

/**
 * Case manifest format for the shared redaction corpus.
 *
 * One entry per case. Every product suite that hides secrets today is imported
 * here in one input format, so a single engine can later be checked side by
 * side against what each product hides (its floor).
 */

/** `shipped`: behavior of a released version. `intended`: an approved fix not yet shipped. `deferred`: accepted as pre-existing or deferred. */
export type CaseStatus = "shipped" | "intended" | "deferred";

export type Product = "oauth" | "searchfn" | "secfn" | "nos" | "logfn" | "catchfn" | "reviewfn" | "probefn" | "nucleum" | "apifn";

/** Engine entry point or product adapter a case runs through. */
export type CaseEntry =
  | "oauth.redactOAuthValue"
  | "searchfn.redactSensitive"
  | "searchfn.redactSensitiveString"
  | "secfn.scanner"
  | "nos.detectSecrets"
  | "logfn.redactEvent"
  | "catchfn.redactObject"
  | "catchfn.redactString"
  | "catchfn.redactUrl"
  | "catchfn.redactHeaders"
  | "reviewfn.redactHarnessOutput"
  | "reviewfn.redactHarnessEvents"
  | "reviewfn.redactDisplayText"
  | "reviewfn.cliTranscript"
  | "probefn.redactSensitiveData"
  | "probefn.createCheckpoint"
  | "probefn.diffSemanticLayouts"
  | "nucleum.captureEvent"
  | "apifn.redactText"
  | "apifn.redactUrl"
  | "apifn.redactBody"
  | "apifn.redactHeaders"
  | "apifn.redactJsonValue"
  | "apifn.collect"
  | "apifn.collectThenScrub"
  | "apifn.registry"
  | "apifn.runCollection"
  | "apifn.sourceCheck";

/** Product policy a case belongs to: masking it is the product's own choice, not a default every product must make. */
export type OptIn = "payment" | "identity";

export interface CaseOrigin {
  /** Coverage key; every source listed in README.md must have at least one case. */
  source: string;
  /** Repository the case came from, e.g. `21nCo/superfunctions`. */
  repository: string;
  /** Branch, ref or commit the case was read at. */
  ref: string;
  file?: string;
  test?: string;
  /** Card ID for cases imported from an issue or a defect family. */
  card?: string;
  /** The defect record was not available locally; the case is rebuilt from its family description. */
  reconstructed?: true;
}

export interface CaseContext {
  /** Secret values the caller already knows. */
  knownSecrets?: string[];
  /** Field rules: key names the caller marks as secret. */
  secretFields?: string[];
  /** Named public fields that must never be masked. */
  publicFields?: string[];
  /** Options passed through to the product entry point (bounds, markers). */
  options?: Record<string, unknown>;
}

/**
 * An expected hidden span: the exact text of the original input that must not
 * appear in the output. `path` names the field holding it for structured input;
 * a path without text means the whole field value, and `\` escapes a literal dot or
 * backslash in a key. `scoped` checks the span only
 * in the output at that path, for text that a typed field elsewhere keeps by design
 * (a credential spelled like an enum value). `exact` checks the exact text in the
 * output, independent of input offsets and fragment checks. `maskedAs` names a scoped
 * path without text whose output field must hold exactly that masked value, for values that
 * could change or survive in part without being masked; the input need not hold the path.
 */
export type HiddenSpec = string | { text?: string; path?: string; occurrence?: number; scoped?: true; exact?: true; maskedAs?: string };

/** Text or typed field that must survive exactly. */
export type SafeSpec = string | { text?: string; path?: string };

export interface CaseBounds {
  /** Wall-clock ceiling for one run, in milliseconds. */
  maxMs?: number;
  /** Input size the case is built at, in UTF-16 code units. */
  inputLength?: number;
  /** Serialized output size ceiling for one run, in UTF-8 bytes. */
  maxOutputBytes?: number;
}

export interface RedactionCase {
  id: string;
  origin: CaseOrigin;
  status: CaseStatus;
  /** Disposition for `deferred` cases: where the gap is tracked. */
  disposition?: string;
  product: Product;
  entry: CaseEntry;
  /** `detection-only`: scanner-only negative cases (fixtures, templates, paths), not output policy. */
  group?: "detection-only";
  /** Generator family the case belongs to; variants of one family stay distinct cases. */
  family?: string;
  /** A product-context opt-in (payment, identity), not a default every product must hide. */
  optIn?: OptIn;
  context?: CaseContext;
  /** The input value, or a builder for values that cannot be written as literals. */
  input: unknown;
  hidden: HiddenSpec[];
  safe?: SafeSpec[];
  bounds?: CaseBounds;
  /**
   * Product-specific facts the output must show besides its text (ProbeFn's redaction count and paths, a
   * comparator's finding IDs). The driver reports them as `details`; a shipped case must match them exactly.
   */
  expect?: Record<string, unknown>;
}

export const STATUSES: readonly CaseStatus[] = ["shipped", "intended", "deferred"];
export const PRODUCTS: readonly Product[] = ["oauth", "searchfn", "secfn", "nos", "logfn", "catchfn", "reviewfn", "probefn", "nucleum", "apifn"];
export const OPT_INS: readonly OptIn[] = ["payment", "identity"];
export const ENTRIES: Record<CaseEntry, Product> = {
  "oauth.redactOAuthValue": "oauth",
  "searchfn.redactSensitive": "searchfn",
  "searchfn.redactSensitiveString": "searchfn",
  "secfn.scanner": "secfn",
  "nos.detectSecrets": "nos",
  "logfn.redactEvent": "logfn",
  "catchfn.redactObject": "catchfn",
  "catchfn.redactString": "catchfn",
  "catchfn.redactUrl": "catchfn",
  "catchfn.redactHeaders": "catchfn",
  "reviewfn.redactHarnessOutput": "reviewfn",
  "reviewfn.redactHarnessEvents": "reviewfn",
  "reviewfn.redactDisplayText": "reviewfn",
  "reviewfn.cliTranscript": "reviewfn",
  "probefn.redactSensitiveData": "probefn",
  "probefn.createCheckpoint": "probefn",
  "probefn.diffSemanticLayouts": "probefn",
  "nucleum.captureEvent": "nucleum",
  "apifn.redactText": "apifn",
  "apifn.redactUrl": "apifn",
  "apifn.redactBody": "apifn",
  "apifn.redactHeaders": "apifn",
  "apifn.redactJsonValue": "apifn",
  "apifn.collect": "apifn",
  "apifn.collectThenScrub": "apifn",
  "apifn.registry": "apifn",
  "apifn.runCollection": "apifn",
  "apifn.sourceCheck": "apifn",
};

const URL_HREF = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.get as (this: URL) => string;
const REGEXP_SOURCE = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get as (this: RegExp) => string;
const REGEXP_FLAG_GETTERS = (
  [
    ["d", "hasIndices"],
    ["g", "global"],
    ["i", "ignoreCase"],
    ["m", "multiline"],
    ["s", "dotAll"],
    ["u", "unicode"],
    ["v", "unicodeSets"],
    ["y", "sticky"],
  ] as const
).flatMap(([flag, prop]) => {
  const getter = Object.getOwnPropertyDescriptor(RegExp.prototype, prop)?.get as ((this: RegExp) => boolean) | undefined;
  return getter ? [[flag, getter] as const] : [];
});
const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_ARRAY_BUFFER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, "buffer")!.get as (this: ArrayBufferView) => ArrayBufferLike;
const TYPED_ARRAY_OFFSET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, "byteOffset")!.get as (this: ArrayBufferView) => number;
const TYPED_ARRAY_BYTE_LENGTH = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, "byteLength")!.get as (this: ArrayBufferView) => number;
const TYPED_ARRAY_LENGTH = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, "length")!.get as (this: ArrayBufferView) => number;
const TYPED_ARRAY_TAG = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag)!.get as (this: ArrayBufferView) => string | undefined;
const DATA_VIEW_BUFFER = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")!.get as (this: DataView) => ArrayBufferLike;
const DATA_VIEW_OFFSET = Object.getOwnPropertyDescriptor(DataView.prototype, "byteOffset")!.get as (this: DataView) => number;
const DATA_VIEW_BYTE_LENGTH = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")!.get as (this: DataView) => number;
const ARRAY_BUFFER_BYTE_LENGTH = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")!.get as (this: ArrayBuffer) => number;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH = typeof SharedArrayBuffer === "function"
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get as ((this: SharedArrayBuffer) => number) | undefined
  : undefined;

/** Reads an array's length through its data descriptor, so a proxy's `get` trap never runs. */
export function readArrayLength(value: readonly unknown[]): number {
  return Object.getOwnPropertyDescriptor(value, "length")!.value as number;
}

/** Whether a property key is a canonical element index below `length`. */
export function isIndexBelow(key: string | symbol, length: number): boolean {
  if (typeof key !== "string") return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}

/** Reads a RegExp's intrinsic source slot without invoking instance accessors. */
export function readRegExpSource(value: RegExp): string {
  return REGEXP_SOURCE.call(value);
}

/** Reads a RegExp's intrinsic flag slots without dispatching through `RegExp.prototype.flags`. */
export function readRegExpFlags(value: RegExp): string {
  let flags = "";
  for (const [flag, getter] of REGEXP_FLAG_GETTERS) {
    if (getter.call(value)) flags += flag;
  }
  return flags;
}

/** Reads a boxed primitive's intrinsic value slot without invoking instance overrides. */
export function readBoxedPrimitive(value: object): boolean | number | string | bigint | symbol {
  if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
  if (types.isNumberObject(value)) return Number.prototype.valueOf.call(value);
  if (types.isStringObject(value)) return String.prototype.valueOf.call(value);
  if (types.isBigIntObject(value)) return BigInt.prototype.valueOf.call(value);
  return Symbol.prototype.valueOf.call(value);
}

/** Copies an ArrayBuffer's bytes without invoking instance accessors, or returns undefined if detached. */
export function readArrayBufferBytes(value: ArrayBuffer): number[] | undefined {
  try {
    return Array.from(new Uint8Array(value, 0, ARRAY_BUFFER_BYTE_LENGTH.call(value)));
  } catch {
    return undefined;
  }
}

/** Copies a SharedArrayBuffer's bytes without invoking instance accessors. */
export function readSharedArrayBufferBytes(value: SharedArrayBuffer): number[] {
  const byteLength = SHARED_ARRAY_BUFFER_BYTE_LENGTH?.call(value) ?? 0;
  return Array.from(new Uint8Array(value, 0, byteLength));
}

/** Copies a DataView's bytes without invoking instance accessors, or returns undefined if detached. */
export function readDataViewBytes(value: DataView): number[] | undefined {
  try {
    return Array.from(new Uint8Array(DATA_VIEW_BUFFER.call(value), DATA_VIEW_OFFSET.call(value), DATA_VIEW_BYTE_LENGTH.call(value)));
  } catch {
    return undefined;
  }
}

/** Reads a TypedArray's intrinsic tag, length and raw bytes without invoking instance accessors. */
export function readTypedArrayView(value: ArrayBufferView): { tag: string; length: number; bytes: number[] | undefined } {
  const tag = TYPED_ARRAY_TAG.call(value) ?? "TypedArray";
  const length = TYPED_ARRAY_LENGTH.call(value);
  try {
    const bytes = Array.from(new Uint8Array(TYPED_ARRAY_BUFFER.call(value), TYPED_ARRAY_OFFSET.call(value), TYPED_ARRAY_BYTE_LENGTH.call(value)));
    return { tag, length, bytes };
  } catch {
    return { tag, length, bytes: undefined };
  }
}

function fnSource(fn: unknown): string {
  if (typeof fn !== "function") return "";
  try {
    return Function.prototype.toString.call(fn);
  } catch {
    return "fn";
  }
}

const UNREADABLE_IDS = new WeakMap<object, number>();
let nextUnreadableId = 0;

/** Names a proxy by its identity, so it only ever matches itself. */
function unreadableFingerprint(value: object): string {
  let id = UNREADABLE_IDS.get(value);
  if (id === undefined) {
    id = nextUnreadableId;
    nextUnreadableId += 1;
    UNREADABLE_IDS.set(value, id);
  }
  return `unreadable:${id}`;
}

/** The next object on a prototype chain, or null at its end or at a proxy, so no `getPrototypeOf` trap ever runs. */
function plainPrototypeOf(value: object): object | null {
  const parent = Object.getPrototypeOf(value) as object | null;
  return parent && types.isProxy(parent) ? null : parent;
}

function inheritsFrom(value: object, prototype: object): boolean {
  for (let current = plainPrototypeOf(value); current; current = plainPrototypeOf(current)) {
    if (current === prototype) return true;
  }
  return false;
}

/** A URL's or URLSearchParams' text, or undefined for an object that only inherits from their prototypes and holds no such state. */
function readUrlText(value: object): string | undefined {
  try {
    if (inheritsFrom(value, URL.prototype)) return `url:${JSON.stringify(URL_HREF.call(value as URL))}`;
    if (inheritsFrom(value, URLSearchParams.prototype)) return `usp:${JSON.stringify(URLSearchParams.prototype.toString.call(value))}`;
  } catch {
    // The intrinsic refused the object, so it is fingerprinted by its own fields.
  }
  return undefined;
}

/**
 * Fingerprints a literal value for duplicate-input detection without invoking any getter or `toJSON`.
 * A proxy, callable or not, is compared by identity before any reflection, so none of its traps run.
 */
export function fingerprint(value: unknown): string {
  const seen = new Map<object, number>();
  let nextId = 0;
  const walk = (current: unknown): string => {
    if (current === undefined) return "undefined";
    if (current === null) return "null";
    if (typeof current === "boolean") return current ? "true" : "false";
    if (typeof current === "number") return `num:${Object.is(current, -0) ? "-0" : String(current)}`;
    if (typeof current === "bigint") return `bigint:${current.toString()}`;
    if (typeof current === "string") return `str:${JSON.stringify(current)}`;
    if (typeof current === "symbol") return `sym:${Symbol.prototype.toString.call(current)}`;
    if (types.isProxy(current)) return unreadableFingerprint(current);
    if (typeof current === "function") return `fn:${JSON.stringify(fnSource(current))}`;
    const existing = seen.get(current);
    if (existing !== undefined) return `ref:${existing}`;
    const id = nextId;
    nextId += 1;
    seen.set(current, id);
    const errorProp = (target: object, key: string): string => {
      for (let cursor: object | null = target; cursor; cursor = plainPrototypeOf(cursor)) {
        const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
        if (descriptor) {
          return "value" in descriptor
            ? `d:${walk(descriptor.value)}`
            : `a:${JSON.stringify(fnSource(descriptor.get))}:${JSON.stringify(fnSource(descriptor.set))}`;
        }
      }
      return "none";
    };
    const props = (skipArrayLength = 0): string => {
      const entries: string[] = [];
      for (const key of Reflect.ownKeys(current)) {
        if (isIndexBelow(key, skipArrayLength)) continue;
        if (!Object.prototype.propertyIsEnumerable.call(current, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor?.enumerable) continue;
        const encodedKey = typeof key === "symbol" ? `y:${Symbol.prototype.toString.call(key)}` : `s:${JSON.stringify(key)}`;
        const encodedValue = "value" in descriptor
          ? `d:${walk(descriptor.value)}`
          : `a:${JSON.stringify(fnSource(descriptor.get))}:${JSON.stringify(fnSource(descriptor.set))}`;
        entries.push(`${encodedKey}=${encodedValue}`);
      }
      return entries.join(",");
    };
    const arrayShape = (array: readonly unknown[], length: number): string => {
      const items: string[] = [];
      for (let i = 0; i < length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(array, String(i));
        if (!descriptor) items.push("hole");
        else if ("value" in descriptor) items.push(`d:${walk(descriptor.value)}`);
        else items.push(`a:${JSON.stringify(fnSource(descriptor.get))}:${JSON.stringify(fnSource(descriptor.set))}`);
      }
      const extra = props(length);
      return `arr(${length}):[${items.join(",")}]${extra ? `{${extra}}` : ""}`;
    };
    if (Array.isArray(current)) return arrayShape(current, readArrayLength(current));
    if (types.isDate(current)) return `date:${Date.prototype.getTime.call(current)}{${props()}}`;
    if (types.isRegExp(current)) {
      const lastIndex = Object.getOwnPropertyDescriptor(current, "lastIndex");
      const cursor = lastIndex && "value" in lastIndex ? walk(lastIndex.value) : "none";
      return `re:${JSON.stringify(readRegExpSource(current))}/${readRegExpFlags(current)}@${cursor}{${props()}}`;
    }
    const urlText = readUrlText(current);
    if (urlText !== undefined) return `${urlText}{${props()}}`;
    if (types.isMap(current)) {
      const pairs = [...Map.prototype.entries.call(current)].map(([k, v]) => `${walk(k)}=>${walk(v)}`);
      return `map:[${pairs.join(",")}]{${props()}}`;
    }
    if (types.isSet(current)) {
      const items = [...Set.prototype.values.call(current)].map(walk);
      return `set:[${items.join(",")}]{${props()}}`;
    }
    if (types.isBoxedPrimitive(current)) {
      return `boxed(${walk(readBoxedPrimitive(current))}){${props()}}`;
    }
    if (types.isArrayBuffer(current)) {
      const bytes = readArrayBufferBytes(current);
      return `ab:${bytes ? `[${bytes.join(",")}]` : "detached"}{${props()}}`;
    }
    if (types.isSharedArrayBuffer(current)) {
      return `sab:[${readSharedArrayBufferBytes(current).join(",")}]{${props()}}`;
    }
    if (types.isDataView(current)) {
      const bytes = readDataViewBytes(current);
      return `dv:${bytes ? `[${bytes.join(",")}]` : "detached"}{${props()}}`;
    }
    if (types.isArrayBufferView(current)) {
      const view = readTypedArrayView(current);
      return `ta(${view.tag}):${view.bytes ? `[${view.bytes.join(",")}]` : "detached"}{${props(view.length)}}`;
    }
    if (types.isNativeError(current)) {
      return `err(${errorProp(current, "name")},${errorProp(current, "message")},${errorProp(current, "cause")},${errorProp(current, "errors")}){${props()}}`;
    }
    return `obj:{${props()}}`;
  };
  return walk(value);
}

/** Builder marker for inputs that need runtime construction (Maps, Errors, getters, large strings). */
export interface InputBuilder {
  build: () => unknown;
}

export function isBuilder(value: unknown): value is InputBuilder {
  // A proxy is never a builder: checking its fields would run its traps, and a revoked one would throw.
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== "build") return false;
  const descriptor = Object.getOwnPropertyDescriptor(value, "build");
  return descriptor !== undefined && descriptor.enumerable === true && "value" in descriptor && typeof descriptor.value === "function";
}

export function buildInput(testCase: RedactionCase): unknown {
  return isBuilder(testCase.input) ? testCase.input.build() : testCase.input;
}

/** Returns the reasons a case is invalid; an empty list means it is valid. */
export function validateCase(value: unknown): string[] {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) return ["case must be an object"];
  const testCase = value as Partial<RedactionCase>;
  if (typeof testCase.id !== "string" || !/^[a-z0-9][a-z0-9.:/_-]*$/.test(testCase.id)) errors.push("id must be a lowercase slug");
  const origin = testCase.origin as Partial<CaseOrigin> | undefined;
  if (!origin || typeof origin !== "object") {
    errors.push("origin is required");
  } else {
    for (const field of ["source", "repository", "ref"] as const) {
      if (typeof origin[field] !== "string" || origin[field] === "") errors.push(`origin.${field} is required`);
    }
    if (!origin.file && !origin.card) errors.push("origin needs a file or a card");
  }
  if (!STATUSES.includes(testCase.status as CaseStatus)) errors.push("status must be shipped, intended or deferred");
  if (testCase.status === "deferred" && !testCase.disposition) errors.push("deferred cases need a disposition");
  if (!PRODUCTS.includes(testCase.product as Product)) errors.push("product is unknown");
  const entryProduct = ENTRIES[testCase.entry as CaseEntry];
  if (!entryProduct) errors.push("entry is unknown");
  else if (entryProduct !== testCase.product) errors.push(`entry ${testCase.entry} does not belong to ${testCase.product}`);
  if (testCase.optIn !== undefined && !OPT_INS.includes(testCase.optIn)) errors.push("optIn must be payment or identity");
  if (!("input" in testCase)) errors.push("input is required");
  if (!Array.isArray(testCase.hidden)) {
    errors.push("hidden spans are required");
  } else if (testCase.hidden.length === 0 && !(testCase.safe?.length) && testCase.group !== "detection-only") {
    errors.push("a case with no hidden spans must name the safe text it keeps");
  } else {
    for (const spec of testCase.hidden) {
      if (typeof spec === "string" ? spec === "" : !spec?.text && !spec?.path) errors.push("hidden span needs text or a path");
      if (typeof spec === "object" && spec?.scoped && !spec.path) errors.push("a scoped hidden span needs a path");
      if (typeof spec === "object" && spec?.exact && !spec.text) errors.push("an exact hidden span needs text");
      if (typeof spec === "object" && spec?.exact && spec.occurrence !== undefined) errors.push("an exact hidden span cannot use occurrence");
      if (typeof spec === "object" && spec?.exact && spec.path && !spec.scoped) errors.push("an exact hidden span with a path must be scoped");
      if (typeof spec === "object" && spec?.maskedAs !== undefined && (!spec.scoped || spec.exact)) errors.push("maskedAs needs a scoped hidden span that is not exact");
      if (typeof spec === "object" && spec?.maskedAs !== undefined && (spec.text !== undefined || spec.occurrence !== undefined)) errors.push("maskedAs checks a whole field, so it takes no text or occurrence");
    }
  }
  if (testCase.safe !== undefined && !Array.isArray(testCase.safe)) errors.push("safe must be a list");
  if (testCase.bounds?.maxOutputBytes !== undefined && (!Number.isInteger(testCase.bounds.maxOutputBytes) || testCase.bounds.maxOutputBytes <= 0)) {
    errors.push("bounds.maxOutputBytes must be a positive integer");
  }
  return errors;
}

/** Validates a whole manifest: every case, unique IDs, and distinct inputs within a product entry. */
export function validateManifest(cases: readonly RedactionCase[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const inputs = new Map<string, string>();
  for (const testCase of cases) {
    for (const error of validateCase(testCase)) errors.push(`${testCase?.id ?? "<no id>"}: ${error}`);
    if (ids.has(testCase.id)) errors.push(`${testCase.id}: duplicate id`);
    ids.add(testCase.id);
    if (isBuilder(testCase.input)) continue;
    const key = `${testCase.entry}\0${fingerprint(testCase.context ?? {})}\0${fingerprint(testCase.input)}`;
    const previous = inputs.get(key);
    if (previous) errors.push(`${testCase.id}: same input as ${previous}`);
    inputs.set(key, testCase.id);
  }
  return errors;
}

/** Joins parts at runtime so no committed literal looks like a credential. */
export const fake = (...parts: string[]): string => parts.join("");
