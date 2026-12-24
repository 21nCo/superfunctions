import { types } from "node:util";
import { DefaultSerializer } from "node:v8";
import { TRANSPORT_CHUNK_BYTES, type Meter } from "./response-transport.js";

const MAX_DEPTH = 128;
const MAX_BIGINT_BYTES = 1024;
const MAX_BIGINT = (1n << BigInt(MAX_BIGINT_BYTES * 8)) - 1n;
/** Structured-clone framing around the message itself. */
const FRAME_OVERHEAD_BYTES = 64;
const MAX_FRAME_BYTES = TRANSPORT_CHUNK_BYTES - FRAME_OVERHEAD_BYTES;
/** View items that may be listed for one value. Views of one buffer add almost nothing to its size. */
const MAX_LISTED_ITEMS = 8 * MAX_FRAME_BYTES;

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
const unsupported = (what = "This kind of value") => new TypeError(`${what} cannot be sent to or from a script`);
const extraOrMissing = () => unsupported("An array with gaps, or a built-in object with properties of its own,");
const notValid = () => new TypeError("Script transport frame is not valid");

/** The kinds from `Date` on are objects, which can be referred to and count as a level. */
const enum Tag {
  Undefined, Null, True, False, Integer, Double, Latin1, Utf16, BigInt, NegativeBigInt,
  Reference, Date, Buffer, View, Map, Set, Array, Object,
}

const VIEW_TYPES = [
  "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
];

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

  constructor(private readonly value: unknown, private readonly limit: number) {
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
    const wide = /[^\u0000-\u00ff]/.test(text);
    this.byte(wide ? Tag.Utf16 : Tag.Latin1);
    this.count(text.length);
    this.take(wide ? text.length * 2 : text.length);
    this.pieces.push([text, wide ? "utf16le" : "latin1"]);
  }

  private bigint(value: bigint): void {
    if (value > MAX_BIGINT || value < -MAX_BIGINT) throw unsupported("A BigInt of more than 8,192 bits");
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
    this.count(offset);
    this.count(length);
    this.add(buffer, depth + 1);
    const items = typed ? typedArrayLength.call(view) : 0;
    this.listedItems += items;
    if (this.listedItems > MAX_LISTED_ITEMS) throw unsupported("A value with this many overlapping views");
    this.requireKeys(view, items);
  }

  /** Refuses an object with properties besides its content, also hidden ones, or an array with gaps. */
  private requireKeys(object: object, count: number): void {
    if (Reflect.ownKeys(object).length !== count) throw extraOrMissing();
  }

  private object(object: object, depth: number): void {
    if (!isPlain(object)) throw unsupported("An instance of a class");
    if (hasHiddenType(object)) throw unsupported();
    const keys = Reflect.ownKeys(object);
    this.byte(Tag.Object);
    // The shortest property takes three bytes.
    this.pending += keys.length * 3;
    this.count(keys.length);
    for (const key of keys) {
      this.pending -= 3;
      if (typeof key !== "string") throw unsupported("A symbol property");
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
    if (depth > MAX_DEPTH) throw unsupported("A value nested this deeply");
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
    this.requireKeys(value, 0);
    if (types.isDate(value)) {
      this.byte(Tag.Date);
      return this.double(Date.prototype.getTime.call(value));
    }
    if (types.isAnyArrayBuffer(value)) {
      // A copy cannot stay shared or resizable.
      if (types.isSharedArrayBuffer(value) || arrayBufferResizable?.call(value)) throw unsupported("A shared or resizable buffer");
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
  if (!descriptor) throw extraOrMissing();
  if (!descriptor.enumerable || !("value" in descriptor)) throw unsupported("A hidden property or a getter");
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

/** Reads one value, and refuses bytes that do not hold exactly one within the limits of `Pieces`. */
function decode(bytes: Uint8Array): unknown {
  if (bytes.byteLength !== bytes.buffer.byteLength) throw notValid();
  const input = Buffer.from(bytes.buffer);
  const objects: object[] = [];
  let position = 0;
  let items = 0;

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
 * This is only the codec: the runner does not call it yet.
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
