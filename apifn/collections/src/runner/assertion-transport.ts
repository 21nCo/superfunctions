import { types } from "node:util";
import { DefaultSerializer } from "node:v8";
import type { AssertionResult } from "../types.js";
import { createMeter, MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES, type Meter } from "./response-transport.js";

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 16 * 1024;
const BRIEF_TEXT_CHARS = 2_000;
const MINIMAL_TEXT_CHARS = 100;
const BRIEF_BUDGET_BYTES = 1024 * 1024;
/** Most bytes of values that are measured for one list of results and then not sent. */
const UNSENT_BUDGET_BYTES = 1024 * 1024;
const MAX_DEPTH = 128;
/** Structured-clone framing around one byte array inside a message. */
const ASSERTION_OVERHEAD_BYTES = 16;
/** Structured-clone framing around the message itself. */
const FRAME_OVERHEAD_BYTES = 64;
const MAX_FRAME_BYTES = TRANSPORT_CHUNK_BYTES - FRAME_OVERHEAD_BYTES;
const TOO_LARGE = "[value too large to report]";
const NOT_REPORTABLE = "[value cannot be reported]";
const NOT_TEXT = "[not text]";
/** Longest BigInt used as text, because converting a huge one takes long. */
const MAX_TEXT_BIGINT_BITS = 1024;

// Read sizes through the built-in getters: a script can shadow the properties.
const getter = (prototype: object, key: PropertyKey) => Object.getOwnPropertyDescriptor(prototype, key)?.get;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = getter(typedArrayPrototype, Symbol.toStringTag)!;
const typedArrayLength = getter(typedArrayPrototype, "length")!;
const typedArray = viewGetters(typedArrayPrototype);
const dataView = viewGetters(DataView.prototype);
const arrayBufferLength = getter(ArrayBuffer.prototype, "byteLength")!;
const isEnumerable = Object.prototype.propertyIsEnumerable;
const arrayBufferResizable = getter(ArrayBuffer.prototype, "resizable");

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

function tooLarge(): FrameTooLargeError {
  return new FrameTooLargeError("Value exceeds the script transport chunk limit");
}

const enum Tag {
  Undefined, Null, True, False, Integer, Double, Latin1, Utf16, BigInt, NegativeBigInt,
  Reference, Date, Buffer, View, Map, Set, Array, KeyedArray, Object,
}

const VIEW_TYPES = [
  "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
];

/** The properties of one object. Keys are listed once, and each value is read once, when it is first needed. */
class Entries {
  readonly keys: string[];
  private readonly values: unknown[] = [];

  constructor(private readonly object: object) {
    this.keys = Object.keys(object);
  }

  /** Every pass reads the values in order, so a value is either known already or the next one. */
  value(index: number): unknown {
    if (index === this.values.length) this.values.push(ownValue(this.object, this.keys[index]));
    return this.values[index];
  }
}

/**
 * What the results of one list share about work that no sent byte pays for: measuring values that
 * are then not sent, and listing the properties of objects that take few bytes. The budget for sent
 * bytes does not cover it, so this limits how much of it the results can cause together.
 */
class Unsent {
  /** Why an object cannot be sent. Whatever contains it cannot be sent either. */
  readonly reasons = new Map<object, string>();
  /** Whether what inherits from a prototype is unsupported. */
  readonly prototypes = new Map<object, boolean>();
  private left = UNSENT_BUDGET_BYTES;

  /** Most bytes the next object may take. It shrinks as work is wasted, so small objects are still reported for long. */
  get limit(): number {
    return Math.min(MAX_DIAGNOSTIC_BYTES, Math.floor(this.left / 16));
  }

  waste(bytes: number): void {
    this.left = Math.max(0, this.left - bytes);
  }
}

/** An array longer than this stores only its items, so its empty places take no time to list. */
const MAX_STORED_PLACES = 2 ** 25;
const PLACES_PER_PROPERTY = 64;

