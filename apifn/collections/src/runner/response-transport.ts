import { KeyObject } from "node:crypto";
import { PerformanceEntry } from "node:perf_hooks";
import { CompressionStream, DecompressionStream, TextDecoderStream, TextEncoderStream } from "node:stream/web";
import { URL, URLSearchParams } from "node:url";
import { MIMEParams, MIMEType, types } from "node:util";
import { serialize, Serializer } from "node:v8";
import { BroadcastChannel, MessageChannel, MessagePort } from "node:worker_threads";

/** Most bytes one kind of script traffic may carry in total. */
export const MAX_TRANSPORT_BYTES = 10 * 1024 * 1024;
/** Most bytes one message between the runner and a script worker may carry. */
export const TRANSPORT_CHUNK_BYTES = 256 * 1024;
/**
 * Most Set and Map entries one script transport frame may hold across all its Sets and Maps together.
 * The expected and the actual value of an assertion result are each written and read on their own, so
 * each has this limit to itself. One above it arrives as a text that names the limit.
 * Known limit for plain objects: a single object with very many keys is listed once before it is
 * refused, because JavaScript cannot stop listing an object's own keys early.
 */
export const MAX_FRAME_ENTRIES = 4_096;

export interface Meter {
  readonly used: number;
  spend(bytes: number): void;
  /** Refuses up front when `bytes` more could not fit, without charging them. */
  reserve(bytes: number): void;
}

export function createMeter(what: string, limit = MAX_TRANSPORT_BYTES): Meter {
  let used = 0;
  const refuse = () => {
    throw new RangeError(`${what} exceeds the ${limit / 1024 / 1024} MiB script transport limit`);
  };
  return {
    get used() {
      return used;
    },
    spend(bytes) {
      used += bytes;
      if (used > limit) refuse();
    },
    reserve(bytes) {
      if (used + bytes > limit) refuse();
    },
  };
}

/** Room in one message for the envelope around its operations. */
const MESSAGE_OVERHEAD_BYTES = 64;

const createNode = {
  object: (): object => ({}),
  bare: (): object => Object.create(null),
  array: (): object => [],
  map: (): object => new Map(),
  set: (): object => new Set(),
  date: (): object => new Date(Number.NaN),
  url: (): object => new URL("about:blank"),
};
type NodeKind = keyof typeof createNode;
/** A primitive, a reference to the object numbered `r`, or one to the long text numbered `s`. */
export type TransportValue = string | number | boolean | bigint | null | undefined | { r: number } | { s: number };
type PropKey = string | number;
type StagedIndexOp = ["P", number, number, TransportValue] | ["D", number, number];
export type PendingArrayEdits = Map<number, StagedIndexOp[]>;
type ArrayShrinkRevisions = ReadonlyMap<unknown[], symbol>;

// Replaying a shortening can move a concurrent append into the original index range.
const lastArrayShrink = new WeakMap<unknown[], symbol>();

/** One step that builds or changes the object numbered by its second item, or the text for `t`. */
export type TransportOp =
  /** Creates an empty object under a number that is not in use. */
  | ["n", number, NodeKind]
  /** Adds the next piece of a long text, until an operation uses that text. */
  | ["t", number, string]
  /** Sets or deletes a property or array item. */
  | ["p", number, PropKey, TransportValue]
  | ["x", number, PropKey]
  /** Sets an array's length, or only grows it to at least that length. */
  | ["l" | "g", number, number]
  /** Stages indexed changes until the closing index or length operation. */
  | StagedIndexOp
  /** Removes the range [new length, original length) along with its staged index edits. */
  | ["S", number, number, number]
  /** Sets a URL's address or a date's time. */
  | ["u", number, TransportValue]
  | ["d", number, number]
  /** Sets a Map entry in place, or at the end. */
  | ["M" | "J", number, TransportValue, TransportValue]
  /** Replaces an existing Map entry in place, or moves it to the end, unless it is gone. */
  | ["m" | "j", number, TransportValue, TransportValue]
  /** Adds a Set member in place, or at the end. */
  | ["a" | "A", number, TransportValue]
  /** Deletes a Map entry or a Set member. */
  | ["X" | "r", number, TransportValue]
  /** Moves a Map entry or Set member to the end, unless it is gone. */
  | ["K", number, TransportValue];

/**
 * What follows each operation's name: an object or text (i)d, an object's kind (o),
 * (t)ext, a (k)ey, a (l)ength, a (n)umber or a (v)alue.
 */
const OP_PARTS = new Map<unknown, string>(Object.entries({
  n: "io", t: "it", p: "ikv", x: "ik", l: "il", g: "il", P: "iiv", D: "ii", S: "ill", u: "iv", d: "in",
  M: "ivv", J: "ivv", m: "ivv", j: "ivv", a: "iv", A: "iv", X: "iv", r: "iv", K: "iv",
}));

/** Whether a part can number a slot, so that it is an array index and never the name of another property. */
const isId = (part: unknown): part is number => typeof part === "number" && part >>> 0 === part && part < 2 ** 32 - 1;

const isLength = (part: unknown): part is number => typeof part === "number" && part >>> 0 === part;

type UrlPart = "href" | "protocol" | "searchParams";
const urlGetter = (part: UrlPart) => Reflect.getOwnPropertyDescriptor(URL.prototype, part)?.get;
const readTime = Date.prototype.getTime;
/** As they were when this module loaded, so that a later replacement is never run. */
const URL_GETTERS = { href: urlGetter("href"), protocol: urlGetter("protocol"), searchParams: urlGetter("searchParams") };

/** What the engine reads of a URL's search parameters to bring its address up to date. */
const QUERY_READS = ["size", Symbol.toPrimitive, "toString"];

const inheritedQueryRead = (key: PropertyKey) => Reflect.getOwnPropertyDescriptor(URLSearchParams.prototype, key);
/** Those that all search parameters inherit, as they were when this module loaded. The engine has no Symbol.toPrimitive there. */
const LOADED_QUERY_READS = (["size", "toString"] as const).map((key) => [key, inheritedQueryRead(key)] as const);

/**
 * Whether a function is the platform's own member of a class: its source begins as that member does and is part of
 * the source of the class. That of a replacement is not, whatever its own toString says. Runs neither.
 * Known limit: a replacement whose source reads as the platform's cannot be told from it: an exact copy, or any
 * function once a program has replaced Function.prototype.toString. A program that does this before the module loads
 * already controls the process.
 */
function isNativeMember(owner: object, member: unknown, start: string): boolean {
  if (typeof member !== "function") return false;
  const source = Function.prototype.toString.call(member);
  return source.startsWith(start) && Function.prototype.toString.call(owner).includes(source);
}

/** Whether all that reading a URL runs was the platform's own when this module loaded. If not, no URL is read. */
const CAN_READ_URLS = Object.entries(URL_GETTERS).every(([part, getter]) => isNativeMember(URL, getter, `get ${part}(`))
  && LOADED_QUERY_READS.every(([key, loaded]) => key === "size"
    ? isNativeMember(URLSearchParams, loaded?.get, "get size(")
    : isNativeMember(URLSearchParams, loaded?.value, "toString("));

/** Whether the engine keeps a URL's address up to date at every edit, as Node.js does before 20.12, so that reading it runs nothing. */
const IS_ADDRESS_CURRENT = CAN_READ_URLS && !Function.prototype.toString.call(URL_GETTERS.href).includes("SearchParams");

