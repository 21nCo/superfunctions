/**
 * Header maps, read through the API their shape supports, and raw header lines. Started from ApiFn's header map reader
 * (`apifn/core/src/header-map.ts`). A map from a script or an HTTP client is untrusted: any part that is not plain text
 * read in one stable pass makes the whole map unreadable, because a credential it held would stay unknown.
 */

import { keyKind, LINE_KEYS, normalizeKey, type FieldRules, type Finding } from "../rules/keys.js";
import type { Work } from "../work.js";
import { credentialHeaderFindings } from "./authorization.js";

/** Most header fields read from one map. */
const MAX_FIELDS = 200_000;

/** Thrown when a source could not be read completely. It never says what was read. */
export class RedactionSourceError extends Error {
  constructor() {
    super("A source could not be read completely; the credentials it carried are unknown");
    this.name = "RedactionSourceError";
  }
}

const unreadable = (): never => { throw new RedactionSourceError(); };

/** An own data property's value; an accessor (code that may answer differently each time) or a hole is unreadable. */
const valueIn = (slot: PropertyDescriptor | undefined): unknown => (slot && "value" in slot ? slot.value : unreadable());
const dataOf = (owner: object, key: string | number): unknown => valueIn(Reflect.getOwnPropertyDescriptor(owner, key));

/**
 * What was read from a map. `checks`: one per container, the map's own first, whether it still holds what was read.
 * `slots`: the containers read slot by slot, the map itself when it is a record or a list, and the lists it holds.
 */
interface Source {
  checks: Array<() => boolean>;
  slots: object[];
}

/**
 * What `read` finds in a container. Reading what it holds may run code that changes the container, so it is read again
 * once the whole map was read (see `readHeaderMap`).
 */
function stable<T>(read: () => T[], { checks }: Source): T[] {
  const first = read();
  checks.push(() => {
    const again = read();
    return again.length === first.length && again.every((item, index) => Object.is(item, first[index]));
  });
  return first;
}

/** The elements of a list, the map itself or one inside it; a length that is no integer in range is unreadable. */
function listOf(list: readonly unknown[], source: Source): unknown[] {
  source.slots.push(list);
  return stable(() => {
    const length = dataOf(list, "length");
    if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > MAX_FIELDS) return unreadable();
    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) items.push(dataOf(list, index));
    // Reading an element may run code that adds one.
    return dataOf(list, "length") === length ? items : unreadable();
  }, source);
}

/** Most prototypes read for a method. */
const MAX_PROTOTYPES = 100;

/** A method an object holds or inherits as plain data; an accessor may answer differently each time. */
function methodOf(owner: object, name: string): (...args: unknown[]) => unknown {
  let holder: object | null = owner;
  for (let depth = 0; holder !== null && depth < MAX_PROTOTYPES; depth += 1) {
    const slot = Reflect.getOwnPropertyDescriptor(holder, name);
    if (slot) {
      const method = valueIn(slot);
      return typeof method === "function" ? (method as (...args: unknown[]) => unknown) : unreadable();
    }
    holder = Reflect.getPrototypeOf(holder);
  }
  return unreadable();
}

/** A record's own enumerable string-keyed entries, as a flat list of names and values. */
function recordOf(record: object): unknown[] {
  const keys = Reflect.ownKeys(record);
  if (keys.length > MAX_FIELDS) return unreadable();
  const flat: unknown[] = [];
  for (const key of keys) {
    // Read once, so what decides about a field is what is taken from it.
    const slot = typeof key === "string" ? Reflect.getOwnPropertyDescriptor(record, key) : undefined;
    if (slot?.enumerable) flat.push(key, valueIn(slot));
  }
  // Reading a value may run code that adds another one.
  const after = Reflect.ownKeys(record);
  return after.length === keys.length && after.every((key, index) => key === keys[index]) ? flat : unreadable();
}

const pairsOf = (flat: readonly unknown[]): Array<[unknown, unknown]> =>
  Array.from({ length: flat.length / 2 }, (_, index) => [flat[2 * index], flat[2 * index + 1]]);

/** Whether `value` is a native `T`, by its internal slot: `has` throws on anything else, whatever methods it carries. */
function branded(prototype: { has(key: string): unknown } | undefined, value: object): boolean {
  try {
    prototype?.has.call(value, "x");
    return prototype !== undefined;
  } catch {
    return false;
  }
}