/** What is already known about the objects of one frame or result, so that no pass enumerates them again. */
class Capture {
  private readonly entries = new Map<object, Entries>();
  /** Bytes of the objects that were measured and can be sent. */
  measured = 0;
  /** Properties listed so far. The empty places of an array count too, but take far less time each. */
  listed = 0;

  constructor(readonly unsent = new Unsent()) {}

  has(object: object): boolean {
    return this.entries.has(object);
  }

  of(object: object): Entries {
    let entries = this.entries.get(object);
    if (!entries) {
      this.entries.set(object, (entries = new Entries(object)));
      this.listed += entries.keys.length;
      if (Array.isArray(object)) this.listed += Math.floor(Math.min(object.length, MAX_STORED_PLACES) / PLACES_PER_PROPERTY);
    }
    return entries;
  }

  /** Refuses a built-in object with properties besides its content, because they would be lost. */
  refuseProperties(object: object, content = 0): void {
    const { length } = Object.keys(object);
    this.listed += length;
    if (length !== content) throw unsupported();
  }
}

/**
 * Writes one value, or only measures it when there is no buffer to write to. Measuring
 * takes the same steps as writing, so the measured size is exact and an oversized value
 * is refused before anything is copied. `v8.serialize` cannot do this: its size depends
 * on how the engine stores numbers, and it drops the buffer behind a view.
 */
class FrameWriter {
  size = 0;
  private readonly ids = new Map<object, number>();
  private nextId = 0;

  /** `visibleOnly` writes the bytes a view shows instead of the whole buffer behind it. */
  constructor(
    private readonly limit: number,
    private readonly visibleOnly: boolean,
    private readonly capture: Capture,
    private readonly out?: Buffer,
  ) {}

  private take(bytes: number): number {
    const start = this.size;
    this.size += bytes;
    if (this.size > this.limit) throw tooLarge();
    return start;
  }

  private byte(value: number): void {
    const at = this.take(1);
    if (this.out) this.out[at] = value;
  }

  private count(value: number): void {
    for (; value > 127; value = Math.floor(value / 128)) this.byte((value % 128) + 128);
    this.byte(value);
  }

  private double(value: number): void {
    const at = this.take(8);
    this.out?.writeDoubleLE(value, at);
  }

  private text(text: string): void {
    // The length check comes first so that only text within the limit is scanned.
    if (text.length > this.limit - this.size) this.take(text.length);
    const wide = /[^\u0000-\u00ff]/.test(text);
    this.byte(wide ? Tag.Utf16 : Tag.Latin1);
    this.count(text.length);
    const at = this.take(wide ? text.length * 2 : text.length);
    this.out?.write(text, at, wide ? "utf16le" : "latin1");
  }

  private bigint(value: bigint): void {
    // Checked before the conversion to text, which is slow for a huge number. One byte is for the
    // kind of number, and one to three are for its length.
    const room = this.limit - this.size;
    const largest = Math.max(0, Math.min(room - 2, 127), Math.min(room - 3, 2 ** 14 - 1), room - 4);
    if (BigInt.asIntN(largest * 8 + 1, value) !== value) this.take(room + 1);
    const digits = (value < 0n ? -value : value).toString(16);
    const hex = digits.length % 2 ? `0${digits}` : digits;
    this.byte(value < 0n ? Tag.NegativeBigInt : Tag.BigInt);
    this.count(hex.length / 2);
    const at = this.take(hex.length / 2);
    this.out?.write(hex, at, "hex");
  }

