/**
 * Header map reading for the ApiFn reporting boundary (API-41), shared by the redaction engine, the result
 * sanitizer and the collections runner. A header map from a script or an HTTP client is untrusted: it is read
 * through the API its shape supports, and any other shape is reported as unreadable, so the caller treats its
 * credentials as unknown instead of reading it as an empty map.
 */

type Pairs = Array<[string, string]>;

function readInto(headers: object, out: Pairs): boolean {
  if (Array.isArray(headers)) {
    for (const pair of headers as unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      out.push([String(pair[0]), String(pair[1])]);
    }
    return true;
  }
  const proto = Object.getPrototypeOf(headers) as unknown;
  if (proto === Object.prototype || proto === null) {
    let all = true;
    for (const name of Object.keys(headers)) {
      try {
        out.push([name, String((headers as Record<string, unknown>)[name])]);
      } catch {
        all = false;
      }
    }
    return all;
  }
  const forEach = (headers as { forEach?: unknown }).forEach;
  if (typeof forEach !== "function") return false;
  forEach.call(headers, (value: unknown, name: unknown) => out.push([String(name), String(value)]));
  return true;
}

/**
 * Reads a header map as a plain record, a Headers-like object (forEach) or a list of [name, value] pairs.
 * complete is false when a part could not be read or the map has none of these shapes.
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
