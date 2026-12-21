import { types } from "node:util";

/**
 * Bounded transport for the object graph a test script can read and edit.
 *
 * The runner never builds a decoded copy of the response. It walks the live graph in
 * small slices and sends flat operations to the worker, which rebuilds the graph there.
 * The worker answers with only the operations that reproduce the script's own edits,
 * and the runner applies those to the live objects, so concurrent callers sharing one
 * response keep each other's changes.
 */

export const MAX_TRANSPORT_BYTES = 10 * 1024 * 1024;
export const TRANSPORT_CHUNK_BYTES = 256 * 1024;
/** Longest string, property name or BigInt sent in one operation; longer strings arrive as numbered pieces. */
export const TEXT_PIECE_CHARS = 64 * 1024;
/** Keep an inline value and the largest supported property name inside one message. */
const INLINE_TEXT_CHARS = 32 * 1024;
const MESSAGE_OVERHEAD_BYTES = 64;
/** Most properties, entries or array slots the runner visits before it yields and checks the deadline. */
const WORK_SLICE = 16_384;
const BIGINT_LIMIT = 1n << BigInt(TEXT_PIECE_CHARS * 4);
const NEGATIVE_BIGINT_LIMIT = -(BIGINT_LIMIT >> 4n);
/** Smallest serialized property: an empty name, its quotes and colon, and a one-byte value. */
const MIN_PROPERTY_BYTES = 4;
const urlHref = Object.getOwnPropertyDescriptor(URL.prototype, "href")!;
const { getTime, setTime } = Date.prototype;
const readTime = (date: object): number => getTime.call(date);
const readHref = (url: object): string => urlHref.get!.call(url);

type NodeKind = "object" | "bare" | "array" | "map" | "set" | "date" | "url";
export type TransportValue = string | number | boolean | bigint | null | undefined | { r: number } | { s: number };
type PropKey = string | number;
export type TransportOp =
  | ["n", number, NodeKind]
  | ["p", number, PropKey, TransportValue]
  | ["x", number, PropKey]
  | ["l", number, number]
  | ["g", number, number]
  | ["t", number, string]
  | ["u", number, TransportValue]
  | ["M" | "J", number, TransportValue, TransportValue]
  | ["X", number, TransportValue]
  | ["K", number, TransportValue]
  | ["a" | "A", number, TransportValue]
  | ["r", number, TransportValue]
  | ["d", number, number];

export type ResponseFeedMessage =
  | { kind: "ops"; ops: TransportOp[] }
  | { kind: "end"; roots: TransportValue[] };

interface Meter {
  readonly used: number;
  spend(bytes: number): void;
  /** Refuses up front when `bytes` more could not fit, without charging them. */
  reserve(bytes: number): void;
}

/** Roughly the compact JSON size of a value, so the limit tracks the size of the response. */
function weigh(value: unknown): number {
  switch (typeof value) {
    case "string": return Buffer.byteLength(value) + 3;
    case "number": case "boolean": return String(value).length + 1;
    case "bigint": return bigintHex(value).length + 1;
    default: return value === null ? 5 : 1;
  }
}

function bigintHex(value: bigint): string {
  if (value >= BIGINT_LIMIT || value <= NEGATIVE_BIGINT_LIMIT) {
    throw new RangeError(`A BigInt value exceeds ${TEXT_PIECE_CHARS} hexadecimal digits`);
  }
  return value.toString(16);
}