  private bytes(buffer: ArrayBufferLike, offset: number, length: number): void {
    // Made even when only measuring, because this is what fails for a detached buffer.
    const content = new Uint8Array(buffer, offset, length);
    this.byte(Tag.Buffer);
    this.count(length);
    const at = this.take(length);
    this.out?.set(content, at);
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
      this.write(buffer, depth + 1);
    }
    if (!this.out) this.capture.refuseProperties(view, typed ? typedArrayLength.call(view) : 0);
  }

  private array(array: unknown[], depth: number): void {
    const { length } = array;
    // Refuse a long array without holes before listing its keys.
    const room = this.limit - this.size;
    if (length > room && !this.capture.has(array)) {
      let index = 0;
      while (index <= room && isEnumerable.call(array, index)) index++;
      if (index > room) this.take(index);
    }
    const entries = this.capture.of(array);
    const { keys } = entries;
    this.refuseLongList(array, keys);
    // Index keys come first, so this holds only for an array with every item and nothing else.
    const dense = keys.length === length && (length === 0 || keys[length - 1] === String(length - 1));
    this.byte(dense ? Tag.Array : Tag.KeyedArray);
    this.count(length);
    if (dense) for (let index = 0; index < length; index++) this.write(entries.value(index), depth + 1);
    else this.properties(entries, depth);
  }

  /** Remembers an object that has too many properties for any frame, because listing them again could take long. */
  private refuseLongList(object: object, keys: string[]): void {
    if (keys.length <= this.limit) return;
    this.capture.unsent.reasons.set(object, TOO_LARGE);
    throw tooLarge();
  }

  private properties(entries: Entries, depth: number): void {
    this.count(entries.keys.length);
    for (const [index, key] of entries.keys.entries()) {
      this.text(key);
      this.write(entries.value(index), depth + 1);
    }
  }

  /** Writes a value without invoking its getters. */
  write(value: unknown, depth = 0): void {
    if (value === undefined) return this.byte(Tag.Undefined);
    if (value === null) return this.byte(Tag.Null);
    if (typeof value === "boolean") return this.byte(value ? Tag.True : Tag.False);
    if (typeof value === "string") return this.text(value);
    if (typeof value === "bigint") return this.bigint(value);
    if (typeof value === "number") {
      if (Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)) {
        this.byte(Tag.Integer);
        return this.count(value);
      }
      this.byte(Tag.Double);
      return this.double(value);
    }
    if (typeof value !== "object") throw unsupported();
    const id = this.ids.get(value);
    if (id !== undefined) {
      this.byte(Tag.Reference);
      return this.count(id);
    }
    if (depth > MAX_DEPTH || types.isProxy(value)) throw unsupported();
    const reason = this.capture.unsent.reasons.get(value);
    if (reason !== undefined) throw reason === TOO_LARGE ? tooLarge() : unsupported();
    this.ids.set(value, this.nextId++);

    if (types.isArrayBufferView(value)) return this.view(value, depth);
    const isContent = types.isAnyArrayBuffer(value) || types.isMap(value) || types.isSet(value) || types.isDate(value);
    if (isContent && !this.out) this.capture.refuseProperties(value);
    if (types.isAnyArrayBuffer(value)) {
      // A copy cannot stay shared or resizable. For a diagnostic only the content matters.
      if (types.isSharedArrayBuffer(value) || (!this.visibleOnly && arrayBufferResizable?.call(value))) throw unsupported();
      return this.bytes(value, 0, arrayBufferLength.call(value));
    }
    if (types.isMap(value)) {
      this.byte(Tag.Map);
      this.count(sizeOf(Map.prototype, value));
      for (const [key, item] of Map.prototype.entries.call(value)) {
        this.write(key, depth + 1);
        this.write(item, depth + 1);
      }
      return;
    }
    if (types.isSet(value)) {
      this.byte(Tag.Set);
      this.count(sizeOf(Set.prototype, value));
      for (const item of Set.prototype.values.call(value)) this.write(item, depth + 1);
      return;
    }
    if (types.isDate(value)) {
      this.byte(Tag.Date);
      return this.double(Date.prototype.getTime.call(value));
    }
    if (types.isRegExp(value) || types.isNativeError(value) || types.isBoxedPrimitive(value)) throw unsupported();
    if (Array.isArray(value)) return this.array(value, depth);
    // An object that was captured earlier has already passed this check.
    if (!this.capture.has(value) && (inheritsUnsupported(value, this.capture.unsent.prototypes) || hasUnsupportedType(value))) throw unsupported();
    const entries = this.capture.of(value);
    this.refuseLongList(value, entries.keys);
    this.byte(Tag.Object);
    this.properties(entries, depth);
  }
}

