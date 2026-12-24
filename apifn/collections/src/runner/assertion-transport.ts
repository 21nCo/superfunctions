import { types } from "node:util";
import { DefaultSerializer } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES, type Meter } from "./response-transport.js";

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 16 * 1024;
const BRIEF_TEXT_CHARS = 2_000;
const MINIMAL_TEXT_CHARS = 100;
const BRIEF_BUDGET_BYTES = 1024 * 1024;
/** Objects that may turn out not to be sent before the remaining ones are left out unseen. */
const MAX_UNSENT_OBJECTS = 32;
const MAX_DEPTH = 128;
const MAX_BIGINT_BITS = 8 * 1024;
/** Structured-clone framing around one byte array inside a message. */
const ASSERTION_OVERHEAD_BYTES = 16;
/** Structured-clone framing around the message itself. */
const FRAME_OVERHEAD_BYTES = 64;
const MAX_FRAME_BYTES = TRANSPORT_CHUNK_BYTES - FRAME_OVERHEAD_BYTES;
const TOO_LARGE = "[value too large to report]";
const NOT_REPORTABLE = "[value cannot be reported]";
const CLASS_INSTANCE = "[value cannot be reported: class instance]";
const NOT_EXAMINED = "[value left out after too many that could not be reported]";
const NOT_TEXT = "[not text]";
/** Values up to this size are kept when a result has to be shortened. Every description above is smaller. */
const SMALL_VALUE_BYTES = 100;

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