/** Property names travel inside one operation, so an oversized name is refused rather than split. */
function spendKey(meter: Meter, key: PropKey): void {
  if (typeof key === "number") return meter.spend(1);
  if (key.length > TEXT_PIECE_CHARS) throw new RangeError(`A property name exceeds ${TEXT_PIECE_CHARS} characters`);
  meter.spend(Buffer.byteLength(key) + 3);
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

/** Approximate structured-clone size of one operation, checked before it joins a message. */
function opBytes(op: TransportOp): number {
  let bytes = 16;
  for (const part of op) {
    if (typeof part === "string") bytes += part.length * 2;
    else if (typeof part === "bigint") bytes += part.toString(16).length / 2;
    else bytes += part !== null && typeof part === "object" ? 32 : 8;
  }
  if (bytes > TRANSPORT_CHUNK_BYTES - MESSAGE_OVERHEAD_BYTES) {
    throw new RangeError("An operation exceeds the script transport chunk limit");
  }
  return bytes;
}

/** Splits operations into messages with space for the message envelope. */
export function* chunkOps(ops: TransportOp[]): Generator<TransportOp[]> {
  let chunk: TransportOp[] = [];
  let bytes = MESSAGE_OVERHEAD_BYTES;
  for (const op of ops) {
    const size = opBytes(op);
    if (chunk.length && (bytes + size > TRANSPORT_CHUNK_BYTES || chunk.length >= WORK_SLICE)) {
      yield chunk;
      chunk = [];
      bytes = MESSAGE_OVERHEAD_BYTES;
    }
    chunk.push(op);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

/**
 * Undefined for values that cannot be carried (binary data, regular expressions, errors,
 * promises, proxies). Proxies are recognized first, so none of their traps run.
 */
function kindOf(value: object): NodeKind | undefined {
  if (
    types.isProxy(value) || types.isTypedArray(value) || types.isAnyArrayBuffer(value) || types.isDataView(value) ||
    types.isRegExp(value) || types.isNativeError(value) || types.isPromise(value) || types.isWeakMap(value) ||
    types.isWeakSet(value) || types.isBoxedPrimitive(value)
  ) {
    return undefined;
  }
  if (Array.isArray(value)) return "array";
  if (types.isMap(value)) return "map";
  if (types.isSet(value)) return "set";
  if (types.isDate(value)) return "date";
  if (value instanceof URL) return "url";
  return Object.getPrototypeOf(value) === null ? "bare" : "object";
}

function createNode(kind: NodeKind): object {
  switch (kind) {
    case "array": return [];
    case "map": return new Map();
    case "set": return new Set();
    case "date": return new Date(Number.NaN);
    case "url": return new URL("about:blank");
    case "bare": return Object.create(null);
    default: return {};
  }
}

const isIndex = (key: string) => /^(?:0|[1-9]\d{0,9})$/.test(key) && Number(key) < 2 ** 32 - 1;

/**
 * Own enumerable data properties; accessors are never invoked and inherited entries never
 * appear. Numbers in the output count visited slots that carry nothing (holes, accessors)
 * and the size of a key listing, so the caller can end its slice and check the deadline.
 *
 * Caller-owned objects are trusted for one native key enumeration. JavaScript exposes
 * no incremental own-key enumeration. The data we encode is still measured before
 * it joins a frame, and property reads after enumeration are split into bounded turns.
 * A sparse array's length is checked before its indices or keys are read.
 */
function* ownProps(node: object, kind: NodeKind, meter: Meter, callerOwned: boolean): Generator<[PropKey, unknown] | number> {
  let length = 0;
  if (kind === "array") {
    length = (node as unknown[]).length;
    meter.reserve(length);
    for (let index = 0; index < length; index += 1) {
      const descriptor = Reflect.getOwnPropertyDescriptor(node, index);
      if (descriptor && "value" in descriptor) yield [index, descriptor.value];
      else if (descriptor?.enumerable && !callerOwned) yield [index, UNSUPPORTED];
      else {
        meter.spend(1);
        yield 1;
      }
    }
  }
  const keys = Object.keys(node);
  yield keys.length;
  if (!callerOwned && kind !== "array") meter.reserve(keys.length * MIN_PROPERTY_BYTES);
  for (const key of keys) {
    if (kind === "array" && isIndex(key)) {
      yield 1;
      continue;
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(node, key);
    if (descriptor && ("value" in descriptor || !callerOwned)) {
      spendKey(meter, key);
      yield [key, "value" in descriptor ? descriptor.value : UNSUPPORTED];
    } else yield 1;
  }
}

/** Own enumerable data properties, listed at once. Used on the worker, whose heap and deadline bound the work. */
function* listedProps(node: object, kind: NodeKind): Generator<[PropKey, unknown]> {
  for (const key of Object.keys(node)) {
    if (kind === "array" && isIndex(key)) continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(node, key);
    if (descriptor) yield [key, "value" in descriptor ? descriptor.value : UNSUPPORTED];
  }
}

type Encode = (value: unknown, identity?: boolean) => TransportValue;

/** Every operation that rebuilds one node's current state; numbers count work that sent nothing. */
function* describeNode(
  id: number, node: object, kind: NodeKind, encode: Encode, meter: Meter, callerOwned = false,
): Generator<TransportOp | number> {
  if (kind === "date") yield ["d", id, readTime(node)];
  else if (kind === "url") yield ["u", id, encode(readHref(node))];
  else if (kind === "map") {
    for (const [key, value] of Map.prototype.entries.call(node)) {
      const encodedKey = encode(key, true);
      yield ["M", id, encodedKey, encodedKey === UNSUPPORTED ? undefined : encode(value)];
    }
  } else if (kind === "set") {
    for (const value of Set.prototype.values.call(node)) yield ["a", id, encode(value, true)];
  }
  else {
    if (kind === "array") yield ["l", id, (node as unknown[]).length];
    for (const item of ownProps(node, kind, meter, callerOwned)) yield typeof item === "number" ? item : ["p", id, item[0], encode(item[1])];
  }
}

interface Registry {
  objects: object[];
  kinds: NodeKind[];
  encode: Encode;
}

/** Marks a value the edit path cannot carry back, so its edit is skipped instead of clearing the live value. */
const UNSUPPORTED = Symbol("unsupported") as unknown as TransportValue;

const hasUnsupported = (op: TransportOp): boolean => op.some((part) => part === UNSUPPORTED);

/** Shared by both directions: primitives pass through, objects become `{ r: id }`, long strings `{ s: id }`. */
function createRegistry(
  meter: Meter,
  known: object[],
  announce: (op: TransportOp) => void,
  splitText: (id: number, text: string) => void,
  strict = false,
): Registry & { ids: Map<object, number> } {
  const ids = new Map<object, number>(known.map((object, id) => [object, id]));
  const objects = [...known];
  const kinds: NodeKind[] = known.map((object) => kindOf(object) ?? "object");
  let texts = 0;
  const unsupported = (identity: boolean) => {
    meter.spend(1);
    return strict || identity ? UNSUPPORTED : undefined;
  };
  const encode: Encode = (value, identity = false) => {
    if (typeof value === "function" || typeof value === "symbol") return unsupported(identity);
    if (typeof value !== "object" || value === null) {
      if (typeof value === "string") meter.reserve(value.length + 3);
      meter.spend(weigh(value));
      if (typeof value === "string" && value.length > INLINE_TEXT_CHARS) {
        const text = texts++;
        splitText(text, value);
        return { s: text };
      }
      return value as TransportValue;
    }
    let id = ids.get(value);
    if (id === undefined) {
      const kind = kindOf(value);
      if (!kind) return unsupported(identity);
      id = objects.length;
      ids.set(value, id);
      objects.push(value);
      kinds.push(kind);
      announce(["n", id, kind]);
    }
    meter.spend(2);
    return { r: id };
  };
  return { ids, objects, kinds, encode };
}

function* textPieces(id: number, text: string): Generator<TransportOp> {
  for (let at = 0; at < text.length; at += TEXT_PIECE_CHARS) yield ["t", id, text.slice(at, at + TEXT_PIECE_CHARS)];
}

/**
 * Sends the live graph under `roots` in bounded messages. Each message is checked
 * before it grows past one chunk, and `turn` runs after every chunk or slice of work,
 * so the runner stays responsive and stops at the script deadline.
 */
export async function encodeGraph(
  roots: unknown[],
  send: (ops: TransportOp[]) => void,
  turn: () => Promise<void>,
): Promise<{ roots: TransportValue[]; live: object[] }> {
  const meter = createMeter("Response");
  let ops: TransportOp[] = [];
  let bytes = MESSAGE_OVERHEAD_BYTES;
  let work = 0;
  const flush = () => {
    if (ops.length) send(ops);
    ops = [];
    bytes = MESSAGE_OVERHEAD_BYTES;
    work = 0;
    return turn();
  };
  const enqueue = (op: TransportOp, size: number) => {
    ops.push(op);
    bytes += size;
    work += 1;
  };
  const queue = async (op: TransportOp) => {
    const size = opBytes(op);
    if (bytes + size > TRANSPORT_CHUNK_BYTES) await flush();
    enqueue(op, size);
  };
  const announcements: TransportOp[] = [];
  const texts: Array<[number, string]> = [];
  const queuePending = async () => {
    for (const op of announcements.splice(0)) await queue(op);
    for (const [id, text] of texts.splice(0)) for (const piece of textPieces(id, text)) await queue(piece);
  };
  const { objects, kinds, encode } = createRegistry(meter, [], (op) => announcements.push(op), (id, text) => texts.push([id, text]));
  const encoded = roots.map((root) => encode(root));
  await queuePending();
  for (let id = 0; id < objects.length; id += 1) {
    for (const item of describeNode(id, objects[id]!, kinds[id]!, encode, meter, true)) {
      if (typeof item === "number") work += item;
      else if (hasUnsupported(item)) work += 1;
      else {
        if (announcements.length || texts.length) await queuePending();
        const size = opBytes(item);
        if (bytes + size > TRANSPORT_CHUNK_BYTES) await flush();
        enqueue(item, size);
      }
      if (work >= WORK_SLICE) await flush();
    }
  }
  await flush();
  return { roots: encoded, live: objects };
}

/** Defines a new property, or assigns an existing writable data property so its attributes stay. */
function defineValue(target: object, key: PropKey, value: unknown): boolean {
  const existing = Reflect.getOwnPropertyDescriptor(target, key);
  if (existing) return "value" in existing && Reflect.set(target, key, value);
  return Reflect.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function resolveTransportValue(objects: object[], value: TransportValue, texts: string[][] = []): unknown {
  if (typeof value !== "object" || value === null) return value;
  if ("s" in value) {
    const parts = texts[value.s] ?? [];
    return parts.length > 1 ? (texts[value.s] = [parts.join("")])[0] : (parts[0] ?? "");
  }
  return objects[value.r];
}

/** Moves a live entry or member to the end, keeping its live value; one removed meanwhile stays removed. */
function moveToEnd(target: object, key: unknown): void {
  if (types.isMap(target) && Map.prototype.has.call(target, key)) {
    const value = Map.prototype.get.call(target, key);
    Map.prototype.delete.call(target, key);
    Map.prototype.set.call(target, key, value);
  } else if (types.isSet(target) && Set.prototype.has.call(target, key)) {
    Set.prototype.delete.call(target, key);
    Set.prototype.add.call(target, key);
  }
}

function setHref(target: object, href: string): boolean {
  try {
    urlHref.set!.call(target, href);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds or updates `objects` in place. Returns how many operations a read-only target
 * refused, so the caller can report edits that were not applied.
 */
export function applyTransportOps(
  objects: object[], ops: TransportOp[], texts: string[][] = [], onRefused?: (target: object) => void,
): number {
  const resolve = (value: TransportValue) => resolveTransportValue(objects, value, texts);
  let refused = 0;
  for (const op of ops) {
    const target = op[0] === "n" || op[0] === "t" ? undefined : objects[op[1]];
    let applied = true;
    switch (op[0]) {
      case "n": objects[op[1]] = createNode(op[2]); break;
      case "t": (texts[op[1]] ??= []).push(op[2]); break;
      case "p": applied = defineValue(target!, op[2], resolve(op[3])); break;
      case "x": applied = Reflect.deleteProperty(target!, op[2]); break;
      case "l": applied = Reflect.set(target!, "length", op[2]); break;
      case "g": if ((target as unknown[]).length < op[2]) applied = Reflect.set(target!, "length", op[2]); break;
      case "u": {
        const href = resolve(op[2]);
        applied = typeof href === "string" && setHref(target!, href);
        break;
      }
      case "M": Map.prototype.set.call(target, resolve(op[2]), resolve(op[3])); break;
      case "J": {
        const key = resolve(op[2]);
        const value = resolve(op[3]);
        Map.prototype.delete.call(target, key);
        Map.prototype.set.call(target, key, value);
        break;
      }
      case "X": Map.prototype.delete.call(target, resolve(op[2])); break;
      case "K": moveToEnd(target!, resolve(op[2])); break;
      case "a": Set.prototype.add.call(target, resolve(op[2])); break;
      case "A": {
        const value = resolve(op[2]);
        Set.prototype.delete.call(target, value);
        Set.prototype.add.call(target, value);
        break;
      }
      case "r": Set.prototype.delete.call(target, resolve(op[2])); break;
      case "d": setTime.call(target, op[2]); break;
    }
    if (!applied) {
      refused += 1;
      onRefused?.(target!);
    }
  }
  return refused;
}

interface Snapshot {
  props: Map<PropKey, unknown>;
  indices?: unknown[];
  entries: Map<unknown, unknown>;
  items: Set<unknown>;
  /** A date's time or a URL's href. */
  scalar: unknown;
}

function snapshotIndices(node: unknown[]): unknown[] {
  const indices: unknown[] = [];
  for (let index = 0; index < node.length; index += 1) {
    const descriptor = Reflect.getOwnPropertyDescriptor(node, index);
    if (descriptor && "value" in descriptor) indices[index] = descriptor.value;
  }
  indices.length = node.length;
  return indices;
}

function snapshot(node: object, kind: NodeKind, original = false): Snapshot {
  const plain = kind === "object" || kind === "bare" || kind === "array";
  return {
    props: plain ? new Map(listedProps(node, kind)) : new Map(),
    indices: original && kind === "array" ? snapshotIndices(node as unknown[]) : undefined,
    entries: kind === "map" ? new Map(Map.prototype.entries.call(node)) : new Map(),
    items: kind === "set" ? new Set(Set.prototype.values.call(node)) : new Set(),
    scalar: kind === "date" ? readTime(node) : kind === "url" ? readHref(node) : undefined,
  };
}

/**
 * Keys the script appended (new, or removed and re-added): everything after the longest
 * leading run that keeps the original relative order. Entries the script never removed
 * keep their place ahead of every appended one, so they are never in this list.
 */
function appended(
  now: Iterable<unknown>, before: Iterable<unknown>, removed?: { keys: Set<unknown>; cleared: boolean },
): unknown[] {
  const position = new Map<unknown, number>();
  for (const key of before) position.set(key, position.size);
  const order = [...now];
  let last = -1;
  let split = 0;
  for (; split < order.length; split += 1) {
    const at = position.get(order[split]);
    if (at === undefined || at < last || removed?.cleared || removed?.keys.has(order[split])) break;
    last = at;
  }
  return order.slice(split);
}

export interface CollectedEdits {
  edits: TransportOp[];
  /** Edits left out because their value cannot be carried back; the live value stays as it was. */
  skipped: number;
}

/** Collects newly assigned graph nodes and finds assignments that would lose a descendant. */
function collectNewNodes(
  registry: Registry, firstNew: number, meter: Meter, keep: (list: TransportOp[], op: TransportOp) => void,
) {
  const ops: TransportOp[] = [];
  const invalid = new Set<number>();
  const parents = new Map<number, number[]>();

  for (let id = firstNew; id < registry.objects.length; id += 1) {
    for (const op of describeNode(id, registry.objects[id]!, registry.kinds[id]!, registry.encode, meter)) {
      if (typeof op === "number") continue;
      if (hasUnsupported(op)) {
        invalid.add(id);
        continue;
      }
      keep(ops, op);
      for (const part of op) {
        if (part !== null && typeof part === "object" && "r" in part && part.r >= firstNew) {
          const owners = parents.get(part.r);
          if (owners) owners.push(id);
          else parents.set(part.r, [id]);
        }
      }
    }
  }

  // A shared or cyclic new node can have several owners. Set iteration visits each
  // added owner once, so all paths to an unsupported descendant are rejected.
  for (const id of invalid) for (const parent of parents.get(id) ?? []) invalid.add(parent);
  return { ops, invalid };
}

/** Records the graph the worker received so its edits can be told apart afterwards. */
export function snapshotGraph(
  objects: object[], only?: object,
  removed?: WeakMap<object, { keys: Set<unknown>; cleared: boolean }>,
): () => CollectedEdits {
  const kinds = objects.map((object) => kindOf(object) ?? "object");
  const before = objects.map((node, id) => only && node !== only ? undefined : snapshot(node, kinds[id]!, true));
  const changed = (a: unknown, b: unknown) => !Object.is(a, b);

  return function collectEdits() {
    const meter = createMeter("Script edits to the response");
    const declarations: TransportOp[] = [];
    const liveEdits: TransportOp[] = [];
    // In-memory operations use UTF-16 strings and tuple overhead. Bound that
    // staging separately from the exact serialized replay frames.
    const operationMeter = createMeter("Replay operation storage", 3 * MAX_TRANSPORT_BYTES);
    const keep = (list: TransportOp[], op: TransportOp) => {
      operationMeter.spend(hasUnsupported(op) ? 64 : opBytes(op));
      list.push(op);
    };
    const registry = createRegistry(
      meter,
      objects,
      (op) => keep(declarations, op),
      (id, value) => { for (const piece of textPieces(id, value)) keep(declarations, piece); },
      true,
    );
    const { encode } = registry;
    const emit = (op: TransportOp) => keep(liveEdits, op);

    for (let id = 0; id < before.length; id += 1) {
      const node = objects[id]!;
      const kind = kinds[id]!;
      const base = before[id];
      if (!base) continue;
      if (base.indices) {
        const length = (node as unknown[]).length;
        meter.reserve(length);
        for (let index = 0; index < length; index += 1) {
          const previous = Object.hasOwn(base.indices, index);
          const present = Reflect.getOwnPropertyDescriptor(node, index);
          if (present && (present.enumerable || (previous && !("value" in present)))) {
            const value = "value" in present ? present.value : UNSUPPORTED;
            if (!previous || changed(base.indices[index], value)) {
              spendKey(meter, index);
              emit(["p", id, index, encode(value)]);
            }
          } else if (previous) {
            spendKey(meter, index);
            emit(["x", id, index]);
          }
        }
        // Truncating length removes the tail atomically. Growth only extends the live
        // array so a shorter concurrent result cannot cut off a concurrent extension.
        if (length < base.indices.length) emit(["l", id, length]);
        else if (length > base.indices.length) emit(["g", id, length]);
      }
      const now = snapshot(node, kind);
      for (const [key, value] of now.props) {
        if (!base.props.has(key) || changed(base.props.get(key), value)) {
          spendKey(meter, key);
          emit(["p", id, key, encode(value)]);
        }
      }
      for (const key of base.props.keys()) {
        if (!now.props.has(key)) {
          spendKey(meter, key);
          const hidden = Reflect.getOwnPropertyDescriptor(node, key);
          if (hidden && !("value" in hidden)) emit(["p", id, key, encode(UNSUPPORTED)]);
          else emit(["x", id, key]);
        }
      }
      // Only appended entries are replayed, in order; untouched entries keep their live values and place.
      const removals = removed?.get(node);
      const moved = appended(now.entries.keys(), base.entries.keys(), removals);
      const movedKeys = new Set(moved);
      for (const key of base.entries.keys()) if (!now.entries.has(key)) emit(["X", id, encode(key)]);
      for (const [key, value] of now.entries) {
        if (!movedKeys.has(key) && changed(base.entries.get(key), value)) emit(["M", id, encode(key), encode(value)]);
      }
      for (const key of moved) {
        const value = now.entries.get(key);
        if (base.entries.has(key) && !changed(base.entries.get(key), value)) emit(["K", id, encode(key)]);
        else emit(["J", id, encode(key), encode(value)]);
      }

      for (const item of base.items) if (!now.items.has(item)) emit(["r", id, encode(item)]);
      for (const item of appended(now.items, base.items, removals)) {
        if (base.items.has(item)) emit(["K", id, encode(item)]);
        else emit(["A", id, encode(item)]);
      }

      if (changed(base.scalar, now.scalar)) {
        if (kind === "url") emit(["u", id, encode(now.scalar)]);
        else emit(["d", id, now.scalar as number]);
      }
    }

    const { ops, invalid } = collectNewNodes(registry, before.length, meter, keep);
    const edits = declarations.filter((op) => op[0] !== "n" || !invalid.has(op[1]));
    for (const op of ops) if (!invalid.has(op[1])) edits.push(op);
    let skipped = 0;
    for (const op of liveEdits) {
      const unsafe = hasUnsupported(op) || op.some(
        (part) => part !== null && typeof part === "object" && "r" in part && invalid.has(part.r),
      );
      if (unsafe) skipped += 1;
      else edits.push(op);
    }
    return { edits, skipped };
  };
}
