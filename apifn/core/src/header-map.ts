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
  if (typeof name !== "string") return false;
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

/** One own slot, snapshotted at admission: its key and its descriptor (undefined for a hole). */ export type Slot = [key: string | number, slot: PropertyDescriptor | undefined];

/** A container's own slots, snapshotted once at admission (no getter run), every later read taken from them and never the prototype chain: each index below a length (a hole kept in place; one the prototype backs, or a throwing descriptor read, calls lost) or each own enumerable string key of a key list. An accessor slot calls lost: its getter (run once when read) is code a later read need not repeat, so the read is not stable. */
export function ownSlots(value: object, keys: number | ReadonlyArray<string | symbol>, lost: () => void): Slot[] {
  const slots: Slot[] = [];
  for (let i = 0; i < (typeof keys === "number" ? keys : keys.length); i += 1) {
    const key = typeof keys === "number" ? i : keys[i];
    let slot: PropertyDescriptor | undefined;
    if (typeof key !== "symbol" && !safeRead(() => ((slot = Reflect.getOwnPropertyDescriptor(value, key)), slot !== undefined || typeof key !== "number" || !(key in value)))) lost();
    if (typeof key === "number" || slot?.enumerable) slots.push([key as string | number, slot]), slot && !("value" in slot) && lost();
  }
  return slots;
}

/**
 * A container's width read again after its snapshot (an array's length, a record's own enumerable keys): a shift between reads (a Proxy)
 * leaves the snapshot's provenance incomplete. One that lists more keys than it was admitted with (width) differs before any descriptor is
 * read, and the first new key ends the comparison, so a recheck never reads more slots than the admission did.
 */
export const sameWidth = (value: object, slots: Slot[], width = Infinity): boolean => safeRead(() => {
  if (Array.isArray(value)) return value.length === slots.length;
  const now = Reflect.ownKeys(value);
  if (now.length > width) return false;
  let next = 0;
  for (const key of now) {
    if (typeof key === "symbol" || !Reflect.getOwnPropertyDescriptor(value, key)?.enumerable) continue;
    if (next >= slots.length || key !== slots[next][0]) return false;
    next += 1;
  }
  return next === slots.length;
});
/** Whether two readings of a container hold the same slots: the same data value or getter, or a hole (no getter run). */
export const sameSlots = (now: Slot[], first: Slot[]): boolean => now.length === first.length && now.every(([key, slot], i) => {
  const [name, was] = first[i];
  return key === name && (slot && was ? "value" in slot === "value" in was && slot.get === was.get && Object.is(slot.value, was.value) : slot === was);
});
/** A snapshotted slot's value: a data slot's admitted value, or the admitted getter itself run once on the container (never a call member it carries; a throw propagates). */ export const slotValue = (value: object, slot: PropertyDescriptor | undefined): unknown => (slot?.get ? Reflect.apply(slot.get, value, []) : slot?.value);
const recordSlots = (value: object, lost: () => void, keys: Array<string | symbol> = []): Slot[] => (safeRead(() => ((keys = Reflect.ownKeys(value)), true)) || lost(), ownSlots(value, keys, lost));

/** A record's own enumerable string keys (ownSlots): one whose descriptor read throws calls lost and never hides its siblings. */ export const ownKeys = (value: object, lost: () => void): string[] => recordSlots(value, lost).map(([key]) => key as string);

function readInto(headers: object, out: Pairs): boolean {
  let all = true;
  const lost = (): void => void (all = false);
  if (Array.isArray(headers)) {
    const { count, complete } = listLength(headers);
    all = complete;
    // A hole, a pair that is not two own data slots (its length exactly 2 at admission and again after both are read), or a malformed or unreadable pair marks the map incomplete; its readable siblings are still read, so their credentials are known.
    const read = (slot: Slot[1]): boolean => { const pair = slotValue(headers, slot) as object; const slots = Array.isArray(pair) && pair.length === 2 ? ownSlots(pair, 2, lost) : []; const [name, value] = slots; return slot !== undefined && name?.[1] !== undefined && value?.[1] !== undefined && push(out, slotValue(pair, name[1]), slotValue(pair, value[1])) && sameWidth(pair, slots); };
    const slots = ownSlots(headers, count, lost); for (const [, slot] of slots) all = safeRead(() => read(slot)) && all; return sameWidth(headers, slots) && all;
  }
  // A plain record from any realm (its prototype is null or a realm's root Object.prototype: a script's
  // {authorization: ...} has its VM realm's) is read by its own enumerable string properties; any other object
  // as a Map or native Headers (by internal slot) through its brand's intrinsic entries, never an own member (Node 18's Headers forEach reads the instance's own iterator), or as Headers-like (get, append, forEach). A Set is unreadable, whatever methods it carries.
  const proto = Object.getPrototypeOf(headers) as object | null;
  if (proto === null || Object.getPrototypeOf(proto) === null) {
    const slots = recordSlots(headers, lost); for (const [name, slot] of slots) all = safeRead(() => push(out, name, slotValue(headers, slot))) && all; return sameWidth(headers, slots) && all;
  }
  const visit = (value: unknown, name: unknown): void => void (all = push(out, name, value) && all);
  const branded = (brand?: { has(name: string): unknown }): boolean => brand !== undefined && safeRead(() => (brand.has.call(headers, "x"), true));
  if (branded(Set.prototype)) return false;
  for (const native of [Map.prototype, globalThis.Headers?.prototype]) if (branded(native)) { for (const [name, value] of (native as Map<unknown, unknown>).entries.call(headers)) visit(value, name); return all; }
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
