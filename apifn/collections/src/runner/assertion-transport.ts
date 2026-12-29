import { types } from "node:util";
import { DefaultSerializer } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter, MAX_FRAME_ENTRIES, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES, type Meter } from "./response-transport.js";

const MAX_DEPTH = 128;
const MAX_BIGINT_BYTES = 1024;
const MAX_BIGINT = (1n << BigInt(MAX_BIGINT_BYTES * 8)) - 1n;
/** Structured-clone framing around the message itself. */
const FRAME_OVERHEAD_BYTES = 64;
const MAX_FRAME_BYTES = TRANSPORT_CHUNK_BYTES - FRAME_OVERHEAD_BYTES;
/** View items that may be listed for one value. Views of one buffer add almost nothing to its size. */
const MAX_LISTED_ITEMS = 8 * MAX_FRAME_BYTES;

/** Most bytes the expected or the actual value of one result may take. */
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
/** Most characters of a name or an error. With two values of the largest size, a result always fits a frame. */
const MAX_TEXT_CHARS = 16 * 1024;
/** Longer text is not cut, because cutting a text that was joined from parts first builds all of it. */
const MAX_CUT_CHARS = 4 * MAX_TEXT_CHARS;
const BRIEF_TEXT_CHARS = 2_000;
const BRIEF_BUDGET_BYTES = 1024 * 1024;
/**
 * Work for the objects of one list of results, sent or not, in steps of about the time that one number
 * in a list takes. It stops after about 30,000 objects, or fewer when they hold many values.
 */
const MAX_STEPS = 500_000;
const OBJECT_STEPS = 15;
/** View items and characters are cheaper than other values. */
const VIEW_ITEMS_PER_STEP = 8;
const CHARS_PER_STEP = 1_000;
/** The tag and the length of the list of results in one message. */
const LIST_OVERHEAD_BYTES = 8;
const LEFT_OUT = "[value left out: the results hold too many objects]";

// Read through the built-in getters, captured at load: a script can shadow the properties.
const getter = (prototype: object, key: PropertyKey) => Object.getOwnPropertyDescriptor(prototype, key)?.get;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = getter(typedArrayPrototype, Symbol.toStringTag)!;
const typedArrayLength = getter(typedArrayPrototype, "length")!;
const typedArray = viewGetters(typedArrayPrototype);
const dataView = viewGetters(DataView.prototype);
const arrayBufferLength = getter(ArrayBuffer.prototype, "byteLength")!;
const arrayBufferResizable = getter(ArrayBuffer.prototype, "resizable");
const mapSize = getter(Map.prototype, "size")!;
const setSize = getter(Set.prototype, "size")!;
const urlProtocol = getter(URL.prototype, "protocol")!;
const parametersSize = getter(URLSearchParams.prototype, "size")!;
const WasmModule = (globalThis as Record<string, any>).WebAssembly.Module;
const moduleSections: (module: unknown, name: unknown) => unknown = WasmModule.customSections;
/** Throws itself when it is turned into text, which happens only after a module was accepted. */
const SECTION_NAME = { [Symbol.toPrimitive]() { throw SECTION_NAME; } };

function viewGetters(prototype: object) {
  return {
    buffer: getter(prototype, "buffer")!,
    byteOffset: getter(prototype, "byteOffset")!,
    byteLength: getter(prototype, "byteLength")!,
  };
}

class FrameTooLargeError extends RangeError {}

const tooLarge = () => new FrameTooLargeError("Value exceeds the script transport chunk limit");
class UnsupportedError extends TypeError {
  constructor(what: string, readonly reason: string) {
    super(`${what} cannot be sent to or from a script`);
  }
}

const unsupported = (what = "This kind of value", reason = "unsupported type") => new UnsupportedError(what, reason);
const extraOrMissing = () =>
  unsupported("An array with gaps, or a built-in object with properties of its own,", "array with gaps or extra properties");
