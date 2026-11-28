/**
 * URL and credential-header syntax shared by the redaction passes: how the WHATWG parser reads a reference before
 * tokenizing it, and the auth-scheme and auth-param vocabulary of credential headers. Pure functions, no registry.
 */
import { REDACTED, formDecode, percentDecode } from "./redact-keys.js";

/** Headers whose value starts with an auth scheme (RFC 9110 credentials). */
export const AUTH_HEADERS = new Set(["authorization", "proxy-authorization"]);
/** Auth schemes (the IANA registry and common vendor ones) an Authorization header's first token is read as, not a credential. */
export const KNOWN_AUTH_SCHEMES = new Set(["basic", "bearer", "digest", "dpop", "gnap", "hoba", "mutual", "negotiate", "ntlm", "oauth", "privatetoken", "scram-sha-1", "scram-sha-256", "vapid", "concealed", "aws4-hmac-sha256", "ssws", "apikey", "token", "mac", "hawk"]);
/** Digest auth-params that describe the request rather than carry the credential (RFC 7616): never registered by name alone. */
export const DESCRIPTIVE_PARAMS = new Set(["realm", "uri", "algorithm", "qop", "nc", "charset", "userhash"]);
const DESCRIPTIVE_PARAM = new RegExp(`(^|[\\s,])(?:${[...DESCRIPTIVE_PARAMS].join("|")})\\s*=\\s*(?:"(?:[^"\\\\]|\\\\.)*"?|[^\\s,]*)`, "gi");
/** A credential header without its descriptive Digest params (realm="api.example.test"), which name no credential. */
export const withoutDescriptiveParams = (value: string): string => value.replace(DESCRIPTIVE_PARAM, "$1");
/** An auth scheme token and the single credential after it (RFC 9110 credentials in token68 form). */
export const AUTH_SCHEME = /^\s*([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)\s+(\S+)\s*$/;

const utf8Bytes = new TextDecoder("utf-8");

/** The password of a Basic credential, decoded as UTF-8 (RFC 7617) and as atob's Latin-1 byte string when they differ. */
export function basicPasswords(token: string): string[] {
  const attempt = <T>(work: () => T, fallback: T): T => {
    try {
      return work();
    } catch {
      return fallback;
    }
  };
  const latin1 = attempt(() => atob(token), "");
  const utf8 = attempt(() => utf8Bytes.decode(Uint8Array.from(latin1, (char) => char.charCodeAt(0))), latin1);
  return [...new Set([utf8, latin1])].filter((decoded) => decoded.includes(":")).map((decoded) => decoded.slice(decoded.indexOf(":") + 1));
}

/** Splits a query, fragment or form body on & only, as URLSearchParams does: [decoded key (none without =), decoded value, value as written]. */
export function splitParams(raw: string): Array<[string | undefined, string, string]> {
  return raw.split("&").flatMap((part): Array<[string | undefined, string, string]> => {
    if (part === "") return [];
    const eq = part.indexOf("=");
    return eq < 0 ? [[undefined, formDecode(part), part]] : [[formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1)), part.slice(eq + 1)]];
  });
}

/**
 * A reference as the WHATWG parser reads it before tokenizing: every tab and newline removed and leading and trailing
 * C0 controls and spaces stripped (index scans, linear whatever the input). Every rooted and URL test reads this form.
 */
export function urlText(ref: string): string {
  const text = /[\t\n\r]/.test(ref) ? ref.replace(/[\t\n\r]/g, "") : ref;
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 32) start += 1;
  while (end > start && text.charCodeAt(end - 1) <= 32) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}
/** The scheme of a reference (lowercased, with its colon), if it names one. */
export const schemeOf = (ref: string): string | undefined => /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(urlText(ref))?.[0].toLowerCase();

/** A scheme and its colon alone, as a path split at / leaves of a URL value (;access_token=https: then // and the rest of the URL). */
export const BARE_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:$/;