/** Reads a part of a URL natively, whatever properties of its own the URL has. Throws for anything else. */
const readUrl = <Part extends UrlPart>(url: object, part: Part): URL[Part] =>
  Reflect.apply(URL_GETTERS[part] as () => URL[Part], url, []);

function isUrl(value: object): boolean {
  if (!CAN_READ_URLS) return false;
  try {
    // Not the address: reading that can run code of the caller's, see `canReadAddress`.
    readUrl(value, "protocol");
    return true;
  } catch {
    return false;
  }
}

/** Whether an object keeps contents that its own properties do not show, whatever its prototype says. */
const hasHiddenContents = (value: object) =>
  types.isMap(value) || types.isSet(value) || types.isAnyArrayBuffer(value) || types.isArrayBufferView(value)
  || types.isBoxedPrimitive(value) || types.isRegExp(value) || types.isDate(value) || types.isNativeError(value);

/** Reads a primitive, or copies a reference: a plain record with nothing in it but one `r` or `s` number. */
function readValue(value: unknown): TransportValue {
  if (typeof value === "symbol" || typeof value === "function") throw notValid();
  if (typeof value !== "object" || value === null) return value as TransportValue;
  const prototype = Object.getPrototypeOf(value);
  // The prototype of a plain object from any realm has none of its own; that of a Map or a Date does.
  if ((prototype !== null && Object.getPrototypeOf(prototype) !== null) || hasHiddenContents(value)) throw notValid();
  // Asked only of an unusual record, because each "no" costs an exception.
  if (prototype !== Object.prototype && isUrl(value)) throw notValid();
  const [name, ...others] = Object.keys(value);
  const id = others.length === 0 && (name === "r" || name === "s") ? (value as Record<string, unknown>)[name] : undefined;
  if (!isId(id)) throw notValid();
  return name === "r" ? { r: id } : { s: id };
}

function readPart(kind: string, part: unknown): unknown {
  const valid = kind === "i" ? isId(part)
    : kind === "t" ? typeof part === "string"
    : kind === "k" ? typeof part === "string" || typeof part === "number"
    : kind === "o" ? typeof part === "string" && Object.hasOwn(createNode, part)
    : kind === "l" ? isLength(part)
    : kind !== "n" || typeof part === "number";
  if (!valid) throw notValid();
  return kind === "v" ? readValue(part) : part;
}

/**
 * Copies an operation, reading each part once by its index, so that what is checked and measured is what
 * is posted even when the producer uses its array again. Throws unless the operation has exactly the
 * parts its kind takes: one left out would read as undefined, and an extra one would be lost unseen.
 */
function readOp(op: TransportOp): TransportOp {
  // Every part has to be among the enumerable fields that are counted, or an extra field could take its place.
  const holds = (index: number) => Object.prototype.propertyIsEnumerable.call(op, index);
  const name = Array.isArray(op) && holds(0) ? op[0] : undefined;
  const parts = OP_PARTS.get(name);
  if (parts === undefined || op.length !== parts.length + 1 || Object.keys(op).length !== op.length) throw notValid();
  const copy: unknown[] = [name];
  for (let index = 1; index <= parts.length; index++) {
    if (!holds(index)) throw notValid();
    copy.push(readPart(parts[index - 1], op[index]));
  }
  return copy as TransportOp;
}

/**
 * The first BigInts too large for any message, compared against so that a huge one is never converted.
 * Both are kept, because negating one for each operation would copy 256 KiB.
 */
const BIGINT_LIMIT = 1n << BigInt(TRANSPORT_CHUNK_BYTES * 8);
const NEGATIVE_BIGINT_LIMIT = -BIGINT_LIMIT;

function bigintBytes(value: bigint): number {
  if (value >= BIGINT_LIMIT || value <= NEGATIVE_BIGINT_LIMIT) return Infinity;
  return 16 + Math.ceil(value.toString(16).length / 2);
}

const opTooLarge = () => new RangeError("An operation exceeds the script transport chunk limit");

/** The most bytes a checked operation, or a list of values, can take once posted, however the engine stores its parts. */
function partsBytes(parts: readonly TransportValue[]): number {
  let bytes = 16;
  for (const part of parts) {
    if (typeof part === "string") bytes += 8 + part.length * 2;
    else if (typeof part === "bigint") bytes += bigintBytes(part);
    else bytes += part !== null && typeof part === "object" ? 16 : 9;
  }
  return bytes;
}

/**
 * Splits operations, in order, into messages that stay within the chunk limit. Throws on reaching an
 * operation that is malformed or too large by itself, which may be after earlier messages were handed out.
 */
