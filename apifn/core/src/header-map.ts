/**
 * Header map reading for the ApiFn reporting boundary (API-41), shared by the redaction engine, the result
 * sanitizer and the collections runner. A header map from a script or an HTTP client is untrusted: it is read
 * through the API its shape supports, and any other shape is reported as unreadable, so the caller treats its
 * credentials as unknown instead of reading it as an empty map.
 */

type Pairs = Array<[string, string]>;

/**
 * Adds one header; a name or value that is not text (an object, array or number whose String() may hide or
 * misstate a credential) is not coerced: the map is reported unreadable. An undefined value is an absent header.
 */
function push(out: Pairs, name: unknown, value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof name !== "string" || typeof value !== "string") return false;
  out.push([name, value]);
  return true;
}

const safeRead = (work: () => boolean): boolean => { try { return work(); } catch { return false; } };

/** The most slots one list is read for (its length read once): past it, the rest is unread (incomplete). */
export const READ_CAP = 200_000;

/** A list's length, read once: the slots to read (at most the cap), complete only for an integer in [0, cap] (a negative, fractional or non-number length, or one past the cap, is incomplete). */
export function listLength(list: object): { count: number; complete: boolean } {
  let length: unknown;
  const read = safeRead(() => ((length = (list as { length?: unknown }).length), true));
  const count = typeof length === "number" && length >= 0 ? Math.min(Math.floor(length), READ_CAP) : 0;
  return { count, complete: read && count === length };
}

/** Own enumerable string keys, each descriptor read on its own: one that throws calls lost and never hides its siblings. */
export function ownKeys(value: object, lost: () => void): string[] {
  let all: Array<string | symbol> = [];
  if (!safeRead(() => ((all = Reflect.ownKeys(value)), true))) lost();
  const keys: string[] = [];
  for (const key of all) {
    let enumerable = false;
    if (typeof key === "string" && !safeRead(() => ((enumerable = Reflect.getOwnPropertyDescriptor(value, key)?.enumerable === true), true))) lost();
    if (enumerable) keys.push(key as string);
  }
  return keys;
}

function readInto(headers: object, out: Pairs): boolean {
  let all = true;
  if (Array.isArray(headers)) {
    const { count, complete } = listLength(headers);
    all = complete;
    for (let i = 0; i < count; i += 1) {
      // A malformed or unreadable pair marks the map incomplete; its readable siblings are still read, so their credentials are known.
      all = safeRead(() => ((pair: unknown) => Array.isArray(pair) && pair.length === 2 && push(out, pair[0], pair[1]))(headers[i])) && all;
    }
    return all;
  }
  // A plain record from any realm (its prototype is null or a realm's root Object.prototype: a script's
  // {authorization: ...} has its VM realm's) is read by its own enumerable string properties; any other object
  // through forEach only as a Map or native Headers (by internal slot) or Headers-like (get, append, forEach). A Set
  // (its forEach passes each element as name and value) is unreadable, whatever methods it carries.
  const proto = Object.getPrototypeOf(headers) as object | null;
  if (proto === null || Object.getPrototypeOf(proto) === null) {
    for (const name of ownKeys(headers, () => (all = false))) {
      try {
        all = push(out, name, (headers as Record<string, unknown>)[name]) && all;
      } catch {
        all = false;
      }
    }
    return all;
  }
  const visit = (value: unknown, name: unknown): void => void (all = push(out, name, value) && all);
  const branded = (brand?: { has(name: string): unknown }): boolean => brand !== undefined && safeRead(() => (brand.has.call(headers, "x"), true));
  if (branded(Set.prototype)) return false;
  // A Map through its intrinsic forEach, a native Headers through its intrinsic entries (on Node 18 its forEach reads the instance's own iterator): no own member is read.
  if (branded(Map.prototype)) return Map.prototype.forEach.call(headers, visit), all;
  if (branded(globalThis.Headers?.prototype)) { for (const [name, value] of Headers.prototype.entries.call(headers as Headers)) visit(value, name); return all; }
  const { forEach, get, append } = headers as Record<string, unknown>;
  if (typeof forEach !== "function" || typeof get !== "function" || typeof append !== "function") return false;
  forEach.call(headers, visit);
  return all;
}

/**
 * Reads a header map as a plain record (from any realm), a Map, a Headers-like object or a list of [name, value]
 * pairs. complete is false when a part could not be read or is not text, or the map has none of these shapes.
 */
export function readHeaderMap(headers: unknown): { headers: Pairs; complete: boolean } {
  const out: Pairs = [];
  if (headers === undefined || headers === null) return { headers: out, complete: true };
  if (typeof headers !== "object") return { headers: out, complete: false };
  try {
    return { headers: out, complete: readInto(headers, out) };
  } catch {
    return { headers: out, complete: false };
  }
}