/** For a URL that does not parse (after the parser's whitespace stripping): its scheme and slashes, or the text before : @ ? # \ ; =. */
export function failClosedUrl(ref: string): string {
  const trimmed = urlText(ref);
  const prefix = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*|^[\\/]{2}/.exec(trimmed);
  if (prefix) return prefix[0] + REDACTED;
  const cut = trimmed.search(/[:@?#\\;=]/);
  return cut < 0 ? trimmed : trimmed.slice(0, cut) + REDACTED;
}

/** A dot segment (. or .., percent-encoded or not) in a path as written, its separators read as /. */
export const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
/** The schemes whose paths the WHATWG parser also splits on a backslash. */
export const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

/**
 * The path of a reference as the WHATWG parser tokenizes it, before it drops dot segments: leading and trailing C0
 * controls and spaces and every tab and newline removed, no scheme, authority, query or fragment, and for a special
 * scheme each backslash read as a slash (token=V\..\safe is token=V/../safe).
 */
export function rawPath(ref: string, special: boolean): string {
  const text = urlText(ref);
  const end = text.search(/[?#]/);
  const head = end < 0 ? text : text.slice(0, end);
  const authority = special ? /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?(?:[\\/]{2}[^\\/]*)?/ : /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?(?:\/\/[^/]*)?/;
  const path = head.slice(authority.exec(head)![0].length);
  return special ? path.replace(/\\/g, "/") : path;
}

/**
 * Whether a reference is relative to a base of scheme baseScheme, from its own syntax as the WHATWG parser reads it
 * (after urlText): no scheme and no authority (two slashes, or for a special base any mix of / and \\), or the base's
 * own special scheme without one (https:/token=V under https). Never decided by the host it resolves to.
 */
export function isRelativeRef(ref: string, baseScheme: string | undefined): boolean {
  const text = urlText(ref);
  const scheme = schemeOf(text);
  const special = baseScheme !== undefined && SPECIAL_SCHEMES.has(baseScheme);
  const authority = special ? /^[\\/]{2}/ : /^\/\//;
  if (scheme === undefined) return !authority.test(text);
  return special && scheme === baseScheme && !authority.test(text.slice(scheme.length));
}

const isSpace = (char: string): boolean => char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f" || char === "\v" || /\s/.test(char);
const WRAPPERS = new Set(['"', "'", "[", "]", "{", "}"]);

/**
 * The segments from index from on that start a URL: a scheme segment (https:), or an empty segment before an
 * authority (//host). A start's authority (the empty segment after its scheme and the host) is part of it.
 */
export function tailUrlStarts(segments: string[], from: number): number[] {
  const starts: number[] = [];
  for (let j = from; j < segments.length; j += 1) {
    if (segments[j] === "") {
      starts.push(j);
      j += 1;
    } else if (schemeOf(percentDecode(segments[j]))) {
      starts.push(j);
      if (segments[j + 1] === "") j += 2;
    }
  }
  return starts;
}

/**
 * The plain reading of a credential header (one index scan): pieces split on whitespace, commas and semicolons with
 * no quote state, each without the quotes, brackets and braces around it. No quote, however placed, hides a piece.
 */
export function plainPieces(value: string): string[] {
  const pieces: string[] = [];
  let start = -1;
  for (let index = 0; index <= value.length; index++) {
    const char = value[index];
    if (index === value.length || char === "," || char === ";" || isSpace(char)) {
      if (start >= 0) {
        let from = start;
        let to = index;
        while (from < to && WRAPPERS.has(value[from])) from += 1;
        while (to > from && WRAPPERS.has(value[to - 1])) to -= 1;
        if (to > from) pieces.push(value.slice(from, to));
      }
      start = -1;
    } else if (start < 0) start = index;
  }
  return pieces;
}

const isRunChar = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46 || code === 95 || code === 126 || code === 43 || code === 47 || code === 61;

/**
 * The run reading of a credential header (one index scan): every maximal run of credential characters (letters,
 * digits and - . _ ~ + / =), so no delimiter outside that class hides a value. A name is left out: a run directly
 * followed by : ({access_token:V}), or a name and its = directly followed by its value (key='V', key=(V)); in a run
 * key=V, V is a run too.
 */
export function credentialRuns(value: string): string[] {
  const runs: string[] = [];
  let start = -1;
  for (let index = 0; index <= value.length; index++) {
    if (index < value.length && isRunChar(value.charCodeAt(index))) {
      if (start < 0) start = index;
      continue;
    }
    if (start >= 0) {
      const run = value.slice(start, index);
      const next = value[index];
      const named = next === ":" || (next !== undefined && !isSpace(next) && next !== "," && next !== ";" && /^[A-Za-z_][A-Za-z0-9_.-]*=$/.test(run));
      if (!named) runs.push(run);
      // A name and its value in one run (response=V): the value is a run on its own too.
      const pair = /^[A-Za-z_][A-Za-z0-9_.-]*=(?!=)/.exec(run);
      if (!named && pair && pair[0].length < run.length) runs.push(run.slice(pair[0].length));
    }
    start = -1;
  }
  return runs;
}

/**
 * The quote-aware reading of a credential header (one index scan): its whitespace tokens (trailing commas and
 * semicolons trimmed), their comma and semicolon parts, and each quoted string's content without its escapes, with
 * the name of the param it is the value of. A quoted string opens only at the start of a token or part or right after
 * =, keeps spaces, commas and semicolons inside its piece, and an unclosed one runs to the end.
 */
export function quotedPieces(value: string): { tokens: string[]; parts: string[]; quoted: Array<{ name?: string; text: string }> } {
  const tokens: string[] = [];
  const parts: string[] = [];
  const quoted: Array<{ name?: string; text: string }> = [];
  let tokenStart = -1;
  let partStart = -1;
  for (let index = 0; index <= value.length; index++) {
    const char = value[index];
    const space = index === value.length || isSpace(char);
    if (space || char === "," || char === ";") {
      if (partStart >= 0) parts.push(value.slice(partStart, index));
      partStart = -1;
      if (space && tokenStart >= 0) {
        let end = index;
        while (end > tokenStart && (value[end - 1] === "," || value[end - 1] === ";")) end -= 1;
        tokens.push(value.slice(tokenStart, end));
        tokenStart = -1;
      }
      continue;
    }
    if (tokenStart < 0) tokenStart = index;
    if (partStart < 0) partStart = index;
    if (char !== '"' || (index !== partStart && value[index - 1] !== "=")) continue;
    let end = index + 1;
    while (end < value.length && value[end] !== '"') end += value[end] === "\\" ? 2 : 1;
    const name = value[index - 1] === "=" ? value.slice(partStart, index - 1).trim().toLowerCase() : undefined;
    quoted.push({ ...(name === undefined ? {} : { name }), text: value.slice(index + 1, Math.min(end, value.length)).replace(/\\([\s\S])/g, "$1") });
    // The closing quote is the last character of this piece; an unclosed string ends the value.
    index = Math.min(end, value.length - 1);
  }
  return { tokens, parts, quoted };
}

/**
 * Each JSON container in a credential header (one index scan): a { or [ that starts the value, a token or a part, or
 * follows =, read string-aware to its matching close. A span is undefined when it never closes (the rest of the value).
 */
export function jsonSpans(value: string): Array<string | undefined> {
  const spans: Array<string | undefined> = [];
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char !== "{" && char !== "[") continue;
    const before = index === 0 ? " " : value[index - 1];
    if (!isSpace(before) && before !== "," && before !== ";" && before !== "=") continue;
    let next = index + 1;
    while (next < value.length && isSpace(value[next])) next += 1;
    const follow = value[next] ?? "";
    if (char === "{" ? follow !== '"' && follow !== "}" : !/^[[{"\]\d-]$/.test(follow)) continue;
    let depth = 0;
    let end = index;
    for (; end < value.length; end++) {
      const inner = value[end];
      if (inner === '"') {
        end += 1;
        while (end < value.length && value[end] !== '"') end += value[end] === "\\" ? 2 : 1;
      } else if (inner === "{" || inner === "[") depth += 1;
      else if ((inner === "}" || inner === "]") && --depth === 0) break;
    }
    if (end >= value.length) {
      spans.push(undefined);
      break;
    }
    spans.push(value.slice(index, end + 1));
    index = end;
  }
  return spans;
}

/**
 * A quoted header value or piece without its quotes and escapes (surrounding whitespace trimmed by index, one leading
 * quote required, one trailing quote stripped unless an odd run of backslashes escapes it), or undefined when it does
 * not start with a quote.
 */
export function unquote(value: string): string | undefined {
  let start = 0;
  let end = value.length;
  while (start < end && isSpace(value[start])) start += 1;
  while (end > start && isSpace(value[end - 1])) end -= 1;
  if (value[start] !== '"') return undefined;
  start += 1;
  if (end > start && value[end - 1] === '"') {
    let slashes = 0;
    while (end - 2 - slashes >= start && value[end - 2 - slashes] === "\\") slashes += 1;
    if (slashes % 2 === 0) end -= 1;
  }
  return value.slice(start, end).replace(/\\([\s\S])/g, "$1");
}

/** The JSON string (up to 64 KiB) or integer starting at i, or "" (scanned without a backtracking regex). */
export function jsonScalarAt(text: string, i: number): string {
  if (text[i] !== '"') return /^-?\d{1,64}/.exec(text.slice(i, i + 65))?.[0] ?? "";
  for (let j = i + 1; j < text.length && j - i <= 65_536; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === '"') return text.slice(i, j + 1);
  }
  return "";
}

/** Runs work, or returns fallback when it throws. */
export function safe<T, F>(work: () => T, fallback: F): T | F {
  try {
    return work();
  } catch {
    return fallback;
  }
}

/**
 * How a decoded parameter value is read: as a URL reference when it is rooted as one (a scheme with slashes, a
 * leading slash, ? or #) or the WHATWG parser reads it as an absolute URL (https:u:t=V@host, a leading space or tab,
 * which the parser strips); such an absolute URL with an = is read as a parameter list too ("both", the union of
 * the two readings). Otherwise it is a parameter list when it has an = (email=u@x&access_token=V is a list, whatever
 * @ ? # it holds), a relative reference when it has @ ? or # (u:V@host), else not nested.
 */
export function nestedKind(value: string): "url" | "params" | "both" | undefined {
  // An absolute URL (with a scheme the parser accepts) is a URL first; with an = its list reading is added.
  const text = urlText(value);
  if (schemeOf(text) && safe(() => new URL(value), undefined)) return value.includes("=") ? "both" : "url";
  // Leading C0 controls, spaces, tabs and newlines, which the parser removes, never hide a rooted reference (' //user:t=V@host').
  if (/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/?#]/.test(text)) return "url";
  if (value.includes("=")) return "params";
  return /[@?#]/.test(value) ? "url" : undefined;
}

/**
 * An absolute or scheme-relative URL (an = in its userinfo too), read as the parser reads it (tabs and newlines
 * removed, C0 and spaces stripped): a scheme followed by a slash or two slashes is one even when it does not parse
 * (userinfo with '=' before a host like [bad), so it fails closed instead of being split at =.
 */
/** A URL written with a path or authority after its scheme (https://h, file:/x), or a scheme-relative one (//h). */
export const hasRootedSyntax = (value: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/]{2}/.test(urlText(value));

export function isRootedUrl(value: string): boolean {
  if (hasRootedSyntax(value)) return true;
  const kind = nestedKind(value);
  return (kind === "url" || kind === "both") && safe(() => new URL(value), undefined) !== undefined;
}

/** A credential-header piece the URL collector reads: a rooted URL, or scheme: text that parses as a URL. */
export const isUrlPiece = (text: string): boolean => isRootedUrl(text) || (schemeOf(text) !== undefined && safe(() => new URL(text), undefined) !== undefined);

/**
 * A URL's query and fragment as serialized, an explicit empty ? or # included (url.search and url.hash are "" both
 * for none and for an empty one; the serialization ends with the delimiter only for an empty one).
 */
export function suffixOf(url: URL): string {
  const href = url.href;
  const hash = url.hash || (href.endsWith("#") ? "#" : "");
  const search = url.search || (href.slice(0, href.length - hash.length).endsWith("?") ? "?" : "");
  return search + hash;
}

export function isFormBody(body: string, contentType: string | undefined): boolean {
  if (contentType !== undefined) return /x-www-form-urlencoded/i.test(contentType);
  return /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/.test(body);
}
