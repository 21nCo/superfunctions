/**
 * Credential headers: `Authorization` and every other header whose name is a credential name. Started from ApiFn's
 * scheme capture and Basic password derivation (`apifn/core/src/redact-text.ts`, `redact-syntax.ts`, with API-80).
 */

import { isOpaque, isSchemeName, LITERALS, SCHEME_NAMES, type Finding } from "../rules/keys.js";
import type { View } from "../rules/escapes.js";
import { MAX_VALUE_LENGTH } from "../registry.js";
import type { Work } from "../work.js";
import { base64View, fromView } from "./encoded.js";

/** The finding of a token after `Bearer` in a credential header or cookie: a credential however short. */
interface BearerFinding extends Finding {
  bearer?: true;
}
const BEARER: Pick<BearerFinding, "bearer"> = { bearer: true };
/** Whether a finding is marked as a Bearer token by the HTTP rules. */
export const isBearerToken = (finding: BearerFinding): boolean => finding.bearer === true;

const BASIC_PREFIX = /^basic[ \t]+/i;
const BASE64_START = /^[A-Za-z0-9+/_-]{3,}={0,2}/;
// RFC 7617 allows no control character in a user name or password.
const CONTROL = /[\x00-\x1f\x7f]/;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The `user:password` pairs a Basic credential (base64, with or without its scheme) may stand for: read as UTF-8 (RFC
 * 7617) and, when that differs, as Latin-1. The `confirmed` flag indicates that the input uses the Basic scheme.
 */