function entriesOf(headers: object, source: Source): Array<[unknown, unknown]> {
  if (Array.isArray(headers)) {
    return listOf(headers, source).map((pair) => {
      const items = Array.isArray(pair) ? listOf(pair, source) : unreadable();
      return items.length === 2 ? [items[0], items[1]] : unreadable();
    });
  }
  // A plain record from any realm: its prototype is null, or an `Object.prototype` (which has none).
  const prototype = Object.getPrototypeOf(headers) as object | null;
  if (prototype === null || Object.getPrototypeOf(prototype) === null) {
    source.slots.push(headers);
    return pairsOf(stable(() => recordOf(headers), source));
  }
  if (branded(Set.prototype, headers)) return unreadable();
  const collect = (visit: (add: (name: unknown, value: unknown) => void) => void, check = () => {}) => {
    // Set by the visitor of any read. A foreign forEach may catch the visitor's error and return normally.
    let refused = false;
    return (): unknown[] => {
      const flat: unknown[] = [];
      let open = true;
      visit((name, value) => {
        // A source may keep the visitor of an earlier read: it adds nothing any more, and the map did change.
        if (!open || flat.length >= 2 * MAX_FIELDS) {
          refused = true;
          unreadable();
        }
        flat.push(name, value);
      });
      open = false;
      check();
      return refused ? unreadable() : flat;
    };
  };
  for (const native of [Map.prototype, globalThis.Headers?.prototype] as Array<Map<string, unknown> | undefined>) {
    if (!native || !branded(native, headers)) continue;
    return pairsOf(stable(collect((add) => {
      for (const [name, value] of native.entries.call(headers as Map<string, unknown>)) add(name, value);
    }), source));
  }
  // The object's own code may run at any time, so what it holds later is never known. The output is only what the first
  // read gave: the checks after it compare the object with that copy, and take nothing from it.
  const methods = ["forEach", "get", "append"].map((name) => [name, methodOf(headers, name)] as const);
  return pairsOf(stable(collect((add) => {
    Reflect.apply(methods[0][1], headers, [(value: unknown, name: unknown) => add(name, value)]);
  }, () => {
    if (methods.some(([name, method]) => methodOf(headers, name) !== method)) unreadable();
  }), source));
}

/**
 * The [name, value] fields of a header map, in order: a plain record, a list of pairs, a Map, or a Headers-like object.
 * A list of texts as a value (`set-cookie` in Node) is a repeated field, and an undefined value an absent one. Throws
 * `RedactionSourceError` for anything else.
 */
export function readHeaderMap(headers: unknown): Array<[name: string, value: string]> {
  if (headers === undefined || headers === null) return [];
  try {
    if (typeof headers !== "object") return unreadable();
    const source: Source = { checks: [], slots: [] };
    const fields: Array<[string, string]> = [];
    for (const [name, value] of entriesOf(headers, source)) {
      if (typeof name !== "string") return unreadable();
      if (value === undefined) continue;
      for (const text of Array.isArray(value) ? listOf(value, source) : [value]) {
        if (typeof text !== "string" || fields.length >= MAX_FIELDS) return unreadable();
        fields.push([name, text]);
      }
    }
    // Reading a slot of a Proxy runs its code, which may change any slot already checked, however often each is checked.
    // A Proxy cannot be cloned, so this throws for one, and the checks after it read slots that run no code.
    if (source.slots.length > 0) structuredClone(source.slots);
    return source.checks.every((unchanged) => unchanged()) ? fields : unreadable();
  } catch {
    // Whatever the map's own code threw may hold a value.
    throw new RedactionSourceError();
  }
}

// `X-Api-Key: value` at the start of a line. A hyphenated name is a header's; `password:` alone may be any text.
const HEADER_LINE = /^[ \t]*([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+):[ \t]*(?=["'])([^\r\n]*)/gm;

/**
 * Raw header lines of a credential header whose value starts with a quote: the value runs to the end of the line, since
 * text after the closing quote is still part of it. `Authorization` and cookie lines are read by the key rules.
 */
export function headerLineFindings(text: string, fields: FieldRules, marker: string, work: Work): Finding[] {
  const found: Finding[] = [];
  work.step(text.length);
  for (const match of text.matchAll(HEADER_LINE)) {
    const [line, name, value] = match;
    work.step(name.length);
    if (LINE_KEYS.has(normalizeKey(name)) || keyKind(name, fields) !== "strong") continue;
    // Use the key rules for a complete quoted value.
    if (value.trimEnd().indexOf(value[0], 1) === value.trimEnd().length - 1) continue;
    const from = match.index! + line.length - value.length;
    // Record spans found in the text rule's coordinates.
    for (const { span, capture, basic } of credentialHeaderFindings(name, value, marker, work)) {
      found.push({ span: [from + span[0], from + span[1]], capture, ...(basic ? { basic } : {}) });
    }
  }
  return found;
}
