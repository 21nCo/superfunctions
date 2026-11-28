/**
 * URL and credential-header syntax shared by the redaction passes: how the WHATWG parser reads a reference before
 * tokenizing it, and the auth-scheme and auth-param vocabulary of credential headers. Pure functions, no registry.
 */
import { REDACTED, formDecode } from "./redact-keys.js";

/** Headers whose value starts with an auth scheme (RFC 9110 credentials). */
export const AUTH_HEADERS = new Set(["authorization", "proxy-authorization"]);
/** Auth schemes (the IANA registry and common vendor ones) an Authorization header's first token is read as, not a credential. */
export const KNOWN_AUTH_SCHEMES = new Set(["basic", "bearer", "digest", "dpop", "gnap", "hoba", "mutual", "negotiate", "ntlm", "oauth", "privatetoken", "scram-sha-1", "scram-sha-256", "vapid", "concealed", "aws4-hmac-sha256", "ssws", "apikey", "token", "mac", "hawk"]);
/** Digest auth-params that describe the request rather than carry the credential (RFC 7616): never registered by name alone. */
export const DESCRIPTIVE_PARAMS = new Set(["realm", "uri", "algorithm", "qop", "nc", "charset", "userhash"]);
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

/** The tokens of a credential header split on whitespace and commas, by one index scan (a long comma run is linear). */
export function splitTokens(value: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let index = 0; index <= value.length; index++) {
    const separator = index === value.length || value[index] === "," || /\s/.test(value[index]);
    if (separator && start >= 0) {
      tokens.push(value.slice(start, index));
      start = -1;
    } else if (!separator && start < 0) start = index;
  }
  return tokens;
}
