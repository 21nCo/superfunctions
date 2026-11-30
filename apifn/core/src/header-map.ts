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

function readInto(headers: object, out: Pairs): boolean {
  let all = true;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 1) {
      // A malformed or unreadable pair marks the map incomplete; its readable siblings are still read, so their credentials are known.
      all = safeRead(() => ((pair: unknown) => Array.isArray(pair) && pair.length === 2 && push(out, pair[0], pair[1]))(headers[i])) && all;
    }
    return all;
  }
  // A plain record from any realm (its prototype is null or a realm's root Object.prototype: a script's
  // {authorization: ...} has its VM realm's) is read by its own enumerable string properties; any other object
  // through forEach (Headers, Map), and one without it is unreadable.
  const proto = Object.getPrototypeOf(headers) as object | null;
  if (proto === null || Object.getPrototypeOf(proto) === null) {
    for (const name of Object.keys(headers)) {
      try {
        all = push(out, name, (headers as Record<string, unknown>)[name]) && all;
      } catch {
        all = false;
      }
    }
    return all;
  }
  const forEach = (headers as { forEach?: unknown }).forEach;
  if (typeof forEach !== "function") return false;
  forEach.call(headers, (value: unknown, name: unknown) => {
    all = push(out, name, value) && all;
  });
  return all;
}

/**
 * Reads a header map as a plain record (from any realm), a Headers-like object (forEach) or a list of [name, value]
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