export function boundedDiagnostic(text: string, limit = MAX_TEXT_CHARS): string {
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

class FrameTooLargeError extends RangeError {}

class ClassInstanceError extends TypeError {}

const tooLarge = () => new FrameTooLargeError("Value exceeds the script transport chunk limit");
const unsupported = () => new TypeError("Value cannot be sent to or from a script");
const notValid = () => new TypeError("Script transport frame is not valid");

const enum Tag {
  Undefined, Null, True, False, Integer, Double, Latin1, Utf16, BigInt, NegativeBigInt,
  Reference, Date, Buffer, View, Map, Set, Array, Object,
}

const VIEW_TYPES = [
  "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
];

/** What the results of one list share about values that were examined and not sent. */
class Unsent {
  /** Such objects use up no budget, so the work for them is limited by their number. */
  objects = 0;
  /** Objects with too many properties for any frame. Listing them again each time could take long. */
  readonly long = new Set<object>();
}

/**
 * One value as the pieces that will be written, with their exact size. No content is copied before
 * the whole value is known to fit. `v8.serialize` cannot do this: its size depends on how the engine
 * stores numbers, and it drops the buffer behind a view.
 *
 * Only plain data is accepted: primitives, plain objects, arrays without gaps, Maps, Sets, dates,
 * buffers and views. Anything that would arrive incomplete is refused: an instance of a class, a
 * hidden or symbol property, a getter, an array with gaps or named properties, a resizable buffer.
 * One case cannot be recognised: an instance of a class written in JavaScript, such as Headers,
 * whose prototype was replaced by that of a plain object.
 */
class Pieces {
  size = 0;
  private readonly pieces: (number | Uint8Array | [text: string, encoding: BufferEncoding])[] = [];
  private readonly ids = new Map<object, number>();
  private nextId = 0;

  /** `visibleOnly` takes the bytes a view shows instead of the whole buffer behind it. */
  constructor(value: unknown, private readonly limit: number, private readonly visibleOnly = false, private readonly unsent = new Unsent()) {
    this.add(value, 0);
    // The platform's serializer knows the real type of every object, whatever its prototype. It
    // sees a small value without getters or proxies, so it runs no script code.
    new PlatformCheck().writeValue(value);
  }

  writeTo(out: Buffer, at: number): number {
    for (const piece of this.pieces) {
      if (typeof piece === "number") out[at++] = piece;
      else if (piece instanceof Uint8Array) {
        out.set(piece, at);
        at += piece.byteLength;
      } else at += out.write(piece[0], at, piece[1]);
    }
    return at;
  }

  private take(bytes: number): void {
    this.size += bytes;
    if (this.size > this.limit) throw tooLarge();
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
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(value);
    this.pieces.push(bytes);
  }

  private text(text: string): void {
    // The length check comes first so that only text within the limit is scanned.
    if (text.length > this.limit - this.size) throw tooLarge();
    const wide = /[^\u0000-\u00ff]/.test(text);
    this.byte(wide ? Tag.Utf16 : Tag.Latin1);
    this.count(text.length);
    this.take(wide ? text.length * 2 : text.length);
    this.pieces.push([text, wide ? "utf16le" : "latin1"]);
  }

  private bigint(value: bigint): void {
    if (BigInt.asIntN(MAX_BIGINT_BITS, value) !== value) throw tooLarge();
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
    this.count(this.visibleOnly ? 0 : offset);
    this.count(length);
    if (this.visibleOnly) {
      this.bytes(buffer, offset, length);
      this.nextId++;
    } else {
      this.add(buffer, depth + 1);
    }
    this.requireKeys(view, typed ? typedArrayLength.call(view) : 0);
  }

  /** Lists all own properties, also the hidden ones. */
  private keys(object: object): PropertyKey[] {
    if (this.unsent.long.has(object)) throw tooLarge();
    const keys = Reflect.ownKeys(object);
    if (keys.length <= this.limit) return keys;
    this.unsent.long.add(object);
    throw tooLarge();
  }

  /** Refuses an object with properties besides its content, or an array with gaps. */
  private requireKeys(object: object, count: number): void {
    if (this.keys(object).length !== count) throw unsupported();
  }

  private object(object: object, depth: number): void {
    if (!isPlain(object)) throw new ClassInstanceError("An instance of a class cannot be sent to or from a script");
    if (hasHiddenType(object)) throw unsupported();
    const keys = this.keys(object);
    this.byte(Tag.Object);
    this.count(keys.length);
    for (const key of keys) {
      if (typeof key !== "string") throw unsupported();
      this.text(key);
      this.add(ownValue(object, key), depth + 1);
    }
  }

  private add(value: unknown, depth: number): void {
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
    if (depth > MAX_DEPTH || types.isProxy(value)) throw unsupported();
    this.ids.set(value, this.nextId++);

    if (types.isArrayBufferView(value)) return this.view(value, depth);
    if (Array.isArray(value)) {
      const { length } = value;
      // Every item takes at least a byte, so a longer array is refused before it is looked at.
      if (length > this.limit - this.size) throw tooLarge();
      this.requireKeys(value, length + 1);
      this.byte(Tag.Array);
      this.count(length);
      for (let index = 0; index < length; index++) this.add(ownValue(value, index), depth + 1);
      return;
    }
    const isMap = types.isMap(value);
    if (!isMap && !types.isSet(value) && !types.isDate(value) && !types.isAnyArrayBuffer(value)) return this.object(value, depth);
    this.requireKeys(value, 0);
    if (types.isDate(value)) {
      this.byte(Tag.Date);
      return this.double(Date.prototype.getTime.call(value));
    }
    if (types.isAnyArrayBuffer(value)) {
      // A copy cannot stay shared or resizable.
      if (types.isSharedArrayBuffer(value) || arrayBufferResizable?.call(value)) throw unsupported();
      return this.bytes(value, 0, arrayBufferLength.call(value));
    }
    this.byte(isMap ? Tag.Map : Tag.Set);
    this.count((isMap ? mapSize : setSize).call(value));
    if (!isMap) for (const item of Set.prototype.values.call(value)) this.add(item, depth + 1);
    else for (const entry of Map.prototype.entries.call(value)) for (const item of entry) this.add(item, depth + 1);
  }
}

function ownValue(object: object, key: PropertyKey): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !("value" in descriptor)) throw unsupported();
  return descriptor.value;
}