const WasmModule = (globalThis as Record<string, any>).WebAssembly.Module;
/** Classes written in JavaScript, or accepted by the platform, whose content would be lost. */
const UNSUPPORTED_PROTOTYPES = new Set<object>([URL, URLSearchParams, Blob, WasmModule].map((type) => type.prototype));

/**
 * Built-in classes whose own instances are recognised by type, whatever their prototype. An object
 * that only inherits from one of these is an ordinary object.
 */
const RECOGNISED_CLASSES = new Set([
  "Object", "Function", "Array", "Map", "Set", "Date", "RegExp", "Boolean", "Number", "String", "Symbol", "BigInt",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SuppressedError", "SyntaxError", "TypeError", "URIError",
  "Promise", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry", "ArrayBuffer", "SharedArrayBuffer", "TypedArray", ...VIEW_TYPES,
]);

/**
 * The platform's other global classes, such as Headers and Event, by name. Most are written in
 * JavaScript, so nothing but their identity tells them from a script's own classes. Properties that
 * a program adds to the global object are enumerable, unlike these. Some are getters that load the
 * class, so each is read only when an object's class has its name.
 */
const PLATFORM_CLASSES = new Map(
  Object.entries(Object.getOwnPropertyDescriptors(globalThis))
    .filter(([name, { enumerable }]) => /^[A-Z]/.test(name) && !enumerable && !RECOGNISED_CLASSES.has(name)),
);

function isPlatformClass(value: unknown): boolean {
  if (typeof value !== "function" || types.isProxy(value)) return false;
  const name = Reflect.getOwnPropertyDescriptor(value, "name")?.value;
  if (name === undefined) return false;
  const known = PLATFORM_CLASSES.get(name);
  if (!known) return false;
  if (!known.get) return known.value === value;
  // Loading a class also stores it in the global object, so whatever the program has there is put back.
  const current = Reflect.getOwnPropertyDescriptor(globalThis, name);
  const type = known.get.call(globalThis);
  if (current) Object.defineProperty(globalThis, name, current);
  else Reflect.deleteProperty(globalThis, name);
  return type === value;
}

/** The source text of a built-in function, which a script cannot imitate, or undefined for any other value. */
function builtInSource(value: unknown): string | undefined {
  if (typeof value !== "function" || types.isProxy(value)) return undefined;
  const source = Function.prototype.toString.call(value);
  return source.endsWith("{ [native code] }") ? source : undefined;
}

/**
 * Tells whether an object inherits from a built-in class or iterator that cannot be sent, in any
 * context. An instance of a class written in JavaScript, whether a script's own or the platform's,
 * cannot be told from a plain object once its prototype is replaced. This function reads only
 * prototypes, and stops at a proxy because going on would run script code. `known` keeps the
 * answers, so that a long chain of prototypes is followed once and not for every object.
 */
function inheritsUnsupported(value: object, known: Map<object, boolean>): boolean {
  const followed: object[] = [];
  let answer: boolean | undefined;
  for (let prototype = Object.getPrototypeOf(value); prototype; prototype = Object.getPrototypeOf(prototype)) {
    answer = known.get(prototype);
    if (answer === undefined) {
      followed.push(prototype);
      if (isUnsupportedPrototype(prototype)) answer = true;
    }
    if (answer !== undefined) break;
  }
  for (const prototype of followed) known.set(prototype, answer ?? false);
  return answer ?? false;
}