const tooDeep = () => unsupported("A value nested this deeply", "nested too deeply");
const tooManyEntries = () =>
  unsupported(`Sets and Maps with more than ${MAX_FRAME_ENTRIES} entries`, `more than ${MAX_FRAME_ENTRIES} Set and Map entries`);
const notValid = (cause?: unknown) => new TypeError("Script transport frame is not valid", cause === undefined ? undefined : { cause });

/** The kinds from `Date` on are objects, which can be referred to and count as a level. */
const enum Tag {
  Undefined, Null, True, False, Integer, Double, Latin1, Utf16, BigInt, NegativeBigInt,
  Reference, Date, Buffer, View, Map, Set, Array, Object,
}

const VIEW_TYPES = [
  "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
];

/** Counts the steps for one list of results. A value that is not sent uses none of the byte budgets. */
class Work {
  private steps = 0;

  get spent(): boolean {
    return this.steps >= MAX_STEPS;
  }

  add(steps: number): void {
    if (this.spent) throw new WorkSpentError();
    this.steps += steps;
  }
}

class WorkSpentError extends Error {}

/**
 * One value as the pieces that will be written, with their exact size. No content is copied before
 * the whole value is known to fit. `v8.serialize` cannot do this: its size depends on how the engine
 * stores numbers, and it drops the buffer behind a view.
 *
 * Only plain data is accepted: primitives, plain objects, arrays without gaps, Maps, Sets, dates,
 * buffers and views. An accepted value arrives as structured clone would deliver it: a Node Buffer or
 * an instance of a subclass of a built-in arrives as the plain built-in, and an object without a
 * prototype arrives as an ordinary object.
 *
 * Refused are instances of other classes, hidden and symbol properties, getters, arrays with gaps or
 * named properties, resizable and shared buffers, BigInts of more than 8,192 bits, and views that
 * together show the same buffers many times over.
 *
 * Known limit: a built-in object whose prototype was replaced by that of a plain object is refused
 * only when the platform can still tell its real type. It cannot for classes written in JavaScript,
 * such as Headers, AbortController, MIMEType, CompressionStream, SubtleCrypto and the iterators of
 * Headers and URLSearchParams. Such an object arrives with only its own properties.
 */
class Pieces {
  size = 0;
  /** The least that the items still to come take. It stops long lists inside each other at the first one that cannot fit. */
  private pending = 0;
  private readonly pieces: (number | Uint8Array | { double: number } | [text: string, encoding: BufferEncoding])[] = [];
  private readonly ids = new Map<object, number>();
  private nextId = 0;
  private listedItems = 0;
  private entries = 0;

  /**
   * `work` is given for a diagnostic. It limits the time spent on objects, and a view is then written with
   * only the bytes it shows, not the whole buffer behind it.
   */
  constructor(private readonly value: unknown, private readonly limit: number, private readonly work?: Work) {
    this.add(value, 0);
  }

  /** The value in a buffer of exactly its size, because posting a view sends its whole buffer. */
  join(): Uint8Array {
    // The platform's serializer knows the real type of every object, whatever its prototype. It
    // sees a small value without getters or proxies, so it runs no script code.
    new PlatformCheck().writeValue(this.value);
    const bytes = new Uint8Array(this.size);
    const out = Buffer.from(bytes.buffer);
    let at = 0;
    for (const piece of this.pieces) {
      if (typeof piece === "number") out[at++] = piece;
      else if (piece instanceof Uint8Array) {
        out.set(piece, at);
        at += piece.byteLength;
      } else if ("double" in piece) at = out.writeDoubleLE(piece.double, at);
      else at += out.write(piece[0], at, piece[1]);
    }
    return bytes;
  }

  private take(bytes: number): void {
    this.size += bytes;
    if (this.size + this.pending > this.limit) throw tooLarge();
  }

  private byte(value: number): void {
    this.take(1);
    this.pieces.push(value);
  }

  private count(value: number): void {
    for (; value > 127; value = Math.floor(value / 128)) this.byte((value % 128) + 128);
    this.byte(value);
  }