function basicPairs(credential: string, work: Work, confirmed: boolean): string[] {
  work.step(Math.min(credential.length, 16));
  const bare = credential.replace(BASIC_PREFIX, "");
  const token = BASE64_START.exec(bare)?.[0];
  if (token === undefined || (!confirmed && bare[token.length] === ".")) return [];
  // One native pass that decodes four characters at a time.
  work.step(Math.ceil(token.length / 4));
  let latin1: string;
  try {
    latin1 = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return [];
  }
  if (!latin1.includes(":") || CONTROL.test(latin1) || (!confirmed && /^\s*[{["]/.test(latin1))) return [];
  const decoded = utf8.decode(Uint8Array.from(latin1, (char) => char.charCodeAt(0)));
  return [...new Set(decoded.includes("\uFFFD") ? [latin1] : [decoded, latin1])];
}

const passwordOf = (pair: string): string => pair.slice(pair.indexOf(":") + 1);

/** The passwords of those pairs. */
export const basicPasswords = (credential: string, work: Work, confirmed = false): string[] =>
  basicPairs(credential, work, confirmed).map(passwordOf);

// The token is looked at, not taken, so a rejected one that is itself a label (`Basic basic dXNl…`) is read as one.
// Accept folded lines and decoded whitespace. Require padding for a token of three characters.
const BASIC_LABEL = /\bbasic(?=([ \t\0]+(?:\r?\n[ \t]+)?|\r?\n[ \t]+)([A-Za-z0-9+/_-]{4,}={0,2}|[A-Za-z0-9+/_-]{3}=))/gi;
// A quoted base64 string that decodes to printable `user:password` (nos's detector).
const QUOTED_PAIR = /(["'`])(?=([A-Za-z0-9+/]{12,}={0,2})\\{0,7}\1)/g;
const PRINTABLE_PAIR = /^[\x20-\x7e]+$/;
// Patterns used to distinguish ordinary words from encoded credentials.
const WORDS = /^(?:[A-Z]?[a-z]+|[A-Z]+)(?:[-_/](?:[A-Z]?[a-z]+|[A-Z]+))*$/;
const JOINED_WORDS = /^(?:[A-Z][a-z]+)+[A-Z]*$/;
const PRINTABLE_CREDENTIAL = /^[^\p{C}:]+:\P{C}+$/u;

/**
 * Whether a token spelled like a word (`Yjphcndz`) is a credential all the same: an encoder writes it exactly so, and
 * it holds a printable user name and password. Next to no word does.
 */
function encodesPair(token: string, pairs: readonly string[]): boolean {
  const base64 = token.replace(/-/g, "+").replace(/_/g, "/");
  return pairs.some((pair) => PRINTABLE_CREDENTIAL.test(pair)) && btoa(atob(base64)).replace(/=+$/, "") === base64;
}

/**
 * Basic credentials in a view's text, under any spelling of the scheme or as a bare quoted `user:password` pair, as
 * findings of the view's source. A credential written with escapes is found and remembered whole. A bare pair may be
 * any encoded text with a colon, so it is a `guess`, and one too long to remember is only hidden.
 */
export function basicFindings(source: View, work: Work): Finding[] {
  const view = base64View(source, work);
  const { text } = view;
  const found: Finding[] = [];
  work.step(2 * text.length);
  for (const match of text.matchAll(BASIC_LABEL)) {
    const token = match[2];
    work.step(token.length);
    const generated = isOpaque(token) && /\d/.test(token) && /[a-z]/.test(token) && /[A-Z]/.test(token);
    if (!generated) {
      const pairs = basicPairs(token, work, true);
      // Two words written as one nearly always read as Latin-1 only.
      const prose = WORDS.test(token) || (pairs.length === 1 && JOINED_WORDS.test(token) && !PRINTABLE_PAIR.test(passwordOf(pairs[0])));
      if (pairs.length === 0 || (prose && !encodesPair(token, pairs))) continue;
    }
    const start = match.index! + match[0].length + match[1].length;
    found.push({ span: [start, start + token.length], capture: true, basic: true });
  }
  for (const match of text.matchAll(QUOTED_PAIR)) {
    const token = match[2];
    work.step(token.length);
    // Check the base64 length and padding.
    if (token.length % 4 !== 0 && !token.endsWith("=")) continue;
    if (!basicPasswords(token, work, true).some((password) => password !== "" && PRINTABLE_PAIR.test(password))) continue;
    found.push({ span: [match.index! + 1, match.index! + 1 + token.length], capture: token.length <= MAX_VALUE_LENGTH, guess: true });
  }
  return fromView(view, found);
}

// Request metadata parameters in Digest, request signatures and OAuth 1.0.
const DESCRIPTIVE = new Set([
  "realm", "uri", "algorithm", "qop", "nc", "charset", "userhash", "headers", "signedheaders", "oauth_signature_method", "oauth_version",
]);
// Those that hold a time, when they do.
const TIMES = new Set(["created", "expires", "oauth_timestamp"]);
const describes = (name: string, text: string): boolean =>
  DESCRIPTIVE.has(name.toLowerCase()) || (TIMES.has(name.toLowerCase()) && /^[\d.]+$/.test(text));
// The header names a request signature covers (`SignedHeaders=host;x-amz-date`), each any HTTP token (RFC 9110): the `;`
// in it starts no new parameter.
const SIGNED_HEADERS = /(?<![\w-])signedheaders=[\w!#$%&'*+.^`|~-]+(?:;[\w!#$%&'*+.^`|~-]+)*(?=[\s,]|$)/gi;
// The name of a quoted parameter that is more than a plain word, and so reads as a part of its own (`keyId="…"`).
const PARAMETER_NAME = /^(?:keyid|oauth_[a-z_]+)$/i;
const PIECE = /[^\s,;"'\\()<>[\]{}|]+/g;
const PARAMETER = /^([A-Za-z][\w-]*)=(?!=*$)/;
// A scheme and what separates it from its credential: blanks and folds, written or escaped (NUL is one decoded).
const SCHEME = /^([A-Za-z][\w-]*)(?:[ \t\r\n\0]|\\+[nrt])+/;
const BEARER_VALUE = /^[^\s,;"'\\]+/;
// A scheme later in the value, where repeated fields were joined (`Bearer …, Bearer …`): the comma before it, if any, the
// scheme and the word after it. No scheme starts behind a backslash, so a run of escaped breaks is read once.
const LATER_SCHEME = /(,\s*)?(?<![\w\\-])([A-Za-z][\w-]*)(?:[ \t\r\n\0]|\\+[nrt])+(?=([^\s\0,;"'\\]+))/g;
const FIELD_END = /(?:[\s\0]|\\+[nrt])*(?=,|$)/y;
// A field may end in quotes. Check its boundaries when the token itself is spelled like a scheme.
const BEFORE_FIELD = /(?<=(?:^|[,;:=&|"'([{\r\n\0])[ \t]*)/y;
const AFTER_FIELD = /(?:[\s\0"']|\\+[nrt"'])*(?=[,;\]}]|$)/y;
const matchesAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};
// A quoted string, with the parameter name before it if any, read in order so text in one string never names the next.
const QUOTED = /(?:(?<![\w-])([A-Za-z][\w-]*)[ \t]*=[ \t]*)?"((?:[^"\\]|\\[^])*)(?:(")|\\?$)/g;

/**
 * Classifies request metadata for the credential scan while preserving offsets in the original value.
 */
const withoutDescriptions = (value: string): string =>
  value.replace(SIGNED_HEADERS, (written) => " ".repeat(written.length)).replace(QUOTED, (written: string, name: string | undefined, text: string, closed?: string) => {
    if (!name) return written;
    const named = written.indexOf('"');
    if (!describes(name, text)) return PARAMETER_NAME.test(name) ? " ".repeat(named) + written.slice(named) : written;
    const blank = closed ? written.length : written.lastIndexOf(text) + text.length - text.trimStart().replace(/^[^\s,;]+/, "").length;
    return " ".repeat(blank) + written.slice(blank);
  });

/**
 * The credential after each scheme later in a value: after `Bearer` anywhere, and after a comma, in an `authorization`
 * header, after any scheme the engine knows.
 */
export function laterCredentials(value: string, marker: string, work: Work, authorization = false, written = value): Finding[] {
  work.step(value.length);
  const found: Finding[] = [];
  for (const match of value.matchAll(LATER_SCHEME)) {
    const scheme = match[2].toLowerCase();
    if (scheme !== "bearer" && !(authorization && match[1] !== undefined && SCHEME_NAMES.has(scheme))) continue;
    const token = match[3];
    const from = match.index! + match[0].length;
    // Parse parameter values separately.
    if (PARAMETER.test(token) || (token.endsWith("=") && value[from + token.length] === '"')) continue;
    if (token === marker || LITERALS.has(token)) continue;
    const to = from + token.length;
    if (isSchemeName(token)) {
      // After Bearer, even a scheme word can end the field. Check before descriptions were blanked.
      const fieldStart = match.index! + (match[1]?.length ?? 0);
      const field = matchesAt(BEFORE_FIELD, written, fieldStart) && matchesAt(AFTER_FIELD, written, to);
      if (scheme !== "bearer" || !(field || matchesAt(FIELD_END, written, to))) continue;
    }
    found.push({ span: [from, to], capture: true, ...(scheme === "basic" ? { basic: true } : {}), ...(scheme === "bearer" ? BEARER : {}) });
  }
  return found;
}

/**
 * Redacts a credential header and collects credential spans for later matching. The `judged` callback classifies
 * candidate captures.
 */
export function credentialHeaderFindings(name: string, value: string, marker: string, work: Work, judged = (_text: string): boolean => true): Finding[] {
  work.step(6 * value.length + 1);
  let start = value.search(/\S/);
  if (start < 0) return [];
  const end = value.trimEnd().length;
  const basic = BASIC_PREFIX.test(value.slice(start, end)) ? { basic: true } : {};
  // Blanks may be before a fold, so what a scheme labels is read from the scheme on.
  const first = start;
  const labelled = SCHEME.exec(value.slice(first, end));
  const authorization = /^(?:proxy-)?authorization$/i.test(name.trim());
  if (authorization) {
    const scheme = /^([A-Za-z][\w-]*)(?:[ \t]+|$)/.exec(value.slice(start, end));
    if (scheme && SCHEME_NAMES.has(scheme[1].toLowerCase())) start += scheme[0].length;
  }
  if (start >= end) return [];
  const whole = value.slice(start, end);
  const found: Finding[] = [{ span: [start, end], capture: whole !== marker && !LITERALS.has(whole) && judged(whole), ...basic }];
  // What follows a scheme, folded or in another header too, is the credential, whatever it looks like. Outside an
  // authorization header only `Bearer` is certain to be a scheme.
  const known = labelled?.[1].toLowerCase() ?? "";
  if (labelled && (known === "bearer" || (authorization && SCHEME_NAMES.has(known)))) {
    const from = first + labelled[0].length;
    const token = known === "bearer" ? BEARER_VALUE.exec(value.slice(from, end))?.[0].length : undefined;
    for (const to of new Set([end, from + (token ?? end - from)])) {
      const text = value.slice(from, to);
      if (text !== marker && !LITERALS.has(text)) found.push({ span: [from, to], capture: true, ...(known === "basic" ? { basic: true } : {}), ...(to - from === token ? BEARER : {}) });
    }
  }
  const parts = withoutDescriptions(whole);
  for (const { span, ...rest } of laterCredentials(parts, marker, work, authorization, whole)) found.push({ ...rest, span: [start + span[0], start + span[1]] });
  for (const match of parts.matchAll(PIECE)) {
    let from = start + match.index!;
    const to = from + match[0].length;
    const parameter = PARAMETER.exec(match[0]);
    if (parameter) from += parameter[0].length;
    const piece = value.slice(from, to);
    const plain = (parameter !== null && describes(parameter[1], piece)) || /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)[:=.]*$/.test(piece) || isSchemeName(piece) || marker.includes(piece);
    if (!plain && judged(piece)) found.push({ span: [from, to], capture: true, ...basic });
  }
  return found;
}

// Detect JSON syntax when selecting credential rules for a decoded value.
const JSON_TEXT = /[{[]\s*\\*"/;

/** The parts of a credential header's or cookie's value to remember in one of its decoded spellings. */
export function decodedParts(name: string, value: string, marker: string, work: Work, judged?: (text: string) => boolean): Finding[] {
  work.step(value.length);
  return JSON_TEXT.test(value) ? laterCredentials(value, marker, work) : credentialHeaderFindings(name, value, marker, work, judged);
}