function isUnsupportedPrototype(prototype: object): boolean {
  if (types.isProxy(prototype) || UNSUPPORTED_PROTOTYPES.has(prototype)) return true;
  if (prototype === Object.prototype) return false;
  const own = (key: PropertyKey) => Reflect.getOwnPropertyDescriptor(prototype, key)?.value;
  const constructor = own("constructor");
  if (isPlatformClass(constructor)) return true;
  // A bound function has no name here, and is not a class.
  const type = builtInSource(constructor)?.match(/^function (\w+)\(/)?.[1];
  if (type) return !RECOGNISED_CLASSES.has(type);
  // Built-in iterators have no class. Borrowed array, Map and Set iterators have other names.
  return builtInSource(own(Symbol.iterator))?.startsWith("function [Symbol.iterator](") ?? false;
}

const TYPE_TESTS = [
  types.isPromise, types.isWeakMap, types.isWeakSet, types.isGeneratorObject, types.isMapIterator, types.isSetIterator,
  types.isArgumentsObject, types.isModuleNamespaceObject, types.isExternal,
];
const derefWeakRef = WeakRef.prototype.deref;
const unregister = FinalizationRegistry.prototype.unregister;
const UNUSED_TOKEN = {};
// These take the same time for an address or a query of any length. Reading its text would not.
const urlProtocol = getter(URL.prototype, "protocol")!;
const parametersSize = getter(URLSearchParams.prototype, "size")!;
/** Where a Blob or a File keeps its state. Reading a value there could run a getter that a script put in its place. */
const BLOB_STATE = Object.getOwnPropertySymbols(new Blob([]));
const moduleSections: (module: unknown, name: unknown) => unknown = WasmModule.customSections;
/** Throws itself when it is turned into text. */
const SECTION_NAME = { [Symbol.toPrimitive]() { throw SECTION_NAME; } };

/** Recognises unsupported objects by what they are, so that replacing the prototype does not hide them. */
function hasUnsupportedType(value: object): boolean {
  return TYPE_TESTS.some((test) => test(value)) || withoutStackTraces(() =>
    // These have no type test, but their methods throw for any other object and change nothing here.
    succeeds(() => derefWeakRef.call(value as WeakRef<object>)) ||
    succeeds(() => unregister.call(value as FinalizationRegistry<unknown>, UNUSED_TOKEN)) ||
    // The platform accepts these four, so its own check does not find them either.
    succeeds(() => urlProtocol.call(value)) ||
    succeeds(() => parametersSize.call(value)) ||
    BLOB_STATE.some((key) => Reflect.getOwnPropertyDescriptor(value, key)) ||
    isWasmModule(value),
  );
}

/** The platform reads the section name only after it has accepted the module, so no section is ever looked up. */
function isWasmModule(value: object): boolean {
  try {
    moduleSections(value, SECTION_NAME);
  } catch (error) {
    return error === SECTION_NAME;
  }
  return false;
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

function succeeds(run: () => unknown): boolean {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

/**
 * The platform's own serializer knows the real type of every object, so it refuses the built-in
 * objects that have no type test, such as iterators and number formats, whatever their prototype.
 */
class PlatformCheck extends DefaultSerializer {
  /** Skips views, so that no buffer behind one is copied. */
  _writeHostObject(object: object): void {
    if (!types.isArrayBufferView(object)) throw unsupported();
  }
}

/**
 * Refuses the unsupported objects that measuring does not recognise, in a script's value and in a
 * caller's reply alike. It lists the properties of plain objects a second time, after measuring did.
 * Call it only on a value that was measured: that value is small and has no enumerable getters and
 * no proxies, so the second listing runs no script code.
 */
function checkRealTypes(value: unknown): void {
  new PlatformCheck().writeValue(value);
}

/** Returns the exact encoded size, or throws when the value is too large or unsupported. */
function measure(value: unknown, limit: number, visibleOnly: boolean, capture: Capture, depth = 0): number {
  const writer = new FrameWriter(limit, visibleOnly, capture);
  writer.write(value, depth);
  return writer.size;
}

function unsupported(): TypeError {
  return new TypeError("Value cannot be sent to or from a script");
}

function sizeOf(prototype: object, collection: object): number {
  return getter(prototype, "size")!.call(collection);
}

function ownValue(object: object, key: string): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !("value" in descriptor)) throw unsupported();
  return descriptor.value;
}

/**
 * Returns the bytes in a buffer of exactly their size, because posting a view sends its whole
 * buffer. `check` sees the value once it is measured and before anything is allocated.
 */
function encode(
  value: unknown, limit: number, visibleOnly: boolean, capture = new Capture(), depth = 0, check?: (value: unknown) => void,
): Uint8Array {
  const size = measure(value, limit, visibleOnly, capture, depth);
  check?.(value);
  const bytes = new Uint8Array(size);
  new FrameWriter(size, visibleOnly, capture, Buffer.from(bytes.buffer)).write(value, depth);
  return bytes;
}

function notValid(): TypeError {
  return new TypeError("Script transport frame is not valid");
}

function decode(bytes: Uint8Array): unknown {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const objects: object[] = [];
  let position = 0;

  const take = (length: number): number => {
    const start = position;
    position += length;
    if (position > input.length) throw new RangeError("Script transport frame is incomplete");
    return start;
  };
  const byte = () => input[take(1)];
  const count = (): number => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const next = byte();
      value += (next % 128) * scale;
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
  const properties = (object: object) => {
    for (let left = count(); left > 0; left--) {
      const key = read();
      if (typeof key !== "string") throw notValid();
      // Defined rather than assigned, so that a "__proto__" key stays a property.
      Object.defineProperty(object, key, { value: read(), writable: true, enumerable: true, configurable: true });
    }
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
      case Tag.Reference: {
        const object = objects[count()];
        if (!object) throw notValid();
        return object;
      }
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
        const length = count();
        const buffer = read();
        // Anything else, such as a number, would make a view of new memory of that size.
        if (!View || !types.isArrayBuffer(buffer)) throw notValid();
        return (objects[id] = new View(buffer, offset, length / (View.BYTES_PER_ELEMENT ?? 1)));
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
      case Tag.KeyedArray: {
        const array = add([] as unknown[]);
        const length = count();
        // Setting a far index first keeps storage sparse. Setting the length alone would allocate all of it.
        if (length > 0) {
          array[length - 1] = undefined;
          delete array[length - 1];
        }
        return properties(array);
      }
      case Tag.Object: return properties(add({}));
      default: throw notValid();
    }
  }
  const value = read();
  if (position !== input.length) throw notValid();
  return value;
}