  private double(value: number): void {
    this.take(8);
    this.pieces.push({ double: value });
  }

  private text(text: string): void {
    // The length check comes first so that only text within the limit is scanned.
    if (text.length > this.limit - this.size - this.pending) throw tooLarge();
    this.work?.add(text.length / CHARS_PER_STEP);
    const wide = /[^\u0000-\u00ff]/.test(text);
    this.byte(wide ? Tag.Utf16 : Tag.Latin1);
    this.count(text.length);
    this.take(wide ? text.length * 2 : text.length);
    this.pieces.push([text, wide ? "utf16le" : "latin1"]);
  }

  private bigint(value: bigint): void {
    if (value > MAX_BIGINT || value < -MAX_BIGINT) throw unsupported("A BigInt of more than 8,192 bits", "BigInt of more than 8,192 bits");
    const digits = (value < 0n ? -value : value).toString(16);
    const hex = digits.length % 2 ? `0${digits}` : digits;
    this.byte(value < 0n ? Tag.NegativeBigInt : Tag.BigInt);
    this.count(hex.length / 2);
    this.take(hex.length / 2);
    this.pieces.push([hex, "hex"]);
  }

  private bytes(buffer: ArrayBufferLike, offset: number, length: number): void {
    this.byte(Tag.Buffer);
    this.count(length);
    this.take(length);
    // This is what fails for a detached buffer.
    this.pieces.push(new Uint8Array(buffer, offset, length));
  }

  private view(view: object, depth: number): void {
    const typed = types.isTypedArray(view);
    const getters = typed ? typedArray : dataView;
    const kind = VIEW_TYPES.indexOf(typed ? typedArrayName.call(view) : "DataView");
    if (kind < 0) throw unsupported();
    const [buffer, offset, length] = [getters.buffer.call(view), getters.byteOffset.call(view), getters.byteLength.call(view)];
    this.byte(Tag.View);
    this.byte(kind);
    this.count(this.work ? 0 : offset);
    this.count(length);
    if (this.work) {
      if (depth >= MAX_DEPTH) throw tooDeep();
      this.nextId++;
      this.bytes(buffer, offset, length);
    } else this.add(buffer, depth + 1);
    const items = typed ? typedArrayLength.call(view) : 0;
    this.listedItems += items;
    if (this.listedItems > MAX_LISTED_ITEMS) throw unsupported("A value with this many overlapping views", "too many overlapping views");
    this.requireKeys(view, items);
  }

  /**
   * Lists all own properties. A value may be refused right after, so every listing is charged.
   *
   * Known limit: one object may be listed in full once per list of results. The engine cannot list only
   * some of an object's keys, so that one listing can go past the work limit, however many keys the
   * object has. The objects after it are left out.
   */
  private keys(object: object): PropertyKey[] {
    const keys = Reflect.ownKeys(object);
    this.work?.add(types.isTypedArray(object) ? keys.length / VIEW_ITEMS_PER_STEP : keys.length);
    return keys;
  }

  /** Refuses an object with properties besides its content, also hidden ones, or an array with gaps. */
  private requireKeys(object: object, count: number): void {
    if (this.keys(object).length !== count) throw extraOrMissing();
  }

  private object(object: object, depth: number): void {
    if (!isPlain(object)) throw unsupported("An instance of a class", "class instance");
    if (hasHiddenType(object)) throw unsupported();
    const keys = this.keys(object);
    this.byte(Tag.Object);
    // The shortest property takes three bytes.
    this.pending += keys.length * 3;
    this.count(keys.length);
    for (const key of keys) {
      this.pending -= 3;
      if (typeof key !== "string") throw unsupported("A symbol property", "symbol property");
      this.text(key);
      this.add(ownValue(object, key), depth + 1);
    }
  }

