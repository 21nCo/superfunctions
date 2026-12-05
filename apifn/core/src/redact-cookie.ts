/**
 * Cookie and Set-Cookie parsing for the ApiFn redaction engine (API-41): every cookie value is redacted and
 * registered, well-formed Set-Cookie attributes stay, and a value whose quote is left open is redacted whole.
 * Split from redact.ts, which owns the engine. Every function is linear.
 */

import { REDACTED, isCookieAttribute } from "./redact-keys.js";

/**
 * A cookie part, the separator before it, whether it is a cookie's first pair (Set-Cookie: Path=V names a cookie
 * Path), and whether a quote opened in it is still open at its next delimiter (it then runs to the end of its field).
 */
type CookiePart = { text: string; sep: string; first: boolean; open: boolean };
/** An RFC 6265 cookie name (an HTTP token). */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Splits on ; (Set-Cookie also on a line break, or a comma before another name=value, each starting a new cookie).
 * One quote rule for both headers, applied before any split: a part whose quote is still open at a ; or , runs to
 * the end of its field (the end of a Cookie value, the next line break of a Set-Cookie value), so no text inside
 * an open quote is ever read as a cookie name or attribute.
 */
function cookieParts(value: string, setCookie: boolean): CookiePart[] {
  const parts: CookiePart[] = [];
  let start = 0;
  let sep = "";
  let first = true;
  let quotes = 0;
  for (let i = 0; i <= value.length; i += 1) {
    const c = value[i];
    // A backslash never closes a quote (sid="a\"; N=x" stays one open value), so quoted text is never read as a name.
    if (c === '"' && !(quotes % 2 === 1 && value[i - 1] === "\\")) quotes += 1;
    if (i < value.length && c !== ";" && !(setCookie && (c === "," || c === "\n"))) continue;
    if (quotes % 2 === 1 && c !== "\n") {
      const end = setCookie ? value.indexOf("\n", i) : -1;
      i = (end < 0 ? value.length : end) - 1;
      quotes = 0;
      parts.push({ text: value.slice(start, i + 1), sep, first, open: true });
      [start, sep, first] = [i + 1, "", false];
      continue;
    }
    if (c === "," && !/^[^;,]*=/.test(value.slice(i + 1, i + 4097))) continue;
    if (start <= i) parts.push({ text: value.slice(start, i), sep, first, open: quotes % 2 === 1 });
    first = c === "," || c === "\n";
    sep = c ?? "";
    start = i + 1;
    quotes = 0;
  }
  return parts;
}

/** The fields of a Cookie (one) or Set-Cookie value (one per cookie), each a list of parts. */
function cookieFields(value: string, setCookie: boolean): CookiePart[][] {
  const fields: CookiePart[][] = [];
  for (const part of cookieParts(value, setCookie)) {
    if (part.first || fields.length === 0) fields.push([part]);
    else fields[fields.length - 1].push(part);
  }
  return fields;
}

/**
 * A Set-Cookie field redacted whole: a quote in an attribute (the cookie's value may be the quoted text), or a first
 * pair that is not token=value (no =, or a name that is not an RFC 6265 token such as "bad name": such a field is
 * not a cookie, so none of its parts is an attribute).
 */
const redactedWhole = (parts: CookiePart[], setCookie: boolean): boolean => {
  if (!setCookie) return false;
  const eq = parts[0].text.indexOf("=");
  return eq < 0 || !COOKIE_NAME.test(parts[0].text.slice(0, eq).trim()) || parts.some(({ text }, index) => index > 0 && text.includes('"'));
};

const unquote = (text: string): string => text.trim().replace(/^"|"$/g, "");

/**
 * Reports the values a redacted part held, under its cookie's name. A part redacted to the end of its field (an open
 * quote, a field redacted whole) also gives its remainder unquoted, its quoted content and each piece between ; , =
 * and whitespace, and each name=value piece under that piece's own name (theme="a; b"; sid=V gives V under sid), so
 * whatever a later reader takes as a value is known.
 */