function cookieFrameTooLarge(): RangeError {
  return new RangeError("Cookie data exceeds the script transport chunk limit");
}

/** Encodes a script's cookie call or a caller's reply into the bytes that are both metered and sent. */
export function encodeCookieFrame(value: unknown, meter: Meter): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = encode(value, MAX_FRAME_BYTES, false, undefined, 0, checkRealTypes);
  } catch (error) {
    if (error instanceof FrameTooLargeError) throw cookieFrameTooLarge();
    throw new TypeError("Cookie data contains a value that cannot be sent to or from a script", { cause: error });
  }
  meter.spend(bytes.byteLength + FRAME_OVERHEAD_BYTES);
  return bytes;
}

export function decodeCookieFrame<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > MAX_FRAME_BYTES) throw cookieFrameTooLarge();
  return decode(bytes) as T;
}

/** Returns the value when it can be reported in full, and a short description otherwise. */
function reportable(value: unknown, capture: Capture): unknown {
  // Measuring a value that is not an object takes no time worth limiting.
  const object = typeof value === "object" && value !== null ? value : undefined;
  // Checked first, because even an object that takes no bytes has its properties listed.
  if (object && capture.unsent.limit === 0) return TOO_LARGE;
  const listedBefore = capture.listed;
  const writer = new FrameWriter(object ? capture.unsent.limit : MAX_DIAGNOSTIC_BYTES, true, capture);
  try {
    writer.write(value);
    checkRealTypes(value);
    if (object) {
      capture.measured += writer.size;
      // A property that is sent takes more than one byte, so this is only the listing that found nothing to send.
      capture.unsent.waste(Math.max(0, capture.listed - listedBefore - writer.size));
    }
    return value;
  } catch (error) {
    const reason = error instanceof FrameTooLargeError ? TOO_LARGE : NOT_REPORTABLE;
    if (object) {
      capture.unsent.reasons.set(object, reason);
      // The part that did not fit may be far larger than the work of finding that out.
      capture.unsent.waste(Math.max(capture.listed - listedBefore, Math.min(writer.size, MAX_DIAGNOSTIC_BYTES)));
    }
    return reason;
  }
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
  if (typeof value === "bigint" && BigInt.asIntN(MAX_TEXT_BIGINT_BITS, value) !== value) return NOT_TEXT;
  try {
    return String(value);
  } catch {
    // The text of a symbol is longer than its description, which may already be the longest possible string.
    return NOT_TEXT;
  }
}