  private add(value: unknown, depth: number): void {
    this.work?.add(1);
    if (value === undefined) return this.byte(Tag.Undefined);
    if (value === null) return this.byte(Tag.Null);
    if (typeof value === "boolean") return this.byte(value ? Tag.True : Tag.False);
    if (typeof value === "string") return this.text(value);
    if (typeof value === "bigint") return this.bigint(value);
    if (typeof value === "number") {
      const integer = Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
      this.byte(integer ? Tag.Integer : Tag.Double);
      return integer ? this.count(value) : this.double(value);
    }
    if (typeof value !== "object") throw unsupported();
    const id = this.ids.get(value);
    if (id !== undefined) {
      this.byte(Tag.Reference);
      return this.count(id);
    }
    if (depth > MAX_DEPTH) throw tooDeep();
    this.work?.add(OBJECT_STEPS);
    if (types.isProxy(value)) throw unsupported();
    this.ids.set(value, this.nextId++);

    if (types.isArrayBufferView(value)) return this.view(value, depth);
    if (Array.isArray(value)) {
      const { length } = value;
      // Every item takes at least a byte, so a longer array is refused before it is looked at.
      if (length > this.limit - this.size - this.pending) throw tooLarge();
      this.requireKeys(value, length + 1);
      this.pending += length;
      this.byte(Tag.Array);
      this.count(length);
      for (let index = 0; index < length; index++) {
        this.pending--;
        this.add(ownValue(value, index), depth + 1);
      }
      return;
    }
    const isMap = types.isMap(value);
    if (!isMap && !types.isSet(value) && !types.isDate(value) && !types.isAnyArrayBuffer(value)) return this.object(value, depth);
    if (types.isDate(value)) {
      this.requireKeys(value, 0);
      this.byte(Tag.Date);
      return this.double(Date.prototype.getTime.call(value));
    }
    if (types.isAnyArrayBuffer(value)) {
      this.requireKeys(value, 0);
      // A copy cannot stay shared or resizable.
      if (types.isSharedArrayBuffer(value) || arrayBufferResizable?.call(value)) throw unsupported("A shared or resizable buffer", "shared or resizable buffer");
      return this.bytes(value, 0, arrayBufferLength.call(value));
    }
    const size = (isMap ? mapSize : setSize).call(value);
    if (size > MAX_FRAME_ENTRIES - this.entries) throw tooManyEntries();
    this.entries += size;
    this.requireKeys(value, 0);
    this.byte(isMap ? Tag.Map : Tag.Set);
    this.count(size);
    if (!isMap) for (const item of Set.prototype.values.call(value)) this.add(item, depth + 1);
    else for (const entry of Map.prototype.entries.call(value)) for (const item of entry) this.add(item, depth + 1);
  }
}

function ownValue(object: object, key: PropertyKey): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
  if (!descriptor) throw extraOrMissing();
  if (!descriptor.enumerable || !("value" in descriptor)) throw unsupported("A hidden property or a getter", "hidden property or getter");
  return descriptor.value;
}

/** Tells whether an object has no class, in any context. Scripts run in a context of their own. */
function isPlain(object: object): boolean {
  const prototype = Object.getPrototypeOf(object);
  if (prototype === null || prototype === Object.prototype) return true;
  if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
  const type = Reflect.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return (
    typeof type === "function"
    && !types.isProxy(type)
    && Reflect.getOwnPropertyDescriptor(type, "prototype")?.value === prototype
    && Function.prototype.toString.call(type) === "function Object() { [native code] }"
  );
}

/** Recognises the objects that the platform's own check accepts, in the same time whatever they hold. */
function hasHiddenType(object: object): boolean {
  if (types.isNativeError(object) || types.isBoxedPrimitive(object) || types.isRegExp(object)) return true;
  return withoutStackTraces(() =>
    [() => urlProtocol.call(object), () => parametersSize.call(object), () => moduleSections(object, SECTION_NAME)].some((test) => {
      try {
        test();
        return true;
      } catch (error) {
        return error === SECTION_NAME;
      }
    }),
  );
}