/** Tells whether an object has no class, in any context. Scripts run in a context of their own. */
function isPlain(object: object): boolean {
  const prototype = Object.getPrototypeOf(object);
  if (prototype === null || prototype === Object.prototype) return true;
  if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
  const type = Reflect.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return typeof type === "function" && !types.isProxy(type) && Function.prototype.toString.call(type) === "function Object() { [native code] }";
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

/** Puts values one after another in a buffer of exactly their size, because posting a view sends its whole buffer. */
function join(values: Pieces[]): Uint8Array {
  const bytes = new Uint8Array(values.reduce((sum, { size }) => sum + size, 0));
  const out = Buffer.from(bytes.buffer);
  values.reduce((at, value) => value.writeTo(out, at), 0);
  return bytes;
}

/** Reads the given number of values, and refuses anything that `join` does not produce. */
function decode(bytes: Uint8Array, values: number): unknown[] {
  if (bytes.byteLength !== bytes.buffer.byteLength) throw notValid();
  const input = Buffer.from(bytes.buffer);
  let objects: object[] = [];
  let position = 0;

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
  const add = <T extends object>(object: T): T => {
    objects.push(object);
    return object;
  };

  function read(): unknown {
    const tag: Tag = byte();
    switch (tag) {
      case Tag.Undefined: return undefined;
      case Tag.Null: return null;
      case Tag.True: return true;
      case Tag.False: return false;
      case Tag.Integer: return count();
      case Tag.Double: return input.readDoubleLE(take(8));
      case Tag.Latin1: return chunk(count(), "latin1");
      case Tag.Utf16: return chunk(count() * 2, "utf16le");
      case Tag.BigInt: return BigInt(`0x${chunk(count(), "hex")}`);
      case Tag.NegativeBigInt: return -BigInt(`0x${chunk(count(), "hex")}`);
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
        const buffer = read();
        // Anything else, such as a number, would make a view of new memory of that size.
        if (!View || !Number.isInteger(length) || !types.isArrayBuffer(buffer)) throw notValid();
        return (objects[id] = new View(buffer, offset, length));
      }
      case Tag.Map: {
        const map = add(new Map());
        for (let left = count(); left > 0; left--) {
          const key = read();
          map.set(key, read());
        }
        return map;
      }
      case Tag.Set: {
        const set = add(new Set());
        for (let left = count(); left > 0; left--) set.add(read());
        return set;
      }
      case Tag.Array: {
        const array = add([] as unknown[]);
        for (let left = count(); left > 0; left--) array.push(read());
        return array;
      }
      case Tag.Object: {
        const object = add({});
        for (let left = count(); left > 0; left--) {
          const key = read();
          if (typeof key !== "string") throw notValid();
          // Defined rather than assigned, so that a "__proto__" key stays a property.
          Object.defineProperty(object, key, { value: read(), writable: true, enumerable: true, configurable: true });
        }
        return object;
      }
      default: return fail();
    }
  }
  const decoded = Array.from({ length: values }, () => {
    objects = [];
    return read();
  });
  if (position !== input.length) throw notValid();
  return decoded;
}

function fail(): never {
  throw notValid();
}

function cookieFrameTooLarge(): RangeError {
  return new RangeError("Cookie data exceeds the script transport chunk limit");
}

/** Encodes a script's cookie call or a caller's reply into the bytes that are both metered and sent. */
export function encodeCookieFrame(value: unknown, meter: Meter): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = join([new Pieces(value, MAX_FRAME_BYTES)]);
  } catch (error) {
    if (error instanceof FrameTooLargeError) throw cookieFrameTooLarge();
    throw new TypeError("Cookie data contains a value that cannot be sent to or from a script", { cause: error });
  }
  meter.spend(bytes.byteLength + FRAME_OVERHEAD_BYTES);
  return bytes;
}

export function decodeCookieFrame<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > MAX_FRAME_BYTES) throw cookieFrameTooLarge();
  return decode(bytes, 1)[0] as T;
}

/**
 * Scripts written in JavaScript can use any value where the types declare text. Converting an
 * object could run script code that never returns, so only an error's own message is read.
 */
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (types.isNativeError(value)) {
    const message = Reflect.getOwnPropertyDescriptor(value, "message")?.value;
    return typeof message === "string" ? message : NOT_TEXT;
  }
  if (typeof value === "function" || (typeof value === "object" && value !== null)) return NOT_TEXT;
  if (typeof value === "bigint" && BigInt.asIntN(MAX_BIGINT_BITS, value) !== value) return NOT_TEXT;
  try {
    return String(value);
  } catch {
    // The text of a symbol is longer than its description, which may already be the longest possible string.
    return NOT_TEXT;
  }
}

/** Describes why a value is not sent. */
function reasonFor(failure: unknown): string {
  if (failure instanceof FrameTooLargeError) return TOO_LARGE;
  return failure instanceof ClassInstanceError ? CLASS_INSTANCE : NOT_REPORTABLE;
}

/**
 * Encodes a result as its name, outcome and error text, then its two values, which share no objects.
 * It gives up detail only as far as needed to fit: large values, then error text, then both, then
 * the end of the name.
 */