export function* chunkOps(ops: Iterable<TransportOp>): Generator<TransportOp[]> {
  let chunk: TransportOp[] = [];
  let bytes = MESSAGE_OVERHEAD_BYTES;
  for (const given of ops) {
    const op = readOp(given);
    const size = partsBytes(op);
    if (MESSAGE_OVERHEAD_BYTES + size > TRANSPORT_CHUNK_BYTES) {
      throw opTooLarge();
    }
    if (bytes + size > TRANSPORT_CHUNK_BYTES) {
      yield chunk;
      chunk = [];
      bytes = MESSAGE_OVERHEAD_BYTES;
    }
    chunk.push(op);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

/** Whether search parameters still inherit what the engine reads from the platform. Compares, and runs nothing. */
const inheritsPlatformReads = () => Object.getPrototypeOf(URLSearchParams.prototype) === Object.prototype
  && [URLSearchParams.prototype, Object.prototype].every((prototype) => !Object.hasOwn(prototype, Symbol.toPrimitive))
  && LOADED_QUERY_READS.every(([key, loaded]) => {
    const now = inheritedQueryRead(key);
    return now?.get === loaded?.get && now?.value === loaded?.value;
  });

/**
 * Whether reading a URL's address runs no code of the caller's. After an edit of the search parameters the engine
 * brings the address up to date only when it is read, through properties of the parameters that the caller can
 * replace. A URL whose parameters have one of those of their own, or another prototype, is therefore not carried,
 * edited or not, because the engine does not tell whether an edit is waiting. Other properties do not matter.
 * No URL is carried while the host has replaced what all parameters inherit, or at all if it had when this module loaded.
 *
 * Known limit: the engine offers no other way to reach the parameters, and none to learn the length of the query first,
 * so a query not used before is parsed here in one go, before the budget can refuse the address and without a turn for
 * the caller. A query of 12 MB took about 0.2 to 0.6 seconds and 100 to 180 MB of memory.
 */
function canReadAddress(url: object): boolean {
  // There it is the search parameters whose reading runs code of the caller's: a search getter of the URL's own.
  if (IS_ADDRESS_CURRENT) return true;
  const query = readUrl(url, "searchParams");
  return Object.getPrototypeOf(query) === URLSearchParams.prototype && !QUERY_READS.some((key) => Object.hasOwn(query, key))
    && inheritsPlatformReads();
}

/** Longest property name, and longest piece of a text, in one operation. */
const MAX_PIECE_CHARS = 64 * 1024;
const fitsPropertyName = (key: PropKey): boolean => typeof key === "number" || key.length <= MAX_PIECE_CHARS;
/** Longer text is sent ahead in pieces. Two texts of this length, or one and a name, fit one operation. */
const MAX_INLINE_CHARS = 32 * 1024;
/** Most steps that send nothing, such as gaps in an array, before the caller gets a turn. */
const MAX_IDLE_STEPS = 16 * 1024;

/** Global classes that Node.js writes in JavaScript. To the engine their objects look like those of a caller's class. */
const PLATFORM_CLASSES = [
  "AbortController", "AbortSignal", "Blob", "ByteLengthQueuingStrategy", "CloseEvent",
  "CountQueuingStrategy", "Crypto", "CryptoKey", "CustomEvent", "DOMException", "ErrorEvent",
  "Event", "EventSource", "EventTarget", "File", "FormData", "Headers", "MessageEvent", "Navigator", "Performance",
  "PerformanceObserver", "PerformanceObserverEntryList", "QuotaExceededError", "ReadableByteStreamController",
  "ReadableStream", "ReadableStreamBYOBReader", "ReadableStreamBYOBRequest", "ReadableStreamDefaultController",
  "ReadableStreamDefaultReader", "Request", "Response", "SubtleCrypto", "TextDecoder", "TextEncoder",
  "TransformStream", "TransformStreamDefaultController", "URLPattern", "WebSocket", "WritableStream",
  "WritableStreamDefaultController", "WritableStreamDefaultWriter",
];

/**
 * The whole source, but for its spacing, of the getters with which Node.js loads some of those classes on first use.
 * No other getter is run here.
 * Known limit: a replacement whose source reads as the platform's cannot be told from it: an exact copy, or any
 * function once a program has replaced Function.prototype.toString. A program that does this before the module loads
 * already controls the process.
 * Node.js itself looks up URLSearchParams, Event and EventTarget when it loads its fetch classes that way.
 */
const NODE_LAZY_GETTERS = new Set([
  "function get() { mod ??= require(id); if (lazyLoadedValue === undefined) { lazyLoadedValue = mod[key]; set(lazyLoadedValue); } return lazyLoadedValue; }",
  "get() { return lazyUndici()[name]; }",
  "() => { const DOMException = lazyDOMExceptionClass(); exposeInterface(globalThis, 'DOMException', DOMException); return DOMException; }",
]);

/** What the prototype of Navigator has in Node.js 22 and later; Node.js 20 has none. It carries no tag. */
const NAVIGATOR_GETTERS = ["hardwareConcurrency", "language", "languages", "userAgent", "platform"];

/**
 * Whether a prototype found under a global name is marked as the platform marks its own, so that an ordinary class
 * that the host put there is not taken for the platform's. One that copies the mark too stands in for it, and counts.
 */
const isMarkedAs = (name: string, prototype: object) => name === "Navigator"
  ? NAVIGATOR_GETTERS.every((key) => Reflect.getOwnPropertyDescriptor(prototype, key)?.get !== undefined)
  : Reflect.getOwnPropertyDescriptor(prototype, Symbol.toStringTag)?.value === name;

/** The prototype of the platform's global class, or undefined when there is none or the host put something else there. */
function globalPrototype(name: string): unknown {
  const found = Reflect.getOwnPropertyDescriptor(globalThis, name);
  const isLazy = found?.get !== undefined && NODE_LAZY_GETTERS.has(Function.prototype.toString.call(found.get).replace(/\s+/g, " "));
  const value: unknown = isLazy ? found.get!.call(globalThis) : found?.value;
  if (typeof value !== "function" || types.isProxy(value)) return undefined;
  const prototype: unknown = Reflect.getOwnPropertyDescriptor(value, "prototype")?.value;
  if (typeof prototype !== "object" || prototype === null || types.isProxy(prototype)) return undefined;
  return isMarkedAs(name, prototype) ? prototype : undefined;
}

/**
 * The prototypes of those classes, and of a few that a module of Node.js gives without looking up a global, among
 * them the global ones that carry no tag. Read once, so that no global is looked up later.
 */
const PLATFORM_PROTOTYPES = new Set<unknown>([
  ...PLATFORM_CLASSES.map(globalPrototype),
  URL.prototype, URLSearchParams.prototype, KeyObject.prototype, MIMEType.prototype, MIMEParams.prototype,
  BroadcastChannel.prototype, MessageChannel.prototype, MessagePort.prototype, PerformanceEntry.prototype,
  CompressionStream.prototype, DecompressionStream.prototype, TextDecoderStream.prototype, TextEncoderStream.prototype,
]);

const ITERATOR_PROTOTYPE = Object.getPrototypeOf(Object.getPrototypeOf([].values()));
const LIST_ITERATOR_TAGS = new Set<unknown>(["Headers Iterator", "FormData Iterator", "URLSearchParams Iterator"]);

/**
 * Whether a prototype is that of the iterators of Headers, FormData or URLSearchParams. No class leads to it, and
 * making such an iterator would need the first two, which Node.js can run without and a host can replace.
 */
const isListIteratorPrototype = (prototype: object) => Object.getPrototypeOf(prototype) === ITERATOR_PROTOTYPE
  && LIST_ITERATOR_TAGS.has(Reflect.getOwnPropertyDescriptor(prototype, Symbol.toStringTag)?.value);

/** Whether a prototype is or extends one that matches. Stops at a proxy, whose traps must not run. */
function extendsOne(prototype: object | null, matches: (at: object) => boolean): boolean {
  for (let at = prototype; at !== null && !types.isProxy(at); at = Object.getPrototypeOf(at)) {
    if (matches(at)) return true;
  }
  return false;
}

const isPlatformPrototype = (at: object) => PLATFORM_PROTOTYPES.has(at) || isListIteratorPrototype(at);

/** The byte that the engine's serializer starts an ordinary object with. */
const ORDINARY_OBJECT = "o".charCodeAt(0);

/**
 * Whether the engine sees an ordinary object, as those of a caller's class are, and not one of its own kinds, such
 * as an Intl format or an iterator, from any realm. Asked only of an object without enumerable properties, so that
 * there is nothing to read or run.
 */
function isOrdinary(empty: object): boolean {
  const serializer = new Serializer();
  try {
    serializer.writeValue(empty);
  } catch {
    return false;
  }
  return serializer.releaseBuffer()[0] === ORDINARY_OBJECT;
}

/**
 * How to rebuild an object, or undefined when it cannot be carried. Runs no code of the object's own. An object that
 * turned out to have no properties is "empty", so that it is not listed again.
 */
function kindOf(value: object): NodeKind | "empty" | undefined {
  if (types.isProxy(value)) return undefined;
  if (Array.isArray(value)) return "array";
  if (types.isMap(value)) return "map";
  if (types.isSet(value)) return "set";
  if (types.isDate(value)) return "date";
  if (
    hasHiddenContents(value) || types.isPromise(value) || types.isWeakMap(value) || types.isWeakSet(value)
    || types.isGeneratorObject(value) || types.isMapIterator(value) || types.isSetIterator(value)
  ) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null) return "bare";
  if (prototype === Object.prototype) return "object";
  const isPlatform = extendsOne(prototype, isPlatformPrototype);
  // Told by its prototype, because telling a URL for certain takes a getter that may not be the platform's.
  if (isPlatform && !CAN_READ_URLS && extendsOne(prototype, (at) => at === URL.prototype)) return undefined;
  if (isPlatform && isUrl(value)) return canReadAddress(value) ? "url" : undefined;
  // With a property to carry it is kept, accessors too, so that a caller's class loses nothing for what it extends.
  if (Object.keys(value).length > 0) return "object";
  return isPlatform || !isOrdinary(value) ? undefined : "empty";
}

/** How many of an array's listed names are items. The engine lists those first, so a few looks find the end. */
function countItems(names: string[]): number {
  let [low, high] = [0, names.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    const index = Number(names[middle]);
    if (isId(index) && String(index) === names[middle]) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Short texts are copied through this buffer, which is much faster than a new one for each. */
const scratch = Buffer.alloc(64);

/**
 * A text as it is posted, and the bytes it is charged: its UTF-8 size, or what the engine posts if that is
 * more. One character outside Latin-1 makes the engine post two bytes for every character. So does being
 * cut from such a text, however short the cut, which a copy undoes.
 */
function measureText(text: string): [text: string, bytes: number] {
  const bytes = Buffer.byteLength(text);
  if (bytes !== text.length && /[^\x00-\xff]/.test(text)) return [text, Math.max(bytes, text.length * 2)];
  if (text.length > scratch.length) return [Buffer.from(text, "latin1").toString("latin1"), bytes];
  return [scratch.toString("latin1", 0, scratch.write(text, "latin1")), bytes];
}

/** Bytes the engine posts for a number that it does not keep as a small integer. */
const DOUBLE_BYTES = 9;

/** Stands for the number of an object that cannot be carried. */
const NOT_CARRIED = -1;

/** Whether a value could not be carried, told from its encoding so that no object is looked through again. */
const isLost = (value: unknown, encoded: TransportValue) => encoded === undefined && value !== undefined;

const readOwn = (node: object, key: PropKey) => Reflect.getOwnPropertyDescriptor(node, key);

// Keep traversal lazy so each entry is charged before visiting the next one.
const readMapEntries = Map.prototype.entries;
const readSetValues = Set.prototype.values;
const nextMapEntry = readMapEntries.call(new Map()).next;
const nextSetValue = readSetValues.call(new Set()).next;

/** Encodes graph values and their new nodes, keeping the numbers already assigned to live objects. */
function createGraphEncoder(live: object[], meter: Meter, collectingEdits = false) {
  /** The number of every object looked at so far, so that none is looked through again. */
  const ids = new Map<object, number>();
  const firstNew = live.length;
  for (let id = 0; id < firstNew; id++) ids.set(live[id], id);
  const kinds: (NodeKind | "empty")[] = [];
  /** What has to arrive before the next operation: the objects and texts that it refers to. */
  const pending: TransportOp[] = [];
  let texts = 0;

  const encodeText = (text: string, maxInline = MAX_INLINE_CHARS): TransportValue => {
    // The length comes first, so that only a text within the budget is read.
    meter.reserve(text.length);
    const [posted, bytes] = measureText(text);
    meter.spend(bytes + 3);
    if (text.length <= maxInline) return posted;
    for (let at = 0; at < text.length; at += MAX_PIECE_CHARS) pending.push(["t", texts, posted.slice(at, at + MAX_PIECE_CHARS)]);
    return { s: texts++ };
  };

  const register = (object: object): number => {
    const kind = kindOf(object);
    const id = kind ? live.push(object) - 1 : NOT_CARRIED;
    ids.set(object, id);
    if (!kind) return id;
    kinds.push(kind);
    pending.push(["n", id, kind === "empty" ? "object" : kind]);
    // Read at once: after a turn the caller may have replaced what reading the address would run.
    if (kind === "url" && !collectingEdits) pending.push(["u", id, encodeText(readUrl(object, "href"))]);
    return id;
  };

  /**
   * Charges the size of the value in compact JSON, or what the engine posts for the text or number if that is
   * more, so that a response above the budget is refused early. What frames it is charged with each message.
   */
  const encode = (value: unknown): TransportValue => {
    if (typeof value === "string") return encodeText(value);
    if (typeof value === "bigint") {
      const bytes = bigintBytes(value);
      if (bytes > TRANSPORT_CHUNK_BYTES) {
        if (collectingEdits) return undefined;
        throw opTooLarge();
      }
      meter.spend(bytes);
      return value;
    }
    if (typeof value === "object" && value !== null) {
      const id = ids.get(value) ?? register(value);
      if (id !== NOT_CARRIED) {
        meter.spend(2);
        return { r: id };
      }
    } else if (typeof value === "number") {
      // The engine may keep a whole number as a double, for example beside fractions. This makes it small.
      const small = value | 0;
      const isSmall = Object.is(small, value);
      meter.spend(Math.max(String(value).length + 1, isSmall ? 0 : DOUBLE_BYTES));
      return isSmall ? small : value;
    } else if (typeof value !== "function" && typeof value !== "symbol") {
      meter.spend(value === undefined ? 1 : String(value).length + 1);
      return value as TransportValue;
    }
    meter.spend(1);
    return undefined;
  };

  function* describe(id: number, onLost?: () => void): Generator<TransportOp | undefined, void> {
    const node = live[id];
    const kind = kinds[id - firstNew];
    const encodeMember = onLost ? (value: unknown) => {
      const encoded = encode(value);
      if (isLost(value, encoded)) onLost();
      return encoded;
    } : encode;
    if (kind === "date") {
      meter.spend(DOUBLE_BYTES);
      return yield ["d", id, readTime.call(node)];
    }
    if (kind === "url") {
      // In the input stream the address already went with the declaration.
      if (collectingEdits) yield ["u", id, encodeText(readUrl(node, "href"))];
      return;
    }
    if (kind === "empty") return;
    // A key or member that cannot be carried is left out: as undefined it could replace a real one.
    if (kind === "map") {
      const entries = readMapEntries.call(node);
      for (let entry = nextMapEntry.call(entries); !entry.done; entry = nextMapEntry.call(entries)) {
        const key = entry.value[0];
        const value = entry.value[1];
        const encoded = encodeMember(key);
        yield isLost(key, encoded) ? undefined : ["M", id, encoded, encodeMember(value)];
      }
      return;
    }
    if (kind === "set") {
      const values = readSetValues.call(node);
      for (let member = nextSetValue.call(values); !member.done; member = nextSetValue.call(values)) {
        const encoded = encodeMember(member.value);
        yield isLost(member.value, encoded) ? undefined : ["a", id, encoded];
      }
      return;
    }
    if (Array.isArray(node)) {
      const { length } = node;
      // Every item and gap is charged before any is looked at, which refuses a very sparse array at once.
      meter.spend(length);
      yield ["l", id, length];
      for (let index = 0; index < length; index++) {
        const item = readOwn(node, index);
        // A newly assigned array carries every own index value, including hidden ones.
        if (item && onLost && !("value" in item)) onLost();
        yield item && (onLost || item.enumerable) ? ["p", id, index, encodeMember(item.value)] : undefined;
      }
    }
    const names = Object.keys(node);
    const first = Array.isArray(node) ? countItems(names) : 0;
    // The shortest property takes four bytes: its name with quotes and a colon, and a value.
    meter.reserve((names.length - first) * 4);
    for (let at = first; at < names.length; at++) {
      const property = readOwn(node, names[at]);
      if (!property) {
        yield undefined;
        continue;
      }
      if (!fitsPropertyName(names[at])) {
        if (!onLost) throw new RangeError(`A property name exceeds ${MAX_PIECE_CHARS} characters`);
        onLost();
        return;
      }
      if (onLost && !("value" in property)) onLost();
      const [name, bytes] = measureText(names[at]);
      meter.spend(bytes + 3);
      yield ["p", id, name, encodeMember(property.value)];
    }
  }

  return { encode, encodeText, describe, pending };
}

/**
 * The operations that rebuild everything under `roots`, and undefined for a step that sends nothing.
 * Collects the live objects by number in `live`, and returns the encoded roots.
 */
function* describeGraph(
  roots: unknown[], live: object[], meter: Meter, arrayShrinkRevisions: Map<unknown[], symbol>,
): Generator<TransportOp | undefined, TransportValue[]> {
  const { encode, encodeText, describe, pending } = createGraphEncoder(live, meter);
  // The roots travel together in one message of the caller's, so their texts are always sent ahead.
  const encoded = Array.from({ length: roots.length }, (_, index) => {
    const root = readOwn(roots, index)?.value;
    return typeof root === "string" ? encodeText(root, 0) : encode(root);
  });
  if (MESSAGE_OVERHEAD_BYTES + partsBytes(encoded) > TRANSPORT_CHUNK_BYTES) throw opTooLarge();
  yield* pending.splice(0);
  for (let id = 0; id < live.length; id++) {
    const node = live[id];
    if (Array.isArray(node)) {
      const revision = lastArrayShrink.get(node);
      if (revision !== undefined) arrayShrinkRevisions.set(node, revision);
    }
    for (const op of describe(id)) {
      if (pending.length) yield* pending.splice(0);
      yield op;
    }
  }
  return encoded;
}

/**
 * Sends the live values in `roots` and everything they hold as messages for `applyTransportOps`, without
 * copying them first. Returns the roots for `resolveTransportValue`, which fit one message, and the live
 * objects by number and their array shortening revisions for replay. An object that is reached more than once arrives once.
 *
 * Waits for `turn` after every message, and after much work with nothing to send, so that the caller can
 * stop at a deadline by throwing there. Rejects with a RangeError once the values, or the messages as they are
 * posted, the one for the roots included, exceed the budget, which may be after earlier messages were sent.
 *
 * Carried are primitives, arrays, Maps, Sets, dates, URLs, and the enumerable properties of other objects,
 * whose class is lost. Anything else arrives as undefined: functions, symbols, accessors, proxies, binary data,
 * regular expressions, errors, promises, URLs whose search parameters were given another prototype or, from
 * Node.js 20.12, a size or text conversion of their own, and objects without properties of the engine's own kinds,
 * such as Intl formats, or of the platform classes listed above, such as Headers. The few other classes that
 * Node.js writes in JavaScript, such as net.BlockList, cannot be told from a caller's class and arrive as an object
 * with the properties they show. An object is listed in one go, because the engine cannot list only some of its
 * properties, and at most twice.
 */
export async function encodeGraph(
  roots: unknown[], send: (ops: TransportOp[]) => void, turn: () => Promise<void>,
): Promise<{ roots: TransportValue[]; live: object[]; arrayShrinkRevisions: ArrayShrinkRevisions }> {
  const live: object[] = [];
  const arrayShrinkRevisions = new Map<unknown[], symbol>();
  const steps = describeGraph(roots, live, createMeter("Script input"), arrayShrinkRevisions);
  const sent = createMeter("Script input");
  const chargeMessage = (content: unknown) => sent.spend(serialize(content).byteLength + MESSAGE_OVERHEAD_BYTES);
  let step = steps.next();
  function* untilIdle(): Generator<TransportOp> {
    for (let idle = 0; !step.done && idle < MAX_IDLE_STEPS; step = steps.next()) {
      if (step.value) yield step.value;
      else idle++;
    }
  }
  while (!step.done) {
    for (const ops of chunkOps(untilIdle())) {
      chargeMessage(ops);
      send(ops);
      await turn();
    }
    await turn();
  }
  chargeMessage(step.value);
  return { roots: step.value, live, arrayShrinkRevisions };
}

const notValid = () => new TypeError("Script transport operation is not valid");

/** What arrived for a number. Throws for an empty slot, which would otherwise read from the array's prototype. */
function readSlot<T>(slots: T[], id: number): T {
  return (Object.hasOwn(slots, id) ? slots[id] : undefined) ?? fail();
}

/** The value an operation refers to. Throws when the reference is malformed or its object or text never arrived. */
export function resolveTransportValue(objects: object[], value: TransportValue, texts: string[][] = []): unknown {
  const checked = readValue(value);
  if (typeof checked !== "object" || checked === null) return checked;
  if (Object.hasOwn(checked, "r")) return readSlot(objects, (checked as { r: number }).r);
  const parts = readSlot(texts, (checked as { s: number }).s);
  // Joined once, however often the text is used, and complete from then on: a text that kept growing
  // between uses would leave a copy of every stage behind.
  if (parts.length > 1) parts.splice(0, parts.length, parts.join(""));
  Object.freeze(parts);
  return parts[0];
}

function fail(): never {
  throw notValid();
}

/**
 * The end of the last item that cannot be deleted, for each array looked through so far. No operation adds
 * or removes such an item, so one look is enough for all the operations of a message.
 */
type FixedEnds = Map<unknown[], number>;

/** Whether every item from `length` up can be deleted. The engine finds out only after deleting those above. */
function canShrink(target: unknown[], length: number, fixedEnds: FixedEnds): boolean {
  const isFixed = (key: PropKey) => Reflect.getOwnPropertyDescriptor(target, key)?.configurable === false;
  let fixedEnd = fixedEnds.get(target);
  if (fixedEnd === undefined && target.length - length <= 100) {
    for (let index = length; index < target.length; index++) if (isFixed(index)) return false;
    return true;
  }
  if (fixedEnd === undefined) {
    fixedEnd = 0;
    // Lists the names there are, because the length of a sparse array says little about its contents.
    for (const key of Object.getOwnPropertyNames(target)) {
      const index = Number(key);
      if (index >= fixedEnd && isId(index) && String(index) === key && isFixed(key)) fixedEnd = index + 1;
    }
    fixedEnds.set(target, fixedEnd);
  }
  return fixedEnd <= length;
}

/** Sets an array's length, or changes nothing when the array refuses. */
function setLength(target: unknown[], length: unknown, fixedEnds: FixedEnds): boolean {
  if (!isLength(length)) throw notValid();
  return canShrink(target, length, fixedEnds) && Reflect.set(target, "length", length);
}

/** Plans the entire shortening before touching the live array. Own descriptors preserve holes and avoid getters. */
function shrinkArray(
  target: unknown[], to: number, from: number, edits: StagedIndexOp[],
  resolve: (value: TransportValue) => unknown, fixedEnds: FixedEnds, revisions?: ArrayShrinkRevisions,
): boolean {
  if (to >= from) throw notValid();
  const removed = from - to;
  const liveLength = target.length;
  const length = liveLength - removed;
  const extensible = Object.isExtensible(target);
  const changes = new Map<number, PropertyDescriptor | undefined>();
  // A prior shortening may already have shifted the append into the range this edit would remove.
  let allowed = liveLength >= from
    && lastArrayShrink.get(target) === revisions?.get(target)
    && canShrink(target, to, fixedEnds);
  for (const edit of edits) {
    const index = edit[2];
    if (index >= to) throw notValid();
    const current = readOwn(target, index);
    if (edit[0] === "P") {
      const value = resolve(edit[3]);
      if (current ? current.writable !== true : !extensible) allowed = false;
      changes.set(index, current ? { value } : { value, enumerable: true, writable: true, configurable: true });
    } else {
      if (current?.configurable === false) allowed = false;
      changes.set(index, undefined);
    }
  }
  if (!allowed || readOwn(target, "length")?.writable === false) return false;

  if (liveLength > from) {
    const names = Object.getOwnPropertyNames(target);
    const items = countItems(names);
    for (let i = 0; i < items; i++) {
      const index = Number(names[i]);
      if (index >= from) {
        const destination = index - removed;
        if (!extensible && !readOwn(target, destination)) return false;
        changes.set(destination, readOwn(target, index));
      }
      // An old entry whose replacement is a hole must disappear even below the final length.
      if (index >= to && index < length && !readOwn(target, index + removed)) changes.set(index, undefined);
    }
  }
  for (const [index, descriptor] of changes) {
    if (descriptor) Reflect.defineProperty(target, index, descriptor);
    else Reflect.deleteProperty(target, index);
  }
  Reflect.set(target, "length", length);
  lastArrayShrink.set(target, Symbol());
  return true;
}

/** Defines a new property, or assigns an existing writable data property so its attributes stay. */
function defineValue(target: object, key: PropKey, value: unknown, fixedEnds: FixedEnds): boolean {
  if (key === "length" && Array.isArray(target)) return setLength(target, value, fixedEnds);
  const existing = Reflect.getOwnPropertyDescriptor(target, key);
  if (existing) return "value" in existing && Reflect.set(target, key, value);
  // The engine reserves memory up to a whole-number key, unless a hidden property is there first. An
  // array is left alone: its length has to be budgeted by whoever encodes it.
  if (!Array.isArray(target) && /^\d{2,10}$/.test(String(key))) {
    if (!Reflect.defineProperty(target, key, { value: undefined, configurable: true })) return false;
  }
  return Reflect.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Changes the address itself, even when the URL has a property of its own called `href`. */
const writeHref = Object.getOwnPropertyDescriptor(URL.prototype, "href")!.set!;

function setHref(target: URL, href: unknown): boolean {
  if (typeof href !== "string") throw notValid();
  try {
    writeHref.call(target, href);
    return true;
  } catch {
    return false;
  }
}

function applyToMap(target: Map<unknown, unknown>, op: TransportOp, resolve: (value: TransportValue) => unknown): void {
  const { get, set, has, delete: remove } = Map.prototype;
  if (op[0] === "M" || op[0] === "J" || op[0] === "m" || op[0] === "j") {
    const [key, value] = [resolve(op[2]), resolve(op[3])];
    if ((op[0] === "m" || op[0] === "j") && !has.call(target, key)) return;
    if (op[0] === "J" || op[0] === "j") remove.call(target, key);
    set.call(target, key, value);
  } else if (op[0] === "X") remove.call(target, resolve(op[2]));
  else if (op[0] === "K") {
    const key = resolve(op[2]);
    if (!has.call(target, key)) return;
    const value = get.call(target, key);
    remove.call(target, key);
    set.call(target, key, value);
  } else throw notValid();
}

function applyToSet(target: Set<unknown>, op: TransportOp, resolve: (value: TransportValue) => unknown): void {
  const { add, delete: remove } = Set.prototype;
  if (op[0] !== "a" && op[0] !== "A" && op[0] !== "r" && op[0] !== "K") throw notValid();
  const value = resolve(op[2]);
  const present = op[0] !== "a" && remove.call(target, value);
  if (op[0] === "a" || op[0] === "A" || (op[0] === "K" && present)) add.call(target, value);
}

const isIndexedArrayEdit = (op: TransportOp) =>
  op[0] === "S" || op[0] === "P" || op[0] === "D" || op[0] === "g"
  || ((op[0] === "p" || op[0] === "x") && typeof op[2] === "number");

const defaultPendingArrayEdits = new WeakMap<string[][], PendingArrayEdits>();

/**
 * Builds or updates `objects` in place. Pass the same `objects` and `texts` across edit frames.
 * Staged edits follow `texts` unless you pass your own `pendingArrays` across frames.
 * Without either table, leaving edits staged at the end of the call throws.
 * Pass the input graph's `arrayShrinkRevisions` to refuse stale indexed edits after a shortening.
 * Without revisions, any further shortening of the same array is refused.
 * Indexed edits apply together at the closing operation, even when they span frames.
 * An operation that a target refuses is counted and passed to `onRefused`, and the rest still
 * apply; `onRefused` must not change what the objects hold. An operation that is malformed, does not fit its
 * target, refers to something that never arrived, creates an object twice or adds to a text already used, throws.
 */
export function applyTransportOps(
  objects: object[], ops: TransportOp[], texts?: string[][], onRefused?: (target: object, op: TransportOp) => void,
  pendingArrays?: PendingArrayEdits, arrayShrinkRevisions?: ArrayShrinkRevisions,
): number {
  const hasFrameState = texts !== undefined || pendingArrays !== undefined;
  const textTable = texts ?? [];
  pendingArrays ??= defaultPendingArrayEdits.get(textTable);
  const resolve = (value: TransportValue) => resolveTransportValue(objects, value, textTable);
  const fixedEnds: FixedEnds = new Map();
  let refused = 0;
  const refuse = (target: object, op: TransportOp) => {
    refused += 1;
    onRefused?.(target, op);
  };
  const apply = (target: object, op: TransportOp) => {
    let applied = true;
    if (arrayShrinkRevisions && Array.isArray(target) && isIndexedArrayEdit(op)
      && lastArrayShrink.get(target) !== arrayShrinkRevisions.get(target)) {
      // An indexed write or delete could now address an append moved by the earlier shortening.
      if (op[0] === "p") resolve(op[3]);
      applied = false;
    } else if (op[0] === "p") applied = defineValue(target, op[2], resolve(op[3]), fixedEnds);
    else if (op[0] === "x") applied = Reflect.deleteProperty(target, op[2]);
    else if ((op[0] === "l" || op[0] === "g") && Array.isArray(target)) {
      if (op[0] === "l" || target.length < op[2]) applied = setLength(target, op[2], fixedEnds);
    } else if (op[0] === "u" && target instanceof URL) applied = setHref(target, resolve(op[2]));
    else if (op[0] === "d" && types.isDate(target)) Date.prototype.setTime.call(target, op[2]);
    else if (types.isMap(target)) applyToMap(target, op, resolve);
    else if (types.isSet(target)) applyToSet(target, op, resolve);
    else throw notValid();
    if (!applied) refuse(target, op);
  };
  for (const given of ops) {
    const op = readOp(given);
    if (op[0] === "n") {
      // A second object here would split what earlier references hold from what later ones find.
      if (Object.hasOwn(objects, op[1])) throw notValid();
      objects[op[1]] = createNode[op[2]]();
      continue;
    }
    if (op[0] === "t") {
      const pieces = Object.hasOwn(textTable, op[1]) ? textTable[op[1]] : (textTable[op[1]] = []);
      if (Object.isFrozen(pieces)) throw notValid();
      pieces.push(op[2]);
      continue;
    }
    const target = readSlot(objects, op[1]);
    if (op[0] === "P" || op[0] === "D") {
      if (!Array.isArray(target)) throw notValid();
      if (!pendingArrays) {
        pendingArrays = new Map();
        if (hasFrameState) defaultPendingArrayEdits.set(textTable, pendingArrays);
      }
      const pending = pendingArrays.get(op[1]);
      if (pending) pending.push(op);
      else pendingArrays.set(op[1], [op]);
      continue;
    }
    if (Array.isArray(target) && isIndexedArrayEdit(op)) {
      const edits = pendingArrays?.get(op[1]);
      pendingArrays?.delete(op[1]);
      if (op[0] === "S") {
        if (!shrinkArray(target, op[2], op[3], edits ?? [], resolve, fixedEnds, arrayShrinkRevisions)) {
          refuse(target, op);
        }
        continue;
      }
      if (edits) for (const edit of edits) {
        apply(target, edit[0] === "P" ? ["p", edit[1], edit[2], edit[3]] : ["x", edit[1], edit[2]]);
      }
    }
    apply(target, op);
  }
  if (!hasFrameState && pendingArrays?.size) throw new TypeError("Incomplete array changes in script edits");
  return refused;
}

const UNREADABLE = Symbol("value cannot be carried back");
const mapSize = readOwn(Map.prototype, "size")!.get!;
const setSize = readOwn(Set.prototype, "size")!.get!;
const { forEach: eachMapEntry, set: setMapEntry } = Map.prototype;
const { forEach: eachSetMember, add: addSetMember } = Set.prototype;

interface Snapshot {
  props?: Map<PropKey, unknown>;
  length?: number;
  hiddenItems?: Set<number>;
  entries?: Map<unknown, unknown>;
  members?: Set<unknown>;
  scalar?: ["url", string | typeof UNREADABLE] | ["date", number];
}

function snapshot(node: object, kind: NodeKind | "empty" | undefined, scan: Meter): Snapshot {
  if (kind === "map") {
    scan.reserve(8 * mapSize.call(node));
    const entries = new Map<unknown, unknown>();
    eachMapEntry.call(node, (value, key) => {
      scan.spend(8);
      setMapEntry.call(entries, key, value);
    });
    return { entries };
  }
  if (kind === "set") {
    scan.reserve(8 * setSize.call(node));
    const members = new Set<unknown>();
    eachSetMember.call(node, (value) => {
      scan.spend(8);
      addSetMember.call(members, value);
    });
    return { members };
  }
  if (kind === "date") return { scalar: ["date", readTime.call(node)] };
  if (kind === "url") return { scalar: ["url", canReadAddress(node) ? readUrl(node, "href") : UNREADABLE] };
  if (!kind) return {};

  const length = Array.isArray(node) ? node.length : undefined;
  scan.spend(length ?? 0);
  // Indexed data can be hidden. Named properties still follow the enumerable-property policy.
  const keys = length === undefined ? Object.keys(node) : Object.getOwnPropertyNames(node);
  scan.spend(4 * (length === undefined ? keys.length : keys.length - 1));
  const firstNamed = length === undefined ? 0 : countItems(keys);
  const props = new Map<PropKey, unknown>();
  let hiddenItems: Set<number> | undefined;
  for (let index = 0; index < keys.length; index++) {
    const key = index < firstNamed ? Number(keys[index]) : keys[index];
    const property = readOwn(node, key);
    if (property && (index < firstNamed || property.enumerable)) {
      if (typeof key === "number" && !property.enumerable) (hiddenItems ??= new Set()).add(key);
      props.set(key, "value" in property ? property.value : UNREADABLE);
    }
  }
  return { props, length, hiddenItems };
}

type SnapshotCollection = Map<unknown, unknown> | Set<unknown>;

export interface CollectionRemovals {
  readonly original: ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>;
  keys?: Set<unknown>;
  cleared: boolean;
}

function eachCollectionKey(collection: SnapshotCollection, visit: (key: unknown) => void): void {
  if (types.isMap(collection)) eachMapEntry.call(collection, (_, key) => visit(key));
  else eachSetMember.call(collection, visit);
}

/** New and reinserted keys follow the longest leading run that keeps its original relative order. */
function appended(now: SnapshotCollection, before: SnapshotCollection, removed?: CollectionRemovals): unknown[] {
  const positions = new Map<unknown, number>();
  eachCollectionKey(before, (key) => positions.set(key, positions.size));
  const moved: unknown[] = [];
  let previous = -1;
  eachCollectionKey(now, (key) => {
    const at = positions.get(key);
    if (moved.length || at === undefined || at < previous || removed?.cleared || removed?.keys?.has(key)) moved.push(key);
    else previous = at;
  });
  return moved;
}

type EmitEdit = (build: (encode: (value: unknown) => TransportValue) => TransportOp | undefined) => void;

/** Compares snapshots so that unchanged entries keep their live values and order. */
function collectChanges(
  id: number, node: object, before: Snapshot, now: Snapshot, emit: EmitEdit, tracked?: CollectionRemovals,
): boolean {
  if (before.props && now.props) {
    const base = before.props;
    const next = now.props;
    const oldLength = before.length;
    const length = now.length;
    const shrinking = oldLength !== undefined && length !== undefined && length < oldLength;
    let hiddenValueChanged = false;
    let replacedIndexWithAccessor = false;
    eachMapEntry.call(next, (value, key: PropKey) => {
      const existed = base.has(key);
      const valueChanged = !existed || !Object.is(base.get(key), value);
      const newlyHidden = typeof key === "number" && existed && now.hiddenItems?.has(key)
        && !before.hiddenItems?.has(key);
      if (newlyHidden || valueChanged) {
        const replacedWithAccessor = value === UNREADABLE && existed;
        if (typeof key === "number" && valueChanged) {
          if (replacedWithAccessor) replacedIndexWithAccessor = true;
          else if (newlyHidden) hiddenValueChanged = true;
        }
        emit((encode) => {
          if (!fitsPropertyName(key)) return undefined;
          if (newlyHidden || replacedWithAccessor) return undefined;
          return ["p", id, key, encode(value)];
        });
      }
    });
    eachMapEntry.call(base, (_, key: PropKey) => {
      if (next.has(key) || (typeof key === "number" && now.length !== undefined && key >= now.length)) return;
      emit((encode) => {
        if (!fitsPropertyName(key)) return undefined;
        if (readOwn(node, key)) return ["p", id, key, encode(UNREADABLE)];
        return ["x", id, key];
      });
    });
    if (oldLength !== undefined && length !== undefined && oldLength !== length) {
      emit(() => shrinking ? ["S", id, length, oldLength] : ["g", id, length]);
      // An accessor can conceal the only index moved by either a growth or a shortening.
      return hiddenValueChanged || replacedIndexWithAccessor;
    }
  } else if (before.entries && now.entries) {
    const base = before.entries;
    const next = now.entries;
    const appendedKeys = appended(next, base, tracked);
    const moved = new Set(appendedKeys);
    eachMapEntry.call(base, (_, key) => {
      if (!next.has(key)) emit((encode) => ["X", id, encode(key)]);
    });
    eachMapEntry.call(next, (value, key) => {
      if (!moved.has(key) && !Object.is(base.get(key), value)) {
        emit((encode) => [tracked ? "m" : "M", id, encode(key), encode(value)]);
      }
    });
    for (const key of appendedKeys) {
      const value = next.get(key);
      const existed = base.has(key);
      if (existed && Object.is(base.get(key), value)) emit((encode) => ["K", id, encode(key)]);
      else emit((encode) => [existed ? "j" : "J", id, encode(key), encode(value)]);
    }
  } else if (before.members && now.members) {
    const base = before.members;
    const next = now.members;
    eachSetMember.call(base, (item) => {
      if (!next.has(item)) emit((encode) => ["r", id, encode(item)]);
    });
    for (const item of appended(next, base, tracked)) emit((encode) => [base.has(item) ? "K" : "A", id, encode(item)]);
  } else if (before.scalar && now.scalar && !Object.is(before.scalar[1], now.scalar[1])) {
    const [kind, value] = now.scalar;
    if (kind === "date") emit(() => ["d", id, value]);
    else emit((encode) => ["u", id, encode(value)]);
  }
  return false;
}

export interface CollectedEdits {
  edits: TransportOp[];
  /** Edits left out because a name or value could not be carried back. */
  skipped: number;
}

/**
 * Records what a worker received and returns a collector for the edits it makes to those objects.
 * When tracking removals, an in-place Map edit only applies if the caller still has the entry.
 * Throws a RangeError when the snapshot, scan, staged operations or outgoing messages exceed their budget.
 */
export function snapshotGraph(
  objects: object[], only?: object, removals?: WeakMap<object, CollectionRemovals>,
): () => CollectedEdits {
  const firstNew = objects.length;
  const initialScan = createMeter("Script edit snapshot");
  initialScan.spend(8 * firstNew);
  const kinds = objects.map((node) => !only || node === only ? kindOf(node) : undefined);
  const before = objects.map((node, id) => {
    const initial = snapshot(node, kinds[id], initialScan);
    const original = initial.entries ?? initial.members;
    if (original) removals?.set(node, { original, cleared: false });
    return initial;
  });

  return () => {
    const live = objects.slice(0, firstNew);
    const meter = createMeter("Script edit data");
    const scan = createMeter("Script edit scan");
    // Charge staging even when some of its operations will be left out.
    const storage = createMeter("Script edit operation storage", 3 * MAX_TRANSPORT_BYTES);
    const graph = createGraphEncoder(live, meter, true);
    const declarations: TransportOp[] = [];
    const changes: TransportOp[] = [];
    const drainDeclarations = () => {
      for (const op of graph.pending) {
        storage.spend(partsBytes(op));
        declarations.push(op);
      }
      graph.pending.length = 0;
    };
    const stage = (op: TransportOp): boolean => {
      const size = partsBytes(op);
      if (size + MESSAGE_OVERHEAD_BYTES > TRANSPORT_CHUNK_BYTES) return false;
      storage.spend(size);
      return true;
    };

    const resizedArrays = new Set<number>();
    const incompleteResizes = new Set<number>();
    let skipped = 0;
    const skip = (op: TransportOp) => {
      skipped++;
      if (resizedArrays.has(op[1]) && isIndexedArrayEdit(op)) incompleteResizes.add(op[1]);
    };
    const emit: EmitEdit = (build) => {
      let lost = false;
      const op = build((value) => {
        const encoded = graph.encode(value);
        if (isLost(value, encoded)) lost = true;
        return encoded;
      });
      if (!op) {
        skipped++;
        return;
      }
      drainDeclarations();
      if (lost || !stage(op)) skip(op);
      else changes.push(op);
    };
    for (let id = 0; id < firstNew; id++) {
      if (kinds[id]) {
        scan.spend(8);
        const node = live[id];
        const now = snapshot(node, kinds[id], scan);
        if (now.length !== before[id].length) resizedArrays.add(id);
        if (collectChanges(id, node, before[id], now, emit, removals?.get(node))) incompleteResizes.add(id);
      }
    }

    // A new node can reach an unsupported value through several owners or a cycle.
    const invalid = new Set<number>();
    const parents = new Map<number, Set<number>>();
    const contents = new Map<number, TransportOp[]>();
    const newReference = (part: TransportValue): part is { r: number } =>
      part !== null && typeof part === "object" && "r" in part && part.r >= firstNew;
    for (let id = firstNew; id < live.length; id++) {
      const ops: TransportOp[] = [];
      contents.set(id, ops);
      for (const op of graph.describe(id, () => invalid.add(id))) {
        drainDeclarations();
        if (invalid.has(id)) break;
        if (!op) continue;
        if (!stage(op)) {
          invalid.add(id);
          break;
        }
        ops.push(op);
        for (const part of op) {
          if (!newReference(part)) continue;
          const owners = parents.get(part.r);
          if (owners) owners.add(id);
          else parents.set(part.r, new Set([id]));
        }
      }
    }
    eachSetMember.call(invalid, (id: number) => {
      const owners = parents.get(id);
      if (owners) eachSetMember.call(owners, (owner: number) => invalid.add(owner));
    });

    const usedObjects = new Set<number>();
    const usedTexts = new Set<number>();
    const markReferences = (op: TransportOp) => {
      for (const part of op) {
        if (newReference(part)) usedObjects.add(part.r);
        else if (part !== null && typeof part === "object" && "s" in part) usedTexts.add(part.s);
      }
    };
    const valid = changes.filter((op) => {
      if (op.some((part) => newReference(part) && invalid.has(part.r))) {
        skip(op);
        return false;
      }
      return true;
    });
    // A resize can move indexed values. Sending only part of it can leave gaps or duplicate entries.
    // With an unchanged length, the snapshots represent separate index edits.
    const supported = valid.filter((op) => {
      if (incompleteResizes.has(op[1]) && isIndexedArrayEdit(op)) {
        skipped++;
        return false;
      }
      markReferences(op);
      return true;
    });
    // Keep indexed edits together across frames. The last index or length operation closes the
    // group, so a concurrent shortening can invalidate the entire group before any write runs.
    const closingArrays = new Set<number>();
    for (let index = supported.length - 1; index >= 0; index--) {
      const op = supported[index];
      const id = op[1];
      if (kinds[id] !== "array" || !isIndexedArrayEdit(op)) continue;
      if (closingArrays.has(id)) {
        if (op[0] === "p" && typeof op[2] === "number") supported[index] = ["P", id, op[2], op[3]];
        if (op[0] === "x" && typeof op[2] === "number") supported[index] = ["D", id, op[2]];
      } else closingArrays.add(id);
    }
    // Only send new nodes and text pieces reached by a supported change.
    const properties: TransportOp[] = [];
    eachSetMember.call(usedObjects, (id: number) => {
      for (const op of contents.get(id)!) {
        markReferences(op);
        properties.push(op);
      }
    });
    const edits = declarations.filter((op) => op[0] === "n" ? usedObjects.has(op[1]) : op[0] === "t" && usedTexts.has(op[1]));
    for (const op of properties) edits.push(op);
    for (const op of supported) edits.push(op);

    const sent = createMeter("Script edit data");
    for (const ops of chunkOps(edits)) sent.spend(serialize(ops).byteLength + MESSAGE_OVERHEAD_BYTES);
    return { edits, skipped };
  };
}