/** Runs tests that throw for almost every value. Recording a stack each time would take most of the time. */
function withoutStackTraces(run: () => boolean): boolean {
  const limit = Reflect.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  // Left alone when it is read-only or an accessor, which could be script code.
  if (!limit?.writable) return run();
  Error.stackTraceLimit = 0;
  try {
    return run();
  } finally {
    Error.stackTraceLimit = limit.value as number;
  }
}

/** Refuses the built-in objects without a type test, such as iterators and number formats. */
class PlatformCheck extends DefaultSerializer {
  /** Skips views, so that no buffer behind one is copied. */
  _writeHostObject(object: object): void {
    if (!types.isArrayBufferView(object)) throw unsupported();
  }
}

/** Reads one value, and refuses bytes that do not hold exactly one within the limits of `Pieces`. */
function decode(bytes: Uint8Array): unknown {
  if (bytes.byteLength !== bytes.buffer.byteLength) throw notValid();
  const input = Buffer.from(bytes.buffer);
  const objects: object[] = [];
  let position = 0;
  let items = 0;
  let entries = 0;

  const take = (length: number): number => {
    const start = position;
    position += length;
    if (position > input.length) throw notValid();
    return start;
  };
  const byte = () => input[take(1)];
  const count = (): number => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const next = byte();
      value += (next % 128) * scale;
      if (!Number.isSafeInteger(value)) throw notValid();
      if (next < 128) return value;
    }
  };
  const chunk = (length: number, encoding: BufferEncoding) => {
    const start = take(length);
    return input.toString(encoding, start, start + length);
  };
  const bigint = (): bigint => {
    const length = count();
    if (length > MAX_BIGINT_BYTES) throw notValid();
    return BigInt(`0x${chunk(length, "hex")}`);
  };
  const add = <T extends object>(object: T): T => {
    objects.push(object);
    return object;
  };

  function read(depth: number): unknown {
    const tag: Tag = byte();
    if (tag >= Tag.Date && depth > MAX_DEPTH) throw notValid();
    switch (tag) {
      case Tag.Undefined: return undefined;
      case Tag.Null: return null;
      case Tag.True: return true;
      case Tag.False: return false;
      case Tag.Integer: return count();
      case Tag.Double: return input.readDoubleLE(take(8));
      case Tag.Latin1: return chunk(count(), "latin1");
      case Tag.Utf16: return chunk(count() * 2, "utf16le");
      case Tag.BigInt: return bigint();
      case Tag.NegativeBigInt: return -bigint();
      case Tag.Reference: return objects[count()] ?? fail();
      case Tag.Date: return add(new Date(input.readDoubleLE(take(8))));
      case Tag.Buffer: {
        const length = count();
        const start = take(length);
        return add(new Uint8Array(input.subarray(start, start + length)).buffer);
      }
      case Tag.View: {
        const id = objects.push({}) - 1;
        const View = (globalThis as Record<string, any>)[VIEW_TYPES[byte()]];
        const offset = count();
        const length = count() / (View?.BYTES_PER_ELEMENT ?? 1);
        const buffer = read(depth + 1);
        // Anything else, such as a number, would make a view of new memory of that size.
        if (!View || !Number.isInteger(length) || !types.isArrayBuffer(buffer)) throw notValid();
        if (View !== DataView && (items += length) > MAX_LISTED_ITEMS) throw notValid();
        return (objects[id] = new View(buffer, offset, length));
      }
      case Tag.Map: {
        const map = add(new Map());
        const size = count();
        if (size > MAX_FRAME_ENTRIES - entries) throw notValid(tooManyEntries());
        entries += size;
        for (let left = size; left > 0; left--) {
          const key = read(depth + 1);
          map.set(key, read(depth + 1));
        }
        // A repeated key would replace what came before it.
        return map.size === size ? map : fail();
      }
      case Tag.Set: {
        const set = add(new Set());
        const size = count();
        if (size > MAX_FRAME_ENTRIES - entries) throw notValid(tooManyEntries());
        entries += size;
        for (let left = size; left > 0; left--) set.add(read(depth + 1));
        return set.size === size ? set : fail();
      }
      case Tag.Array: {
        const array = add([] as unknown[]);
        for (let left = count(); left > 0; left--) array.push(read(depth + 1));
        return array;
      }
      case Tag.Object: {
        const object = add({});
        for (let left = count(); left > 0; left--) {
          const key = read(depth + 1);
          if (typeof key !== "string" || Object.hasOwn(object, key)) throw notValid();
          // The engine reserves memory up to a whole-number key, unless a hidden property is there first.
          if (/^\d{2,10}$/.test(key)) Object.defineProperty(object, key, { value: undefined, configurable: true });
          // Defined rather than assigned, so that a "__proto__" key stays a property.
          Object.defineProperty(object, key, { value: read(depth + 1), writable: true, enumerable: true, configurable: true });
        }
        return object;
      }
      default: return fail();
    }
  }
  const value = read(0);
  if (position !== input.length) throw notValid();
  return value;
}