/**
 * Encodes a result, giving up detail only as far as needed to fit: values, then error text,
 * then both, then the end of the name. A value that fails to encode is given up the same
 * way, so that one result never costs the others.
 */
function encodeAssertion(result: AssertionResult, brief: boolean, unsent?: Unsent): Uint8Array {
  const { expected, actual } = result;
  const passed = Boolean(result.passed);
  const name = asText(result.name);
  const error = result.error === undefined ? undefined : asText(result.error);
  let omitted = TOO_LARGE;
  const capture = new Capture(unsent);

  const outcome = (label: string): AssertionResult => ({ name: label, passed });
  const withError = (assertion: AssertionResult, limit: number): AssertionResult =>
    error === undefined ? assertion : { ...assertion, error: boundedDiagnostic(error, limit) };
  const withValues = (label: string, describe: (value: unknown) => unknown): AssertionResult => {
    const assertion = outcome(label);
    if (expected !== undefined) assertion.expected = describe(expected);
    if (actual !== undefined) assertion.actual = describe(actual);
    return assertion;
  };
  const omit = () => omitted;

  const attempts = brief
    ? [() => withError(outcome(boundedDiagnostic(name, BRIEF_TEXT_CHARS)), BRIEF_TEXT_CHARS)]
    : [
        () => withError(withValues(name, (value) => reportable(value, capture)), MAX_TEXT_CHARS),
        ...[MAX_TEXT_CHARS, BRIEF_TEXT_CHARS, MINIMAL_TEXT_CHARS, 1].map((limit) => () => withError(withValues(name, omit), limit)),
        () => outcome(name),
        () => withError(withValues(boundedDiagnostic(name), omit), BRIEF_TEXT_CHARS),
      ];
  const last = attempts.pop()!;
  // The result itself is one level above its values, which may already use the full depth.
  const attempt = (create: () => AssertionResult) => encode(create(), MAX_FRAME_BYTES - ASSERTION_OVERHEAD_BYTES, true, capture, -1);
  for (const create of attempts) {
    try {
      return attempt(create);
    } catch (failure) {
      if (!(failure instanceof FrameTooLargeError)) omitted = NOT_REPORTABLE;
      // The values were measured for the first attempt only, and are not sent after it.
      capture.unsent.waste(capture.measured);
      capture.measured = 0;
    }
  }
  return attempt(last);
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
    const bytes = encodeAssertion(result, true);
    if (!fits(brief, bytes)) break;
    yield bytes;
  }
  if (shortened) {
    const error = "Assertion results exceeded the transport limit and were shortened";
    yield encodeAssertion({ name: "assertion results", passed: false, error }, true);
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
  const size = frame.reduce((sum, bytes) => sum + bytes.byteLength + ASSERTION_OVERHEAD_BYTES, 0);
  if (size > MAX_FRAME_BYTES) throw new RangeError("Assertion results exceed the script transport chunk limit");
  return frame.map((bytes) => {
    const result = decode(bytes) as AssertionResult | null | undefined;
    if (typeof result?.name !== "string" || typeof result.passed !== "boolean") throw notValid();
    return result;
  });
}