function reportPart(text: string, name: string, spanning: boolean, found: (name: string, value: string) => void): void {
  const eq = text.indexOf("=");
  const rest = text.slice(eq + 1).trim();
  // Pieces are concatenated, never spread into a call: an input-sized list would pass the argument limit.
  let values = [rest, unquote(rest)];
  // A quote or backslash inside a value (sid="V\"y", not RFC 6265 syntax): what a reader stopping at either takes.
  if (/["\\]/.test(unquote(rest))) values = values.concat(unquote(rest).split(/["\\]+/));
  if (spanning) {
    // The quote closes where cookieParts closes it (an escaped quote does not), and pieces split at quotes and
    // backslashes too, so a value inside an escaped quote is known whichever way a reader unescapes it.
    const close = /(?<!\\)"/.exec(rest.slice(1))?.index;
    values = values.concat(rest.startsWith('"') ? rest.slice(1, close === undefined ? undefined : close + 1) : rest, rest.split(/[;,=\s"\\]+/).map(unquote));
    for (const piece of rest.split(/[;,\n]/)) {
      const at = piece.indexOf("=");
      if (at > 0) [piece.slice(at + 1), unquote(piece.slice(at + 1))].forEach((value) => found(piece.slice(0, at).trim(), value));
    }
  }
  for (const value of values) found(name, value);
}

/** A cookie part redacted after its =, or whole when it has no = or its name is not a token. */
function redactedPair({ text, sep }: CookiePart): string {
  const eq = text.indexOf("=");
  const name = (eq < 0 ? text : text.slice(0, eq)).trim();
  if (eq < 0 || !COOKIE_NAME.test(name)) return `${sep}${/^\s*/.exec(text)![0]}${REDACTED}`;
  return text.slice(eq + 1) === REDACTED ? sep + text : `${sep}${text.slice(0, eq)}=${REDACTED}`;
}

/**
 * Redacts every cookie value; well-formed Set-Cookie attributes stay, a part that does not parse (no =, a name
 * that is not a token) is redacted whole, a part with an open quote is redacted to the end of its field, and a
 * Set-Cookie field with a quote in an attribute or a first pair without = is redacted after its first =. found
 * receives every value it replaced, under its cookie's name (a part without = has an empty name; a Set-Cookie
 * attribute part belongs to its field's cookie), so what is redacted and what is registered come from one parse.
 */
export function redactCookie(value: string, setCookie: boolean, found?: (name: string, value: string, whole?: boolean) => void): string {
  return cookieFields(value, setCookie)
    .map((parts) => {
      const whole = redactedWhole(parts, setCookie);
      const firstEq = parts[0].text.indexOf("=");
      const owner = firstEq < 0 ? "" : parts[0].text.slice(0, firstEq).trim();
      const out: string[] = [];
      for (const part of parts) {
        const attribute = setCookie && !part.first;
        const kept = !part.open && !whole && (part.text.trim() === "" || (attribute && isCookieAttribute(part.text)));
        if (found && !kept && part.text.trim() !== "") {
          const eq = part.text.indexOf("=");
          const own = eq < 0 ? "" : part.text.slice(0, eq).trim();
          // An attribute part that is not a known attribute (sid=V after theme=blue) may be a pair of its own: it is
          // reported under its own name as well as its field's cookie.
          const pair = attribute && !part.open && !whole && COOKIE_NAME.test(own);
          for (const name of new Set(pair ? [own, owner] : [attribute ? owner : own])) reportPart(part.text, name, part.open || whole || attribute, found);
          // A part with no = or a name that is not a token is masked whole (redactedPair): it is not a cookie, so its
          // name text and value are masked spans registered with no cookie gate.
          if (eq < 0 || !COOKIE_NAME.test(own)) [part.text.slice(0, Math.max(eq, 0)), part.text.slice(eq + 1)].forEach((text) => found("", text, true));
          // A part with an open quote is masked to the end of its field whatever its name: that span is registered with no gate too.
          // A reader that stops at the first ; , or space takes the open quote's first piece (theme="a!b!c; Path=/).
          else if (part.open) [part.text.slice(eq + 1), unquote(part.text.slice(eq + 1).trimStart().split(/[;,\s]/, 1)[0])].forEach((text) => found("", text, true));
        }
        out.push(kept ? part.sep + part.text : redactedPair(part));
      }
      // A field redacted whole is not a cookie: its text after the first = is the masked span, reported whole (no name).
      if (whole && found) {
        const text = parts.map((part) => part.sep + part.text).join("");
        found("", text.slice(text.indexOf("=") + 1), true);
      }
      return whole ? redactedPair(parts[0]) : out.join("");
    })
    .join("");
}

/** The name/value pairs redactCookie replaces, as it reads them. */
export function cookiePairs(value: string, setCookie: boolean): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  redactCookie(value, setCookie, (name, item) => pairs.push([name, item]));
  return pairs;
}