function fail(): never {
  throw notValid();
}

function cookieFrameTooLarge(): RangeError {
  return new RangeError("Cookie data exceeds the script transport chunk limit");
}

/**
 * Encodes a script's cookie call or a caller's reply into the bytes that are both metered and sent.
 * Test scripts and the runner exchange every cookie call and reply this way. Pre-request scripts do not use it.
 */
export function encodeCookieFrame(value: unknown, meter: Meter): Uint8Array {
  const pieces = attempt(() => new Pieces(value, MAX_FRAME_BYTES));
  // Charged before anything is copied, so that a frame past the total budget is not serialized.
  meter.spend(pieces.size + FRAME_OVERHEAD_BYTES);
  return attempt(() => pieces.join());
}

function attempt<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof FrameTooLargeError) throw cookieFrameTooLarge();
    throw new TypeError("Cookie data contains a value that cannot be sent to or from a script", { cause: error });
  }
}

export function decodeCookieFrame<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > MAX_FRAME_BYTES) throw cookieFrameTooLarge();
  return decode(bytes) as T;
}

/** Shortens a text. One far above any limit is replaced by its length, see `MAX_CUT_CHARS`. */
function boundedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.length > MAX_CUT_CHARS ? textLeftOut(text) : `${text.slice(0, limit - 1)}…`;
}

const textLeftOut = (text: string) => `[text of ${text.length} characters left out]`;

/**
 * Scripts written in JavaScript can use any value where the types declare text. Converting an
 * object could run script code that never returns, so only an error's own message is read.
 */
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (types.isNativeError(value)) {
    const message = Reflect.getOwnPropertyDescriptor(value, "message")?.value;
    if (typeof message === "string") return message;
  }
  const isLong = typeof value === "bigint" && (value > MAX_BIGINT || value < -MAX_BIGINT);
  return isLong || typeof value === "symbol" || typeof value === "function" || isObject(value) ? "[not text]" : String(value);
}

const isObject = (value: unknown) => typeof value === "object" && value !== null;

/** Encodes a value on its own, or a text that says why it is not sent. */
function encodeDiagnostic(value: unknown, work: Work): ArrayBufferLike | undefined {
  if (value === undefined) return undefined;
  const encode = (content: unknown) => new Pieces(content, MAX_DIAGNOSTIC_BYTES, isObject(content) ? work : undefined).join().buffer;
  if (isObject(value) && work.spent) return encode(LEFT_OUT);
  try {
    return encode(value);
  } catch (error) {
    if (error instanceof WorkSpentError) return encode(LEFT_OUT);
    if (error instanceof FrameTooLargeError) return encode(typeof value === "string" ? textLeftOut(value) : "[value too large to report]");
    return encode(`[value cannot be reported${error instanceof UnsupportedError ? `: ${error.reason}` : ""}]`);
  }
}

type EncodedResult = [name: string, passed: boolean, error?: string, expected?: ArrayBufferLike, actual?: ArrayBufferLike];

