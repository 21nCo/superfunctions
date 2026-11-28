/**
 * Cookie and Set-Cookie parsing for the ApiFn redaction engine (API-41): every cookie value is redacted and
 * registered, well-formed Set-Cookie attributes stay, and a field whose quoting is unbalanced is redacted whole.
 * Split from redact.ts, which owns the engine. Every function is linear.
 */

import { REDACTED, isCookieAttribute } from "./redact-keys.js";

/** A cookie part, the separator before it, and whether it is a cookie's first pair (Set-Cookie: Path=V names a cookie Path). */
type CookiePart = { text: string; sep: string; first: boolean };
/** An RFC 6265 cookie name (an HTTP token). */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Splits on every ; (quotes never protect one, as in RFC 6265 parsing); Set-Cookie also splits fields joined by a
 * line break, or by a comma before another name=value, each starting a new cookie.
 */
function cookieParts(value: string, setCookie: boolean): CookiePart[] {
  const parts: CookiePart[] = [];
  let start = 0;
  let sep = "";
  let first = true;
  for (let i = 0; i <= value.length; i += 1) {
    const c = value[i];
    if (i < value.length && c !== ";" && !(setCookie && (c === "," || c === "\n"))) continue;
    if (c === "," && !/^[^;,]*=/.test(value.slice(i + 1, i + 4097))) continue;
    parts.push({ text: value.slice(start, i), sep, first });
    first = c === "," || c === "\n";
    sep = c ?? "";
    start = i + 1;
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

/** A Set-Cookie field with a quote left open in a part, or a quote in an attribute: a quoted value may span a ; there. */
const unbalancedField = (parts: CookiePart[]): boolean =>
  parts.some(({ text }, index) => (text.split('"').length - 1) % 2 === 1 || (index > 0 && text.includes('"')));

/**
 * The name/value pairs of a Cookie or Set-Cookie value; a part without = is a value with an empty name. An
 * unbalanced Set-Cookie field gives everything after its first = and every part's unquoted value.
 */
export function cookiePairs(value: string, setCookie: boolean): Array<[string, string]> {
  return cookieFields(value, setCookie).flatMap((parts): Array<[string, string]> => {
    if (setCookie && unbalancedField(parts)) {
      const whole = parts.map(({ text, sep }, index) => (index === 0 ? text : sep + text)).join("");
      const values = parts.map(({ text }) => text.slice(text.indexOf("=") + 1).trim().replace(/^"|"$/g, ""));
      const rest = whole.slice(whole.indexOf("=") + 1).trim();
      // A quoted value runs to its closing quote across any ; (or to the end when it is left open).
      const quoted = rest.startsWith('"') ? rest.slice(1, rest.indexOf('"', 1) < 0 ? undefined : rest.indexOf('"', 1)) : rest;
      return [rest, quoted, ...values].map((item): [string, string] => ["", item]);
    }
    return parts.flatMap(({ text, first }): Array<[string, string]> => {
      const eq = text.indexOf("=");
      const name = eq < 0 ? "" : text.slice(0, eq).trim();
      if (text.trim() === "" || (setCookie && !first && isCookieAttribute(text))) return [];
      return [[name, text.slice(eq + 1).trim()]];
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
 * that is not a token) is redacted whole, and an unbalanced Set-Cookie field is redacted after its first =.
 */
export function redactCookie(value: string, setCookie: boolean): string {
  return cookieFields(value, setCookie)
    .map((parts) => {
      if (setCookie && unbalancedField(parts)) return redactedPair(parts[0]);
      return parts
        .map((part) => (part.text.trim() === "" || (setCookie && !part.first && isCookieAttribute(part.text)) ? part.sep + part.text : redactedPair(part)))
        .join("");
    })
    .join("");
}