function encodeAssertion(result: AssertionResult, brief: boolean, unsent: Unsent): Uint8Array {
  const limit = MAX_FRAME_BYTES - ASSERTION_OVERHEAD_BYTES;
  const name = asText(result.name);
  const error = result.error === undefined ? undefined : asText(result.error);
  const nothing = [new Pieces(undefined, limit), new Pieces(undefined, limit)];
  const header = (label: string, errorLength: number) =>
    new Pieces([label, Boolean(result.passed), errorLength && error !== undefined ? boundedDiagnostic(error, errorLength) : undefined], limit);
  if (brief) return join([header(boundedDiagnostic(name, BRIEF_TEXT_CHARS), BRIEF_TEXT_CHARS), ...nothing]);

  const isObject = (value: unknown) => typeof value === "object" && value !== null;
  const attempt = (label: string, errorLength: number, detail: Pieces[]): Uint8Array | undefined => {
    try {
      const all = [header(label, errorLength), ...detail];
      return all.reduce((sum, { size }) => sum + size, 0) <= limit ? join(all) : undefined;
    } catch (failure) {
      if (failure instanceof FrameTooLargeError) return undefined;
      throw failure;
    }
  };

  const values = [result.expected, result.actual].map((value) => {
    if (isObject(value) && unsent.objects >= MAX_UNSENT_OBJECTS) return new Pieces(NOT_EXAMINED, limit);
    try {
      return new Pieces(value, MAX_DIAGNOSTIC_BYTES, true, unsent);
    } catch (failure) {
      if (isObject(value)) unsent.objects++;
      return new Pieces(reasonFor(failure), limit);
    }
  });
  const full = attempt(name, MAX_TEXT_CHARS, values);
  if (full) return full;

  const small = values.map((value) => {
    if (value.size <= SMALL_VALUE_BYTES) return value;
    unsent.objects++;
    return new Pieces(TOO_LARGE, limit);
  });
  for (const errorLength of [MAX_TEXT_CHARS, BRIEF_TEXT_CHARS, MINIMAL_TEXT_CHARS, 1]) {
    const bytes = attempt(name, errorLength, small);
    if (bytes) return bytes;
  }
  return attempt(name, 0, nothing) ?? join([header(boundedDiagnostic(name), BRIEF_TEXT_CHARS), ...small]);
}

/**
 * Encodes each result within the transport limit. Once the detail budget is spent,
 * later results keep their outcome and a shortened name and message, and a final failed result
 * says so. That result also covers any that no longer fit in the shortened budget.
 */
function* encodeAssertions(results: AssertionResult[]): Generator<Uint8Array> {
  const detailed = createMeter("Assertion results", MAX_TRANSPORT_BYTES - BRIEF_BUDGET_BYTES - TRANSPORT_CHUNK_BYTES);
  const brief = createMeter("Shortened assertion results", BRIEF_BUDGET_BYTES);
  const fits = (meter: Meter, bytes: Uint8Array): boolean => {
    try {
      meter.spend(bytes.byteLength + ASSERTION_OVERHEAD_BYTES);
      return true;
    } catch {
      return false;
    }
  };
  const unsent = new Unsent();
  let shortened = false;
  for (const result of results) {
    if (!shortened) {
      const bytes = encodeAssertion(result, false, unsent);
      if (fits(detailed, bytes)) {
        yield bytes;
        continue;
      }
      shortened = true;
    }
    const bytes = encodeAssertion(result, true, unsent);
    if (!fits(brief, bytes)) break;
    yield bytes;
  }
  if (shortened) {
    const error = "Assertion results exceeded the transport limit and were shortened";
    yield encodeAssertion({ name: "assertion results", passed: false, error }, true, unsent);
  }
}

/**
 * Groups encoded results into messages. Each message is to carry these bytes rather than
 * the values, so that the metered size is the size sent, whatever buffers the values refer
 * to. This is only the codec: the runner does not call it yet, and the script worker sends
 * no assertion messages until test scripts move there in a later change.
 */
export function* assertionFrames(results: AssertionResult[]): Generator<Uint8Array[]> {
  let frame: Uint8Array[] = [];
  let used = 0;
  for (const bytes of encodeAssertions(results)) {
    const size = bytes.byteLength + ASSERTION_OVERHEAD_BYTES;
    if (frame.length && used + size > MAX_FRAME_BYTES) {
      yield frame;
      frame = [];
      used = 0;
    }
    frame.push(bytes);
    used += size;
  }
  if (frame.length) yield frame;
}

export function decodeAssertionFrame(frame: Uint8Array[]): AssertionResult[] {
  const results: AssertionResult[] = [];
  let size = 0;
  for (const bytes of frame) {
    if (!types.isUint8Array(bytes)) throw notValid();
    size += bytes.byteLength + ASSERTION_OVERHEAD_BYTES;
    if (size > MAX_FRAME_BYTES) throw new RangeError("Assertion results exceed the script transport chunk limit");
    const [header, expected, actual] = decode(bytes, 3);
    if (!Array.isArray(header) || header.length !== 3) throw notValid();
    const [name, passed, error] = header;
    if (typeof name !== "string" || typeof passed !== "boolean" || (error !== undefined && typeof error !== "string")) throw notValid();
    results.push({
      name, passed,
      ...(expected !== undefined && { expected }), ...(actual !== undefined && { actual }), ...(error !== undefined && { error }),
    });
  }
  return results;
}