/**
 * Results with their encoded size. Once the budget for detail is spent, later results keep their
 * outcome and a shorter name and error, and a final failed result says so. That result also covers
 * any that no longer fit in the budget for shortened results.
 */
function* encodeResults(results: AssertionResult[]): Generator<{ result: EncodedResult; size: number }> {
  // The part held back is for the final result and the framing of the messages.
  const detailed = createMeter("Assertion results", MAX_TRANSPORT_BYTES - BRIEF_BUDGET_BYTES - TRANSPORT_CHUNK_BYTES);
  const brief = createMeter("Shortened assertion results", BRIEF_BUDGET_BYTES);
  const work = new Work();
  const encode = ({ name, passed, error }: AssertionResult, limit: number, ...values: (ArrayBufferLike | undefined)[]) => {
    const text = error === undefined ? undefined : boundedText(asText(error), limit);
    const result = [boundedText(asText(name), limit), Boolean(passed), text, values[0], values[1]] as EncodedResult;
    return { result, size: new Pieces(result, MAX_FRAME_BYTES).size };
  };
  const fits = (meter: Meter, size: number): boolean => {
    try {
      meter.reserve(size);
    } catch {
      return false;
    }
    meter.spend(size);
    return true;
  };

  let shortened = false;
  for (const result of results) {
    if (!shortened) {
      const full = encode(result, MAX_TEXT_CHARS, encodeDiagnostic(result.expected, work), encodeDiagnostic(result.actual, work));
      if (fits(detailed, full.size)) {
        yield full;
        continue;
      }
      shortened = true;
    }
    const short = encode(result, BRIEF_TEXT_CHARS);
    if (!fits(brief, short.size)) break;
    yield short;
  }
  if (shortened) {
    const error = "Assertion results exceeded the transport limit and were shortened";
    yield encode({ name: "assertion results", passed: false, error }, BRIEF_TEXT_CHARS);
  }
}

/**
 * Encodes the results of a test script into messages. As with cookies, the bytes that are measured
 * are the bytes to send. This is only the codec: the runner does not call it yet.
 */
export function* assertionFrames(results: AssertionResult[]): Generator<Uint8Array> {
  const limit = MAX_FRAME_BYTES - LIST_OVERHEAD_BYTES;
  let frame: EncodedResult[] = [];
  let used = 0;
  for (const { result, size } of encodeResults(results)) {
    if (used + size > limit) {
      yield new Pieces(frame, MAX_FRAME_BYTES).join();
      frame = [];
      used = 0;
    }
    frame.push(result);
    used += size;
  }
  if (frame.length) yield new Pieces(frame, MAX_FRAME_BYTES).join();
}

export function decodeAssertionFrame(bytes: Uint8Array): AssertionResult[] {
  if (bytes.byteLength > MAX_FRAME_BYTES) throw new RangeError("Assertion results exceed the script transport chunk limit");
  const frame = decode(bytes);
  if (!Array.isArray(frame)) throw notValid();
  // A repeated reference to one buffer would otherwise be decoded again each time.
  let left = bytes.byteLength;
  const value = (key: "expected" | "actual", buffer: unknown) => {
    if (buffer === undefined) return {};
    if (!types.isArrayBuffer(buffer) || buffer.byteLength > MAX_DIAGNOSTIC_BYTES || (left -= buffer.byteLength) < 0) throw notValid();
    return { [key]: decode(new Uint8Array(buffer)) };
  };
  const isText = (text: unknown): text is string => typeof text === "string" && text.length <= MAX_TEXT_CHARS;
  return frame.map((result) => {
    if (!Array.isArray(result) || result.length !== 5) throw notValid();
    const [name, passed, error, expected, actual] = result;
    if (!isText(name) || typeof passed !== "boolean" || (error !== undefined && !isText(error))) throw notValid();
    return { name, passed, ...value("expected", expected), ...value("actual", actual), ...(error !== undefined && { error }) };
  });
}
