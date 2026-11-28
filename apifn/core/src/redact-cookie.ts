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

/** A Set-Cookie field with a quote in an attribute: the cookie's value may be the quoted text, so it is redacted whole. */
const quotedAttribute = (parts: CookiePart[], setCookie: boolean): boolean => setCookie && parts.some(({ text }, index) => index > 0 && text.includes('"'));

const unquote = (text: string): string => text.trim().replace(/^"|"$/g, "");

/**
 * The name/value pairs of a Cookie or Set-Cookie value, as the redactor reads them: each pair under its cookie's
 * name (a part without = has an empty name; a Set-Cookie attribute part belongs to its field's cookie). A part the
 * redactor redacts whole after its first = (an open quote, a field with a quoted attribute, an attribute whose value
 * is not its own syntax) also gives that remainder unquoted, its quoted content and each piece of it between
 * ; , = and whitespace, so whatever a later reader takes as its value is known.
 */
export function cookiePairs(value: string, setCookie: boolean): Array<[string, string]> {
  return cookieFields(value, setCookie).flatMap((parts): Array<[string, string]> => {
    const whole = quotedAttribute(parts, setCookie);
    const firstEq = parts[0].text.indexOf("=");
    const owner = firstEq < 0 ? "" : parts[0].text.slice(0, firstEq).trim();
    return parts.flatMap(({ text, first, open }): Array<[string, string]> => {
      const attribute = setCookie && !first;
      if (text.trim() === "" || (attribute && !open && !whole && isCookieAttribute(text))) return [];
      const eq = text.indexOf("=");
      const name = attribute ? owner : eq < 0 ? "" : text.slice(0, eq).trim();
      const rest = text.slice(eq + 1).trim();
      if (!open && !whole && !attribute) return [[name, rest], [name, unquote(rest)]];
      const close = rest.indexOf('"', 1);
      const quoted = rest.startsWith('"') ? rest.slice(1, close < 0 ? undefined : close) : rest;
      const pieces = rest.split(/[;,=\s]+/).map(unquote);
      return [rest, unquote(rest), quoted, ...pieces].map((item): [string, string] => [name, item]);
    });
  });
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
 * Set-Cookie field with a quote in an attribute is redacted after its first =.
 */
export function redactCookie(value: string, setCookie: boolean): string {
  return cookieFields(value, setCookie)
    .map((parts) => {
      if (quotedAttribute(parts, setCookie)) return redactedPair(parts[0]);
      return parts
        .map((part) =>
          !part.open && (part.text.trim() === "" || (setCookie && !part.first && isCookieAttribute(part.text))) ? part.sep + part.text : redactedPair(part),
        )
        .join("");
    })
    .join("");
}
