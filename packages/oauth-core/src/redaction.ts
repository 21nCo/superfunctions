const REDACTED = "[REDACTED]";

const SECRET_KEYS = new Set([
  "api_key",
  "auth_code",
  "authorization",
  "authorization_code",
  "bearer",
  "client_secret",
  "code",
  "code_verifier",
  "cookie",
  "credential",
  "credentials",
  "nonce",
  "oauth_code",
  "oauth_state",
  "password",
  "pkce",
  "pkce_verifier",
  "secret",
  "session",
  "session_id",
  "state",
  "token",
]);
// Embedded absolute URLs and `key=value` / `key: value` assignments are found
// only where a run of scheme or key characters starts (the `lead` group), so
// each run is scanned once and long runs such as `a-a-a-…` stay linear.
const EMBEDDED_URL = /(^|[^a-z0-9+.-])([a-z0-9+.-]+:\/{1,2}[^\s<>"']+)/gi;
// A scheme run and its slashes, tried once per run as in EMBEDDED_URL.
const SCHEME_RUN = /(^|[^a-z0-9+.-])([a-z0-9+.-]+):[/\\]+/gi;
const SCHEME_START = /(?:^|[+.-])[a-z]/i;
// Whether a kept text hash route is being redacted. A route inside it is not
// kept again but masked as a continued value, so nested routes never recurse
// past one level and the redaction stays linear.
let inKeptRoute = false;
// Whether the text being redacted is below the last decode layer, so a key
// in it may be decoded once (`%63ode`). At the last layer only raw keys count.
let keysDecodable = true;
// An authorization key run as AUTHORIZATION_ASSIGNMENT reads it, so a
// prefixed header (`x-authorization`, `1-authorization`) is one too.
const AUTHORIZATION_KEY = /\b(?:proxy[-_])?authorization$/i;
// HTTP authentication schemes whose credentials follow the scheme name.
const AUTHORIZATION_SCHEME =
  /^(?:basic|bearer|digest|dpop|gnap|hoba|mutual|negotiate|ntlm|oauth|privatetoken|scram-sha-1|scram-sha-256|vapid|concealed|aws4-hmac-sha256|hawk|mac|token)$/i;
const LINE_BREAK = /[\r\n]/g;
// Schemes the URL parser gives an authority after any run of slashes.
const SPECIAL_SCHEMES = new Set(["ftp", "file", "http", "https", "ws", "wss"]);
// Spaces between a key's `=` and an opening quote, raw or form-encoded.
const QUOTE_PADDING = /(?:[ \t+]|%20|%09)*/y;
const RAW_QUOTE_PADDING = /[ \t]*/y;
// A URL's scheme, slashes and authority, up to its path, query or fragment.
const URL_AUTHORITY = /^[^:]*:[/\\]*[^/\\?#]*/;
const ASSIGNMENT_KEY = /(^|[^a-z0-9_-])([a-z0-9_-]+)["']?\s*[=:]/gi;
// A credential value: a quoted string, or unquoted text that ends where a run
// of whitespace, `,` or `;` is followed by the next letter-led `key=` or
// `key:`. `&`, `#` and digit- or punctuation-led look-alikes such as `;0=` do
// not end it, so a credential containing them is masked whole. A separator run
// is consumed whole and tested once.
const UNQUOTED_VALUE =
  String.raw`(?:[^\r\n \t,;]|[ \t,;]+(?![ \t,;])(?![a-z][a-z0-9_-]*\b["']?\s*[=:]))+?(?=[ \t,;]+[a-z][a-z0-9_-]*\b["']?\s*[=:]|[\r\n]|$)`;
// The leading whitespace is taken whole (an atomic group), so a value is never
// retried from inside its padding. A value that starts with `,` or `;` owns
// that run and the text after it, even a `key=` look-alike (`password=;a=b`).
const CREDENTIAL_VALUE = new RegExp(
  String.raw`(?=(\s*))\1(?:("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|"(?:\\.|[^"\\])*(?=[\r\n]|$)|'(?:\\.|[^'\\])*(?=[\r\n]|$)|(?:[,;][ \t,;]*)?${UNQUOTED_VALUE})`,
  "iy",
);
// Scans text glued to a closing quote: a line break, or the next key.
const GLUED_SCAN = /([\r\n])|(^|[^a-z0-9_-])([a-z0-9_-]+)["']?\s*[=:]/gi;
/**
 * URL parameter values are decoded at most this many times: once by the URL
 * parser (or form decoding of a relative URL) and once more for a
 * percent-encoded redirect value nested inside it. A URL found at the last
 * layer has its query scanned as raw text, without a third decode.
 */
const MAX_DECODE_LAYERS = 2;
const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;
const PERCENT_ESCAPE_RUN = /(?:%[0-9a-f]{2})+/gi;
// A `key=value` parameter of a form-encoded fragment (`#token=…&state=…`).
const FORM_PARAMETER = /^[^=?/#\s]+=/;
const RELATIVE_URL_REFERENCE = /^\.{0,2}\/(?!\/)\S*$/;
const LONE_SURROGATE = /[\uD800-\uDFFF]/;
// Whitespace, which the URL parser removes (tab, line breaks) or encodes
// (spaces), gluing the text after it onto the URL.
const URL_WHITESPACE = /\s/;
// Characters that end a raw URL parameter key when walking back over it.
const PARAMETER_KEY_DELIMITERS = "&?#=:/;\"' \t\r\n";

export interface OAuthRedactionOptions {
  maxDepth?: number;
  maxArrayEntries?: number;
  maxObjectEntries?: number;
  maxStringLength?: number;
  /** Replacement emitted for credential values. Defaults to `[REDACTED]`. */
  redactionMarker?: string;
}

export type OAuthRedactedValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | OAuthRedactedValue[]
  | { [key: string]: OAuthRedactedValue }
  | ((...args: never[]) => unknown);

/**
 * Redacts OAuth/session credentials and bounds diagnostic values before they
 * reach logs, CLI reports, test artifacts, or inspector event streams.
 */
export function redactOAuthValue(
  value: unknown,
  options: OAuthRedactionOptions = {},
): OAuthRedactedValue {
  return redact(value, {
    maxDepth: options.maxDepth ?? 8,
    maxArrayEntries: normalizeEntryLimit(
      options.maxArrayEntries ?? 100,
      "maxArrayEntries",
    ),
    maxObjectEntries: normalizeEntryLimit(
      options.maxObjectEntries ?? 100,
      "maxObjectEntries",
    ),
    maxStringLength: options.maxStringLength ?? 2_048,
    redactionMarker: options.redactionMarker ?? REDACTED,
  }, 0, new WeakSet()) as OAuthRedactedValue;
}

function redact(
  value: unknown,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (depth > options.maxDepth) return "[TRUNCATED]";
  if (typeof value === "string") {
    return redactString(value, options.maxStringLength, options.redactionMarker);
  }
  if (!value || typeof value !== "object") return value;
  if (value instanceof URL) {
    return redactUrl(value, options.maxStringLength, options.redactionMarker);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (ancestors.has(value)) return "[CIRCULAR]";
  ancestors.add(value);
  try {
    return redactObject(value, options, depth, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

function redactObject(
  value: object,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (Array.isArray(value)) return redactArray(value, options, depth, ancestors);
  if (value instanceof Map) return redactMap(value, options, depth, ancestors);
  if (value instanceof Set) return redactSet(value, options, depth, ancestors);
  let isError: boolean | undefined;
  const enumerable = redactRecord(
    value as Record<string, unknown>,
    options,
    depth,
    ancestors,
    () => (isError ??= isErrorObject(value)),
  );
  return value instanceof Error
    ? redactError(value, enumerable, options.maxStringLength, options.redactionMarker)
    : enumerable;
}

function redactArray(
  value: unknown[],
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
): unknown[] {
  const entries = value
    .slice(0, options.maxArrayEntries)
    .map((entry) => redact(entry, options, depth + 1, ancestors));
  if (value.length > options.maxArrayEntries) entries.push("[TRUNCATED]");
  return entries;
}

function redactMap(
  value: Map<unknown, unknown>,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
): { type: "Map"; entries: unknown[][] } {
  const entries: unknown[][] = [];
  if (options.maxArrayEntries > 0) {
    for (const [key, entry] of value) {
      entries.push([
        redact(key, options, depth + 1, ancestors),
        typeof key === "string"
          ? redactField(key, () => entry, options, depth, ancestors, () => false)
          : redact(entry, options, depth + 1, ancestors),
      ]);
      if (entries.length >= options.maxArrayEntries) break;
    }
  }
  if (value.size > options.maxArrayEntries) entries.push(["[TRUNCATED]", "[TRUNCATED]"]);
  return { type: "Map", entries };
}

function redactSet(
  value: Set<unknown>,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
): { type: "Set"; values: unknown[] } {
  const values: unknown[] = [];
  if (options.maxArrayEntries > 0) {
    for (const entry of value) {
      values.push(redact(entry, options, depth + 1, ancestors));
      if (values.length >= options.maxArrayEntries) break;
    }
  }
  if (value.size > options.maxArrayEntries) values.push("[TRUNCATED]");
  return { type: "Set", values };
}

function normalizeEntryLimit(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${name} must be finite`);
  }
  return Math.max(0, Math.floor(value));
}

function redactRecord(
  value: Record<string, unknown>,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
  isError: () => boolean = () => false,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  let retained = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (retained >= options.maxObjectEntries) {
      defineEnumerable(redacted, nextTruncationMarker(redacted), "[TRUNCATED]");
      break;
    }
    defineEnumerable(
      redacted,
      key,
      redactField(key, () => value[key], options, depth, ancestors, isError),
    );
    retained += 1;
  }
  return redacted;
}

/**
 * Redacts one field, reading it at most once. Secret-keyed fields other than
 * `code` are never read, so their getters never run. A `code` is read once
 * and that same value is classified and emitted: a numeric `code`, or the
 * `code` of an `Error` (Node system errors and `OAuthCoreError`), is a
 * diagnostic identifier rather than an OAuth authorization code and is
 * redacted as an ordinary value.
 */
function redactField(
  key: string,
  readValue: () => unknown,
  options: Required<OAuthRedactionOptions>,
  depth: number,
  ancestors: WeakSet<object>,
  isError: () => boolean,
): unknown {
  if (!isSecretKey(key)) return redact(readValue(), options, depth + 1, ancestors);
  if (normalizeKey(key) !== "code") return options.redactionMarker;
  const value = readValue();
  return typeof value === "number" || isError()
    ? redact(value, options, depth + 1, ancestors)
    : options.redactionMarker;
}

function nextTruncationMarker(value: Record<string, unknown>): string {
  let marker = "[TRUNCATED]";
  let suffix = 0;
  while (Object.hasOwn(value, marker)) {
    suffix += 1;
    marker = `[TRUNCATED_${suffix}]`;
  }
  return marker;
}

function defineEnumerable(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function redactError(
  value: Error,
  enumerable: Record<string, unknown>,
  maxStringLength: number,
  redactionMarker: string,
): Record<string, unknown> {
  return {
    ...enumerable,
    name: redactString(value.name, maxStringLength, redactionMarker),
    message: redactString(value.message, maxStringLength, redactionMarker),
    ...(value.stack
      ? { stack: redactString(value.stack, maxStringLength, redactionMarker) }
      : {}),
  };
}

function redactUrl(url: URL, maxLength: number, redactionMarker: string): string {
  // Its href takes the whole-URL path, so a quoted credential is masked whole.
  const redacted = redactWholeUrl(url.href, redactionMarker, 0) ?? redactUrlValue(url, redactionMarker, 0);
  return truncate(redacted, maxLength);
}

function redactString(
  value: string,
  maxLength: number,
  redactionMarker: string,
): string {
  return truncate(redactText(value, redactionMarker, 0), maxLength);
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/**
 * Redacts one string at a decode depth: a whole absolute URL, a whole relative
 * URL reference, or free text with embedded absolute URLs and `key=value` or
 * `key: value` assignments.
 */
function redactText(value: string, redactionMarker: string, depth: number): string {
  const outer = keysDecodable;
  keysDecodable = depth < MAX_DECODE_LAYERS;
  try {
    const redactedUrl = maybeRedactUrl(value, redactionMarker, depth);
    if (redactedUrl !== undefined) return redactedUrl;
    if (isRelativeUrlReference(value)) {
      return redactRelativeUrl(value, redactionMarker, depth);
    }
    return redactFreeText(value, redactionMarker, depth);
  } finally {
    keysDecodable = outer;
  }
}

/**
 * The start of the URL scheme in a run of scheme characters, as base's
 * `\b[a-z]` read it: the first letter at the start of the run or after `+`,
 * `.` or `-`. Digits or punctuation before it are kept as text
 * (`2.https://…`); a letter after a digit (`1https:/…`) starts no scheme, and
 * `demo-https:` is the scheme `demo-https`. Returns -1 when there is none.
 */
function findSchemeStart(candidate: string): number {
  const colon = candidate.indexOf(":");
  const match = SCHEME_START.exec(candidate.slice(0, colon));
  if (match === null) return -1;
  return match.index + match[0].length - 1;
}

/**
 * Where the first URL in an embedded URL candidate starts: its first scheme
 * run, or, when that run holds no scheme (`42:/cb?next=https://…`), the next
 * scheme run inside the candidate that does. The candidate is walked forward
 * once, so the search stays linear.
 */
function findEmbeddedSchemeStart(candidate: string): number {
  const first = findSchemeStart(candidate);
  if (first !== -1) return first;
  const schemeRun = new RegExp(SCHEME_RUN.source, SCHEME_RUN.flags);
  schemeRun.lastIndex = candidate.indexOf(":") + 1;
  for (let match = schemeRun.exec(candidate); match !== null; match = schemeRun.exec(candidate)) {
    const offset = findSchemeStart(`${match[2]}:`);
    if (offset !== -1) return match.index + match[1].length + offset;
    // The run's last slash can lead the next run (`7:/https://`).
    schemeRun.lastIndex -= 1;
  }
  return -1;
}

function redactFreeText(value: string, redactionMarker: string, depth: number, closeMode: CloseMode = "text"): string {
  if (!value.includes(":/")) {
    const lines = redactAuthorizationLines(value, redactionMarker, closeMode);
    return redactAssignments(lines, redactionMarker, [], undefined, true, closeMode);
  }
  // An embedded URL ends at a quote, so a quoted credential in its query
  // (`?%74oken="a&b"`) is masked whole first, as in a whole URL. Embedded
  // userinfo is removed before that, so a quote inside it cannot hide its `@`.
  const decided = new Set<number>();
  const text = maskQuotedCredentials(
    stripEmbeddedUserinfo(value, depth, "text", redactionMarker),
    redactionMarker,
    depth,
    "text",
    decided,
  );
  const urlSpans: UrlSpan[] = [];
  let redacted = "";
  let cursor = 0;
  for (const match of text.matchAll(EMBEDDED_URL)) {
    const lead = match[1];
    const candidate = match[2];
    const schemeStart = findEmbeddedSchemeStart(candidate);
    if (schemeStart === -1) continue;
    const urlStart = (match.index ?? 0) + lead.length + schemeStart;
    if (urlStart < cursor) continue;
    const url = maybeRedactUrl(candidate.slice(schemeStart), redactionMarker, depth);
    if (url === undefined) continue;
    const urlEnd = urlStart + candidate.length - schemeStart;
    redacted += text.slice(cursor, urlStart);
    urlSpans.push(describeUrlSpan(url, redacted.length));
    redacted += url;
    cursor = urlEnd;
    const trailing = laterEnd(
      findTrailingCredential(text, urlStart, urlEnd, redactionMarker, depth, false, decided),
      findContinuedCredential(text, urlStart, urlEnd, redactionMarker, decided),
    );
    if (trailing !== undefined) {
      redacted += redactTrailingCredential(text, urlEnd, trailing, redactionMarker);
      cursor = trailing.end;
    }
  }
  // The assignment scan also reads the redacted URLs, as base's text scan
  // did: an assignment in a URL's host, path or raw query text (`;token=…`,
  // `view;state=…`) masks its value through the free-text extent, which can
  // run past the URL's end. Only the URL's own structure is skipped: its
  // scheme, its port and its query parameter keys, whose values the URL
  // redaction already masked up to the next `&`. Authorization lines are
  // masked last, as base did after its URL pass, so an `#authorization=…`
  // fragment the URL redaction removed no longer swallows the public text
  // after the URL, while a line outside a URL is still masked to its end.
  return redactAuthorizationLines(
    redactAssignments(redacted + text.slice(cursor), redactionMarker, urlSpans, undefined, false, closeMode),
    redactionMarker,
    closeMode,
  );
}

/** Offsets of a redacted URL inside the text the assignment scan reads. */
interface UrlSpan {
  start: number;
  end: number;
  authorityStart: number;
  authorityEnd: number;
  /** Offset of the `?` that starts the query, or -1. */
  queryStart: number;
}

function describeUrlSpan(url: string, start: number): UrlSpan {
  const schemeEnd = url.indexOf(":");
  let authorityStart = -1;
  let authorityEnd = -1;
  if (url.startsWith("//", schemeEnd + 1)) {
    authorityStart = schemeEnd + 3;
    authorityEnd = authorityStart;
    while (authorityEnd < url.length && !"/?#".includes(url[authorityEnd])) authorityEnd += 1;
  }
  const queryStart = url.indexOf("?", Math.max(authorityEnd, schemeEnd));
  return {
    start,
    end: start + url.length,
    authorityStart: authorityStart === -1 ? -1 : start + authorityStart,
    authorityEnd: authorityEnd === -1 ? -1 : start + authorityEnd,
    queryStart: queryStart === -1 ? -1 : start + queryStart,
  };
}

/**
 * Whether a key found inside a redacted URL is part of the URL's structure
 * rather than a free-text assignment: the scheme, a `host:port` separator, or
 * a query parameter key (`?key=` or `&key=`).
 */
function isUrlStructureKey(
  span: UrlSpan,
  text: string,
  keyStart: number,
  separator: string,
): boolean {
  if (keyStart === span.start) return true;
  if (keyStart >= span.authorityStart && keyStart < span.authorityEnd) return separator === ":";
  return span.queryStart !== -1 &&
    keyStart > span.queryStart &&
    separator === "=" &&
    (text[keyStart - 1] === "?" || text[keyStart - 1] === "&");
}

/**
 * The value of a credential key that ends a URL in text, when that value
 * follows the URL: `…?a=1&token: value` or `…?pkce_verifier = value`, where
 * whitespace ends the URL before the value.
 */
function findTrailingCredential(
  text: string,
  urlStart: number,
  urlEnd: number,
  redactionMarker: string,
  depth: number,
  keptRoute = false,
  decided: ReadonlySet<number> = NO_DECIDED_QUOTES,
): TrailingCredential | undefined {
  let keyEnd = urlEnd;
  if (text[keyEnd - 1] === "=" || text[keyEnd - 1] === ":") keyEnd -= 1;
  let keyStart = keyEnd;
  while (keyStart > urlStart && /[a-z0-9_-]/i.test(text[keyStart - 1])) keyStart -= 1;
  if (keyStart === keyEnd) return undefined;
  // `["']?\s*[=:]` is checked by character, so no pattern re-reads the run.
  let separator = keyEnd;
  if (text[separator] === '"' || text[separator] === "'") separator += 1;
  while (separator < text.length && /\s/.test(text[separator])) separator += 1;
  if (text[separator] !== "=" && text[separator] !== ":") return undefined;
  const assignmentKey = credentialKeyRun(text, keyStart, text.slice(keyStart, keyEnd), [redactionMarker]);
  let key = assignmentKey;
  if (key === undefined && depth < MAX_DECODE_LAYERS && keyStart > urlStart && "%+".includes(text[keyStart - 1])) {
    // The assignment run can start inside an escape (`74oken` in `%74oken`).
    while (keyStart > urlStart && !PARAMETER_KEY_DELIMITERS.includes(text[keyStart - 1])) keyStart -= 1;
    const rawKey = text.slice(keyStart, keyEnd);
    // The key is read decoded (`%61uthorization`), as its parameter reads it.
    if (isCredentialParameterKey(rawKey, depth < MAX_DECODE_LAYERS)) key = decodeFormComponent(rawKey);
  }
  if (key === undefined) return undefined;
  const start = separator + 1;
  if (start < urlEnd) return undefined;
  // At the cut a kept route owns an empty value unless a quote continues it;
  // looking for that quote first keeps repeated empty routes linear.
  if (keptRoute && start === urlEnd) {
    let padded = start;
    while (padded < text.length && /\s/.test(text[padded])) padded += 1;
    if (findQuoteOpening(text, padded, depth) === undefined) return undefined;
  }
  const credential = matchCredentialValue(text, start);
  if (credential === undefined) return undefined;
  const contentStart = start + credential.whitespace.length;
  const authorization = AUTHORIZATION_KEY.test(key);
  const opening = keptRoute || assignmentKey === undefined || authorization
    ? findQuoteOpening(text, contentStart, depth)
    : undefined;
  // A kept route owns an empty value at the cut unless a quote continues it
  // on the same line or on an indented continuation line.
  if (keptRoute && start === urlEnd) {
    const padding = credential.whitespace;
    const breakIndex = Math.max(padding.lastIndexOf("\r"), padding.lastIndexOf("\n"));
    if (opening === undefined || (breakIndex !== -1 && !/[ \t]/.test(padding.charAt(breakIndex + 1)))) return undefined;
  }
  if (opening !== undefined) {
    const quotedEnd = quotedCredentialEnd(text, opening, depth, "text", false);
    if (quotedEnd !== undefined) credential.end = Math.max(credential.end, quotedEnd);
    if ((authorization || assignmentKey === undefined) && opening.quote.length === 3) {
      const close = findEncodedQuoteClose(text, opening.quoteIndex + opening.quote.length, opening.quote, false);
      if (close >= 0 && quotedEnd !== undefined) {
        credential.close = close;
        credential.quote = opening.quote;
        credential.quoteIndex = opening.quoteIndex;
        credential.end = quotedEnd;
      }
    }
  }
  return { start, ...credentialExtent(text, key, credential, -1, decided) };
}

/**
 * A kept route's last quoted credential value that the route's cut at
 * whitespace splits (`#/r?token=%22a b%22`), measured in the original text by
 * the quote pass's reader. The route is read once.
 */
function findRouteQuotedCredential(
  text: string,
  routeStart: number,
  routeEnd: number,
  depth: number,
): TrailingCredential | undefined {
  const quotes = new QuotedCredentials(text.slice(routeStart, routeEnd), depth, "text");
  let last: QuotedCredential | undefined;
  for (let span = quotes.next(); span !== undefined; span = quotes.next()) last = span;
  if (last === undefined || routeStart + last.end < routeEnd) return undefined;
  // The cut stops at a raw quote, so only an encoded quote opens in the
  // route. The value is measured to its first close past the cut, as the
  // quote pass measures an unchained value; every byte up to it is masked.
  // An unclosed value or one closed by a raw quote (`token"=`) is left to the
  // text passes. Each route reads only up to its first close, so the scan
  // stays linear.
  const quoteIndex = routeStart + last.quoteIndex;
  if (text[quoteIndex] !== "%") return undefined;
  const quote = text.slice(quoteIndex, quoteIndex + 3);
  const end = findEncodedQuoteClose(text, quoteIndex + 3, quote, false);
  if (end <= routeEnd || text[end - 1] === '"' || text[end - 1] === "'") return undefined;
  // A close that opens a later credential's value (`… code=%22`) chains on;
  // the quote pass reads that chain in the text after the route.
  if (endsInCredentialKey(text, quoteIndex + 3, end - 3, depth)) return undefined;
  return { start: quoteIndex, end, whitespace: "", quote };
}

interface TrailingCredential {
  start: number;
  end: number;
  whitespace: string;
  quote: string;
}

function redactTrailingCredential(
  text: string,
  from: number,
  credential: TrailingCredential,
  marker: string,
): string {
  const { start, whitespace, quote } = credential;
  return `${text.slice(from, start)}${whitespace}${quote}${marker}${quote}`;
}

function laterEnd(
  first: TrailingCredential | undefined,
  second: TrailingCredential | undefined,
): TrailingCredential | undefined {
  if (first === undefined) return second;
  return second !== undefined && second.end > first.end ? second : first;
}

/**
 * The text after an embedded URL that continues a credential value from the
 * URL's own text, such as ` b` in `https://h.test/p;token=a b public=1` or in
 * `https://h.test/p#x;token=a b`. The URL redaction re-encodes query values
 * and removes the fragment, so the rest of such a value is masked here. The
 * URL's structure (scheme, port, `?key=` or `&key=` parameter keys, whose
 * values end at `&` or the URL end) is skipped. Each key is read once and a
 * masked value is skipped, so the scan stays linear.
 */
function findContinuedCredential(
  text: string,
  urlStart: number,
  urlEnd: number,
  redactionMarker: string,
  decided: ReadonlySet<number> = NO_DECIDED_QUOTES,
): TrailingCredential | undefined {
  // Keys are searched only in the URL's own text, so a URL without a
  // credential key costs its own length and never a scan of the rest of the
  // text. A key that runs to the URL's end with its `=` or `:` after it is
  // `findTrailingCredential`'s case. Only a credential value that starts
  // inside the URL is read past its end.
  const urlText = text.slice(urlStart, urlEnd);
  const span = describeUrlSpan(urlText, 0);
  let end = urlEnd;
  ASSIGNMENT_KEY.lastIndex = 0;
  for (
    let match = ASSIGNMENT_KEY.exec(urlText);
    match !== null;
    match = ASSIGNMENT_KEY.exec(urlText)
  ) {
    const keyStart = match.index + match[1].length;
    const valueStart = match.index + match[0].length;
    ASSIGNMENT_KEY.lastIndex = valueStart - 1;
    const key = credentialKeyRun(urlText, keyStart, match[2], [redactionMarker]);
    if (isUrlStructureKey(span, urlText, keyStart, match[0].charAt(match[0].length - 1)) || key === undefined) {
      continue;
    }
    const originalValueStart = urlStart + valueStart;
    const credential = matchCredentialValue(text, originalValueStart);
    if (credential === undefined) continue;
    // A marker-led key (`%22authorization`, after a rewritten quote) is read
    // as text: the URL redaction did not see it as a key.
    const valueEnd = credentialExtent(text, key, credential, key === match[2] ? urlEnd : -1, decided).end;
    if (valueEnd > end) end = valueEnd;
    // A value that reaches the URL's end covers every later key in it.
    if (valueEnd >= urlEnd) break;
    ASSIGNMENT_KEY.lastIndex = Math.max(valueEnd - 1 - urlStart, valueStart);
  }
  const continuation = text.slice(urlEnd, end);
  if (continuation.trim() === "") return undefined;
  const whitespace = /^\s*/.exec(continuation)?.[0] ?? "";
  return { start: urlEnd, end, whitespace, quote: "" };
}

/** A credential value as a pass read it after recognizing its key. */
interface CredentialValue {
  /** Where the value ends as the pass read it. */
  end: number;
  /** The padding before the value. */
  whitespace: string;
  /** The opening quote (`"`, `'`, `%22` or `%27`), or "" when unquoted. */
  quote: string;
  /** Where the opening quote, or the unquoted value, starts. */
  quoteIndex: number;
  /** The end of a closed value's first closing quote, or -1. */
  close: number;
}

const NO_DECIDED_QUOTES: ReadonlySet<number> = new Set();
// A line break that does not fold onto an indented continuation line.
const UNFOLDED_LINE_BREAK = /\n(?![ \t])|\r(?![\n \t])/;
/** Schemes whose credential is one token, which no parameter list continues. */
const TOKEN68_SCHEME = /^(?:basic|bearer|dpop|negotiate|ntlm)$/i;
// An authorization key glued inside another credential's value.
const GLUED_AUTHORIZATION_KEY = /\b(?:proxy[-_])?authorization\b["']?\s*[=:]/gi;
/**
 * A key letter, raw or percent-encoded (`a`, `%61`, `%41`), so a key spelled
 * with escapes (`%61uthorization`) reads as the key its decoded text is.
 */
function escapableKey(key: string): string {
  return [...key].map((character) => {
    const codes = new Set([character.toLowerCase(), character.toUpperCase()].map(
      (letter) => `%${letter.charCodeAt(0).toString(16)}`,
    ));
    return `(?:${character}|${[...codes].join("|")})`;
  }).join("");
}
// An authorization key as the standalone line pass reads it. A key kept in
// its escaped spelling by the URL redaction (`?%61uthorization=…`,
// `proxy%2Dauthorization`, `x%2F%61uthorization`) is one too, as base read
// it after decoding, so its payload is masked to the end of its line. The
// key starts as the raw key does (no word character before it, so a bare `%`
// may precede it) or after an escape of a non-word character (`%2F`), never
// after an escaped letter or digit (`x%41authorization` is a look-alike).
const AUTHORIZATION_ASSIGNMENT = new RegExp(
  String.raw`(?:(?<![a-z0-9_])|(?<=%(?:[0-2][0-9a-f]|3[a-f]|40|5[b-e]|60|7[b-f])))(?:${escapableKey("proxy")}(?:[-_]|%2d|%5f))?${escapableKey("authorization")}\b["']?\s*[=:]`,
  "gi",
);
const LEADING_WHITESPACE = /\s*/y;

/**
 * The one masked-extent rule. Every pass that recognizes a credential key
 * (the assignment scan, the authorization line pass, the trailing and
 * continued values after an embedded URL, and the quote pass) masks the extent
 * this returns for the value it read:
 * - An authorization or proxy-authorization value runs to the end of its
 *   line. A closed quoted payload ends at its closing quote, unless it holds
 *   only its scheme name (`"Digest" username=…`) or a parameter list continues
 *   it with a comma after padding (`"Digest username=x", response=…`, `%2C`).
 *   A one-token scheme (`"Basic …"`) is never continued. Inside a URL ending
 *   at `urlEnd`, whose redaction masks the URL's own text, an unquoted value
 *   continues after the URL only as a scheme alone (`#authorization=Digest u=…`).
 * - Any other credential's value keeps its extent, grown to the extent of an
 *   authorization key glued inside it (`token=a&authorization=Digest …`), which
 *   no later pass can see once this value is masked.
 * An unclosed quote's payload ends with its own line, or at `lineLimit` (the
 * end of a URL parameter) when given and not negative. A quoted marker is read
 * like any payload, unless `decided` holds its quote's index: the quote pass
 * ended that payload at its close and records where, in the text it returns.
 */
function credentialExtent(
  text: string,
  key: string,
  value: CredentialValue,
  urlEnd = -1,
  decided: ReadonlySet<number> = NO_DECIDED_QUOTES,
  lineLimit?: () => number,
  closeMode: CloseMode = lineLimit === undefined ? "text" : "query",
): { end: number; whitespace: string; quote: string } {
  const { end, whitespace, quote, quoteIndex, close } = value;
  // A limit below 0 leaves the line's own end.
  const lineEndAfter = (from: number) => {
    const limit = lineLimit?.() ?? -1;
    return limit < 0 ? lineEnd(text, from) : limit;
  };
  const lineExtent = (to: number) => ({ end: Math.max(end, to), whitespace, quote: "" });
  if (!AUTHORIZATION_KEY.test(key)) {
    const glued = gluedAuthorizationEnd(text, close === -1 ? quoteIndex + quote.length : close, end, urlEnd, closeMode);
    return glued > end ? lineExtent(glued) : { end, whitespace, quote };
  }
  if (quote !== "") {
    // A close past a line break (the next line's `"`) closes nothing, unless
    // each break folds onto an indented continuation line.
    if (close === -1 || UNFOLDED_LINE_BREAK.test(text.slice(quoteIndex, close))) {
      return { end: lineEndAfter(quoteIndex), whitespace, quote: "" };
    }
    if (decided.has(quoteIndex) || endsAtQuoteClose(text, value, closeMode)) return { end, whitespace, quote };
    return lineExtent(lineEndAfter(close));
  }
  if (urlEnd !== -1) {
    // In a fragment or query the value ends at `&` (`#authorization=Digest&a=b`).
    const unquoted = text.slice(quoteIndex, end);
    const ampersand = unquoted.indexOf("&");
    if (!isAuthorizationScheme(ampersand === -1 ? unquoted : unquoted.slice(0, ampersand))) {
      return { end, whitespace, quote };
    }
  }
  return lineExtent(lineEndAfter(quoteIndex));
}

/**
 * Whether a closed quoted authorization payload ends at its closing quote. A
 * close with text glued to it (as `isGluedText` reads it in `closeMode`), or
 * one that a credential key's `=` before it opens as that key's value
 * (`"a&code="…`), ends no payload.
 */
function endsAtQuoteClose(text: string, value: CredentialValue, closeMode: CloseMode): boolean {
  const contentStart = value.quoteIndex + value.quote.length;
  const rawQuote = value.quote === "%22" ? '"' : value.quote === "%27" ? "'" : value.quote;
  const closeStart = text[value.close - 1] === rawQuote ? value.close - 1 : value.close - value.quote.length;
  if (closeStart < contentStart || value.end !== value.close || isGluedText(text, value.close, closeMode)) return false;
  const content = text.slice(contentStart, closeStart);
  if (isAuthorizationScheme(content) || endsInKeySeparator(content)) return false;
  const scheme = /^\s*(\S*)/.exec(decodeFormComponent(content))?.[1] ?? "";
  return TOKEN68_SCHEME.test(scheme) || !continuesParameterList(text, value.close);
}

/** Whether `content` ends in a credential key's `=` or `:`, before padding. */
function endsInKeySeparator(content: string): boolean {
  let end = content.length;
  while (end > 0 && isLinePadding(content[end - 1])) end -= 1;
  if (end === 0 || !"=:".includes(content[end - 1])) return false;
  let start = end - 1;
  while (start > 0 && /[a-z0-9_%-]/i.test(content[start - 1])) start -= 1;
  return isCredentialParameterKey(content.slice(start, end - 1), keysDecodable);
}

/**
 * The furthest extent of the authorization keys' values glued inside
 * `text[from, to)`, or -1. Only that slice is searched, and the search stops
 * once an extent covers it.
 */
function gluedAuthorizationEnd(
  text: string,
  from: number,
  to: number,
  urlEnd: number,
  closeMode: CloseMode,
): number {
  if (to <= from) return -1;
  const slice = text.slice(from, to);
  let furthest = -1;
  GLUED_AUTHORIZATION_KEY.lastIndex = 0;
  for (let match = GLUED_AUTHORIZATION_KEY.exec(slice); match !== null; match = GLUED_AUTHORIZATION_KEY.exec(slice)) {
    const valueStart = from + match.index + match[0].length;
    const value = readCredentialValue(text, valueStart);
    furthest = Math.max(furthest, credentialExtent(text, "authorization", value, urlEnd, NO_DECIDED_QUOTES, undefined, closeMode).end);
    if (furthest >= to) break;
    GLUED_AUTHORIZATION_KEY.lastIndex = Math.max(furthest - from, match.index + match[0].length);
  }
  return furthest;
}

/**
 * The credential value at `valueStart` as `matchCredentialValue` reads it,
 * with an encoded quote (`%22…%22`) read as a quote when it closes on the line
 * with no text glued to it. When nothing matches (`authorization=, …` or the
 * text end), it is the unquoted value after its padding, so the extent rule
 * still applies, or with `empty` false, undefined.
 */
function readCredentialValue(text: string, valueStart: number): CredentialValue;
function readCredentialValue(text: string, valueStart: number, empty: false): CredentialValue | undefined;
function readCredentialValue(text: string, valueStart: number, empty = true): CredentialValue | undefined {
  // The encoded quote is read first, so a short quoted value never costs a
  // scan of the unquoted text after it.
  LEADING_WHITESPACE.lastIndex = valueStart;
  const whitespace = LEADING_WHITESPACE.exec(text)?.[0] ?? "";
  const quoteIndex = valueStart + whitespace.length;
  const quote = ["%22", "%27"].find((opening) => text.slice(quoteIndex, quoteIndex + 3).toLowerCase() === opening);
  if (quote !== undefined) {
    const close = findEncodedQuoteClose(text, quoteIndex + 3, quote, false);
    if (close >= 0 && !isGluedText(text, close)) return { end: close, whitespace, quote, quoteIndex, close };
  }
  const credential = matchCredentialValue(text, valueStart);
  if (credential !== undefined || !empty) return credential;
  return { end: quoteIndex, whitespace, quote: "", quoteIndex, close: -1 };
}

/**
 * Where a closing quote is read: in text, a URL path, or a URL query or
 * fragment (also any URL part when reading which one is not needed).
 */
type CloseMode = "text" | "path" | "query";

/**
 * Whether text is glued to a closing quote ending at `index`: anything but
 * the end, whitespace or a comma, raw or encoded (`%20`, `%2C`). In a URL, its
 * separators `;` (raw or encoded), `?` and `#` end the value too, and in a
 * query or fragment so do `&` (raw or encoded) and `+` (a space); in text
 * they are all glued (`"Basic v"+tail`, `"Basic v"#tail`), as `&` and `+` are
 * in a path.
 */
function isGluedText(text: string, index: number, closeMode: CloseMode = "query"): boolean {
  const character = text.charAt(index);
  if (character === "%") {
    return !CLOSE_ESCAPES[closeMode].includes(text.slice(index + 1, index + 3).toLowerCase());
  }
  return character !== "" && !CLOSE_BOUNDARIES[closeMode].test(character);
}

const CLOSE_BOUNDARIES: Readonly<Record<CloseMode, RegExp>> = {
  text: /[\s,]/,
  path: /[\s,;?#]/,
  query: /[\s,;&+?#]/,
};

/** Escapes that end a closed quote: encoded whitespace and comma, and the encoded separators of each URL part. */
const TEXT_CLOSE_ESCAPES = ["20", "09", "0a", "0d", "2c"];
const CLOSE_ESCAPES: Readonly<Record<CloseMode, readonly string[]>> = {
  text: TEXT_CLOSE_ESCAPES,
  path: [...TEXT_CLOSE_ESCAPES, "3b"],
  query: [...TEXT_CLOSE_ESCAPES, "3b", "26"],
};

/**
 * Whether a comma (`,` or `%2C`) follows `at` after spaces, tabs, `+`, `%20`
 * or `%09`: a parameter list continued after a quoted value. It is read by
 * character, so no pattern re-reads a padding run.
 */
function continuesParameterList(text: string, at: number): boolean {
  let index = at;
  for (;;) {
    const character = text[index];
    if (character === " " || character === "\t" || character === "+") {
      index += 1;
    } else if (character === "%" && ["20", "09"].includes(text.slice(index + 1, index + 3))) {
      index += 3;
    } else {
      return character === "," || (character === "%" && text.slice(index + 1, index + 3).toLowerCase() === "2c");
    }
  }
}

function isAuthorizationScheme(value: string): boolean {
  const scheme = decodeFormComponent(value);
  // Decoded padding around the scheme is not part of it, but a CR or LF
  // before or after it (`%0ADigest`, `Basic%0A`) is a line boundary, so the
  // scheme carries no parameters after the URL. Only padding within a line is
  // trimmed, by character, so no pattern re-reads a long run.
  let start = 0;
  let end = scheme.length;
  while (start < end && isLinePadding(scheme[start])) start += 1;
  while (end > start && isLinePadding(scheme[end - 1])) end -= 1;
  return AUTHORIZATION_SCHEME.test(scheme.slice(start, end));
}

/** Whitespace that does not end a line. */
function isLinePadding(character: string): boolean {
  return character !== "\r" && character !== "\n" && /\s/.test(character);
}

/** The index of the line break at or after `start`, or the text length. */
function lineEnd(text: string, start: number): number {
  LINE_BREAK.lastIndex = start;
  return LINE_BREAK.exec(text)?.index ?? text.length;
}

/** Masks each authorization key's value, to the extent `credentialExtent` gives. */
function redactAuthorizationLines(value: string, redactionMarker: string, closeMode: CloseMode = "text"): string {
  let redacted = "";
  let cursor = 0;
  const parts = closeMode === "text" && value.includes(":/") ? new EmbeddedUrlParts(value) : undefined;
  AUTHORIZATION_ASSIGNMENT.lastIndex = 0;
  for (
    let match = AUTHORIZATION_ASSIGNMENT.exec(value);
    match !== null;
    match = AUTHORIZATION_ASSIGNMENT.exec(value)
  ) {
    const valueStart = match.index + match[0].length;
    const credential = readUrlPartValue(value, parts, valueStart) ?? readCredentialValue(value, valueStart);
    const bounds = textValueBounds(value, parts, credential, closeMode);
    const { end, whitespace, quote } = credentialExtent(value, "authorization", credential, -1, NO_DECIDED_QUOTES, bounds.lineLimit, bounds.closeMode);
    redacted += `${value.slice(cursor, valueStart)}${whitespace}${quote}${redactionMarker}${quote}`;
    cursor = end;
    AUTHORIZATION_ASSIGNMENT.lastIndex = Math.max(cursor, valueStart);
  }
  return redacted + value.slice(cursor);
}

/**
 * Masks the values of credential-keyed `key=value` or `key: value`
 * assignments. Values of other keys are kept and scanned for further
 * assignments, so `a=1#access_token=…` or `statusCode= oauthCode=…` still
 * reach the credential. Inside `urlSpans` (sorted, from `redactFreeText`) the
 * keys that are URL structure are skipped.
 */
function redactAssignments(
  text: string,
  redactionMarker: string,
  urlSpans: readonly UrlSpan[] = [],
  leadMarkers: readonly string[] = [redactionMarker],
  linesMasked = false,
  closeMode: CloseMode = "text",
): string {
  return scanAssignments(text, redactionMarker, urlSpans, leadMarkers, linesMasked, closeMode).text;
}

/**
 * `redactAssignments`, also reporting where the first masked assignment's key
 * starts, or -1 when nothing was masked. With `linesMasked`, the authorization
 * line pass already masked this text, so its bare authorization keys keep the
 * extent it chose from the original payload.
 */
function scanAssignments(
  text: string,
  redactionMarker: string,
  urlSpans: readonly UrlSpan[] = [],
  leadMarkers: readonly string[] = [redactionMarker],
  linesMasked = false,
  closeMode: CloseMode = "text",
): { text: string; firstKeyStart: number } {
  let redacted = "";
  let cursor = 0;
  let span = 0;
  let firstKeyStart = -1;
  const parts = closeMode === "text" && text.includes(":/") ? new EmbeddedUrlParts(text) : undefined;
  ASSIGNMENT_KEY.lastIndex = 0;
  for (let match = ASSIGNMENT_KEY.exec(text); match !== null; match = ASSIGNMENT_KEY.exec(text)) {
    const keyStart = match.index + match[1].length;
    const valueStart = match.index + match[0].length;
    // Resume at the `=` or `:` (or the character before the value end), which
    // can lead the next key.
    ASSIGNMENT_KEY.lastIndex = valueStart - 1;
    while (span < urlSpans.length && urlSpans[span].end <= keyStart) span += 1;
    if (
      span < urlSpans.length &&
      urlSpans[span].start <= keyStart &&
      isUrlStructureKey(urlSpans[span], text, keyStart, match[0].charAt(match[0].length - 1))
    ) {
      continue;
    }
    const key = credentialKeyRun(text, keyStart, match[2], leadMarkers);
    if (key === undefined || (linesMasked && key === match[2] && AUTHORIZATION_KEY.test(key))) continue;
    // An authorization value is read as the line pass reads it, so either
    // pass ends an encoded quoted payload at the same close.
    const credential = AUTHORIZATION_KEY.test(key)
      ? readUrlPartValue(text, parts, valueStart) ?? readCredentialValue(text, valueStart, false)
      : matchCredentialValue(text, valueStart);
    if (credential === undefined) continue;
    const bounds = textValueBounds(text, parts, credential, closeMode);
    const { end, whitespace, quote } = credentialExtent(text, key, credential, -1, NO_DECIDED_QUOTES, bounds.lineLimit, bounds.closeMode);
    redacted += `${text.slice(cursor, valueStart)}${whitespace}${quote}${redactionMarker}${quote}`;
    cursor = end;
    if (firstKeyStart === -1) firstKeyStart = keyStart;
    ASSIGNMENT_KEY.lastIndex = Math.max(cursor - 1, valueStart);
  }
  return { text: redacted + text.slice(cursor), firstKeyStart };
}

/**
 * The credential key a key run at `keyStart` names, or undefined. The closing
 * quote the quote pass writes after its marker (`[REDACTED]%22token=`, where
 * the input had `"token=` or a URL's parser wrote it as `%22`) leads a key as a
 * raw quote does, so that key keeps its boundary in either spelling. Only a
 * marker in `leadMarkers` (its spellings in the text being read) counts.
 */
function credentialKeyRun(
  text: string,
  keyStart: number,
  run: string,
  leadMarkers: readonly string[],
): string | undefined {
  const escape = keyStart - 1;
  // An empty marker leaves no trace, so every such quote may be one. The key
  // after the quote is read first (`proxy-authorization`, not
  // `22proxy-authorization`), so the authorization rules see it.
  const led = text[escape] === "%" && /^2[27]/i.test(run) && leadMarkers.some((marker) =>
    escape >= marker.length && text.startsWith(marker, escape - marker.length));
  if (led && isAssignmentSecretKey(run.slice(2))) return run.slice(2);
  return isAssignmentSecretKey(run) ? run : undefined;
}

/**
 * Whether a run of key characters before `=` or `:` names a credential. The
 * whole run is tested and, when the run does not start with a letter, so is
 * the key a word scan would see: the run from its first letter that follows a
 * `-`. So `1-state` and `1a-state` are read as `state`, while `error-code`
 * stays one public key.
 */
function isAssignmentSecretKey(run: string): boolean {
  if (isSecretKey(run)) return true;
  if (/^[a-z]/i.test(run)) return false;
  for (let index = 1; index < run.length; index += 1) {
    if (run[index - 1] === "-" && /[a-z]/i.test(run[index])) {
      return isSecretKey(run.slice(index));
    }
  }
  return false;
}

/**
 * The credential value that starts at `valueStart`: its end, the whitespace
 * before it and its opening quote.
 */
function matchCredentialValue(
  text: string,
  valueStart: number,
  glue = true,
): CredentialValue | undefined {
  CREDENTIAL_VALUE.lastIndex = valueStart;
  const credential = CREDENTIAL_VALUE.exec(text);
  if (credential === null) return undefined;
  const whitespace = credential[1];
  const opening = credential[0].charAt(whitespace.length);
  const quote = opening === '"' || opening === "'" ? opening : "";
  let end = valueStart + credential[0].length;
  // Where a closed quoted value's closing quote ends, before glued text.
  const close = credential[2] === undefined ? -1 : end;
  if (glue && credential[2] !== undefined && /[a-z0-9_%=:-]/i.test(text.charAt(end))) {
    end = gluedValueEnd(text, end);
  }
  return { end, whitespace, quote, quoteIndex: valueStart + whitespace.length, close };
}

/**
 * Where text glued to a closing quote ends (`'a; b=c'd`, where the quote that
 * "closes" a value opened the next one). It continues the value as unquoted
 * text up to a line break or a separator run before the next letter-led key,
 * as an unquoted value does, and stops before any credential key inside it,
 * so that key is masked on its own. One forward scan reads each character
 * once, so the redaction stays linear. It ends at `limit` at the latest;
 * callers that scan forward share `search` across calls.
 */
function gluedValueEnd(
  text: string,
  start: number,
  limit = text.length,
  search: { from: number; next: number } = { from: 0, next: -1 },
): number {
  // Start at the closing quote, which can lead the first glued key.
  GLUED_SCAN.lastIndex = start - 1;
  for (;;) {
    // `search` remembers that no key starts in [from, next), so a search
    // that a previous call already ran past `limit` is not run again.
    const from = GLUED_SCAN.lastIndex;
    if (search.from <= from && from <= search.next && search.next >= limit) return limit;
    const match = GLUED_SCAN.exec(text);
    search.from = from;
    search.next = match === null ? text.length : match.index;
    if (match === null) break;
    if (match.index >= limit) return limit;
    if (match[1] !== undefined) return match.index;
    const keyStart = match.index + match[2].length;
    GLUED_SCAN.lastIndex = match.index + match[0].length - 1;
    if (isAssignmentSecretKey(match[3])) return Math.min(keyStart, limit);
    // An unquoted value ends at a separator run before a letter-led key whose
    // run ends in a word character, as UNQUOTED_VALUE reads it. GLUED_SCAN
    // already matched that key, so no pattern is re-run over the separators.
    if (match[2] !== "" && " \t,;".includes(match[2]) && isValueTerminatorKey(match[3])) {
      return separatorRunStart(text, match.index, start);
    }
  }
  return limit;
}

/** Whether a key run can end an unquoted value (`[a-z][a-z0-9_-]*\b`). */
function isValueTerminatorKey(key: string): boolean {
  return /^[a-z]/i.test(key) && !key.endsWith("-");
}

/**
 * The start of the separator run that ends at `index`, not before `floor`.
 * Each run lies between two keys, so it is walked once.
 */
function separatorRunStart(text: string, index: number, floor: number): number {
  let separatorStart = index;
  while (separatorStart > floor && " \t,;".includes(text[separatorStart - 1])) {
    separatorStart -= 1;
  }
  return separatorStart;
}

function maybeRedactUrl(
  value: string,
  redactionMarker: string,
  depth: number,
): string | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):\//i.exec(value)?.[1];
  // `token:/…` is a credential assignment, not a URL.
  if (scheme === undefined || isSecretKey(scheme)) return undefined;
  if (!URL_WHITESPACE.test(value)) return redactWholeUrl(value, redactionMarker, depth);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  // The URL parser glues the text after whitespace onto the URL (`/cb\ncode=…`
  // becomes the path `/cbcode=…`). Its userinfo is removed first, as the
  // parser reads it, then that text gets the masking of free text, split at
  // `&` inside the query as the parameter pass splits it. The result is read
  // as the URL the parser sees, which still removes its fragment.
  const text = url.username === "" && url.password === ""
    ? value
    : stripLeadingUserinfo(value, scheme) ?? value;
  const index = URL_WHITESPACE.exec(text)?.index ?? text.length;
  const head = text.slice(0, index);
  const tail = text.slice(index);
  const maskedTail = head.includes("?") && !head.includes("#")
    ? maskQuotedCredentials(tail, redactionMarker, depth)
      .split("&")
      .map((part) => maskGluedText(part, redactionMarker))
      .join("&")
    : maskGluedText(tail, redactionMarker);
  return redactWholeUrl(head + maskedTail, redactionMarker, depth);
}

function maskGluedText(text: string, redactionMarker: string): string {
  return redactAssignments(redactAuthorizationLines(text, redactionMarker), redactionMarker, [], undefined, true);
}

/**
 * `value` without the userinfo in its leading authority, through the last
 * `@` before `/`, `?` or `#` (and `\` for a special scheme), as the URL
 * parser reads it, or undefined when there is none.
 */
function stripLeadingUserinfo(value: string, scheme: string): string | undefined {
  const special = SPECIAL_SCHEMES.has(scheme.toLowerCase());
  let authorityStart = scheme.length + 1;
  if (special) {
    while (authorityStart < value.length && "/\\".includes(value[authorityStart])) authorityStart += 1;
  } else if (value.startsWith("//", authorityStart)) {
    authorityStart += 2;
  } else {
    return undefined;
  }
  const delimiters = special ? "/\\?#" : "/?#";
  let authorityEnd = authorityStart;
  while (authorityEnd < value.length && !delimiters.includes(value[authorityEnd])) authorityEnd += 1;
  const at = value.lastIndexOf("@", authorityEnd - 1);
  if (at < authorityStart) return undefined;
  return `${value.slice(0, authorityStart)}${value.slice(at + 1)}`;
}

function redactWholeUrl(
  value: string,
  redactionMarker: string,
  depth: number,
): string | undefined {
  // Embedded userinfo, then quoted credentials, are masked in the raw text
  // before the parser picks the `?`, as in a relative reference; every other
  // byte keeps its spelling. A marker in a host (`h.test;token="…"`) can break
  // the parse, so then the authority is kept as written (redactUrlValue masks
  // its host assignments) and only the rest is pre-masked.
  const stripped = stripEmbeddedUserinfo(value, depth, "url");
  const prepared = maskQuotedCredentials(stripped, redactionMarker, depth, "url");
  const authority = URL_AUTHORITY.exec(stripped)?.[0].length ?? 0;
  const url = parseUrl(prepared) ??
    parseUrl(stripped.slice(0, authority) + maskQuotedCredentials(stripped.slice(authority), redactionMarker, depth, "url"));
  if (url === undefined) return undefined;
  const redacted = redactUrlValue(url, redactionMarker, depth);
  // A nested value that needed no redaction keeps its original spelling, so
  // the enclosing URL is not re-encoded for a cosmetic normalization.
  return depth > 0 && prepared === value && redacted === url.href ? value : redacted;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function redactUrlValue(url: URL, redactionMarker: string, depth: number): string {
  const copy = new URL(url.toString());
  copy.hash = "";
  copy.username = "";
  copy.password = "";
  // Path parameters such as `/reset;token=…` are masked as they are in text.
  // The quote pass's marker as the path serializes it (`<x>` as `%3Cx%3E`).
  const pathMarker = new URL("http://h.test/");
  pathMarker.pathname = `/${redactionMarker}`;
  const path = redactAssignments(copy.pathname, redactionMarker, [], [redactionMarker, pathMarker.pathname.slice(1)], false, "path");
  if (path !== copy.pathname) copy.pathname = path;
  // Embedded userinfo is removed before the `&` split, as in a relative URL.
  const unsplit = copy.search.slice(1);
  const stripped = stripEmbeddedUserinfo(unsplit, depth, "url");
  if (stripped !== unsplit) copy.search = stripped;
  if (copy.search && depth >= MAX_DECODE_LAYERS) {
    // Parsing this query would decode a third layer: scan it as raw text.
    const query = copy.search.slice(1);
    const redacted = redactRawParameters(query, redactionMarker);
    if (redacted !== query) copy.search = redacted;
  } else if (copy.search) {
    const query = copy.search.slice(1);
    const redacted = redactQueryParameters(query, redactionMarker, depth);
    if (redacted !== query) copy.search = redacted;
  }
  // `;` and `=` are host code points, so `https://h.test;token=…/p` keeps the
  // assignment in its host. The marker's `[` is not one, so a masked host is
  // serialized here rather than set on the URL.
  const host = redactAssignments(copy.hostname, redactionMarker, [], undefined, false, "path");
  if (host === copy.hostname) return copy.toString();
  return `${copy.protocol}//${host}${copy.port ? `:${copy.port}` : ""}${copy.pathname}${copy.search}`;
}

/**
 * Redacts the parameters of a URL query as `URLSearchParams` reads them. Each
 * parameter first gets the free-text assignment scan over its raw spelling.
 * When that scan masks a credential whose key lies inside the raw parameter
 * key (`view;state=…`, `tag;token:…=…`), the scanned parameter is emitted as
 * is, so no part of that credential is decoded or re-encoded around the mask.
 * Otherwise a credential-keyed parameter has its value masked, and any other
 * value is decoded from the scanned spelling, redacted, and re-encoded when
 * that changed it.
 */
function redactQueryParameters(query: string, redactionMarker: string, depth: number): string {
  const decode = depth < MAX_DECODE_LAYERS;
  return query
    .split("&")
    .map((parameter) => {
      if (parameter === "") return parameter;
      const separator = parameter.indexOf("=");
      const rawKey = separator === -1 ? parameter : parameter.slice(0, separator);
      // Its marker-led keys sit inside a credential value masked whole below,
      // so the scan reads none: caller text (`?[REDACTED]%22token=a;b`) keeps
      // its parameter whole.
      const scan = scanAssignments(parameter, redactionMarker, [], [], false, "query");
      // The raw key is classified first: a key that names the parameter
      // (`access.token`, `x.code`) owns its whole value, even when the scan
      // ended the credential earlier (`;view=…` inside it).
      const ownsValue = separator !== -1 &&
        ((scan.firstKeyStart === 0 && isAssignmentSecretKey(rawKey)) ||
          ownsCredentialValue(
            rawKey,
            depth,
            scan.text.startsWith(`${rawKey}=`) ? scan.text.slice(separator + 1) : undefined,
            redactionMarker,
          ));
      const keyInRawKey = scan.firstKeyStart !== -1 &&
        (separator === -1 || scan.firstKeyStart < separator);
      if (keyInRawKey && !ownsValue) {
        // Text the scan kept that only decoding shows a credential in
        // (`view:token:a+b;redirect=%2Fshare%23token%3D…`) ends the parameter
        // at its first mask, so neither the raw key nor that text is emitted.
        if (!redactsOnceDecoded(scan.text, redactionMarker, depth)) return scan.text;
        return scan.text.slice(0, scan.text.indexOf(redactionMarker) + redactionMarker.length);
      }
      if (ownsValue || isParameterSecretKey(rawKey, decode)) {
        const value = separator === -1 ? "" : decodeFormComponent(parameter.slice(separator + 1));
        return value === redactionMarker
          ? parameter
          : `${rawKey}=${encodeFormComponent(redactionMarker)}`;
      }
      const value = decodeFormComponent(separator === -1 ? "" : scan.text.slice(separator + 1));
      const redacted = redactParameterValue(value, redactionMarker, depth + 1);
      return redacted === value ? scan.text : `${rawKey}=${encodeFormComponent(redacted)}`;
    })
    .join("&");
}

/**
 * Redacts the raw query of a URL found at the last decode layer. It neither
 * decodes the query nor parses the URLs inside it, so recursion stays bounded
 * by `MAX_DECODE_LAYERS` however many URLs are nested and the work stays
 * linear: credential-keyed parameters and `key=value` or `key: value`
 * assignments are masked and the userinfo of embedded URLs is removed.
 */
function redactRawParameters(parameters: string, redactionMarker: string): string {
  return parameters
    .split("&")
    .map((parameter) => {
      const text = redactAssignments(
        redactAuthorizationLines(stripEmbeddedUserinfo(parameter, MAX_DECODE_LAYERS, "reference"), redactionMarker, "query"),
        redactionMarker,
        [],
        undefined,
        true,
        "query",
      );
      const valueStart = text.indexOf("=") + 1;
      if (valueStart === 0) return text;
      const rawKey = text.slice(0, valueStart - 1);
      return ownsCredentialValue(rawKey, MAX_DECODE_LAYERS, text.slice(valueStart), redactionMarker)
        ? `${rawKey}=${redactionMarker}`
        : text;
    })
    .join("&");
}

/**
 * Removes embedded URL userinfo, writing the authority as `scheme://`. The
 * scheme starts as in free text (`findSchemeStart`); a special scheme takes one
 * or more slashes, any other exactly `//`. `findUserinfoEnd` chooses the end.
 * In text, a credential value that the removal ends at whitespace or `#`
 * runs on as the free-text scan reads it (`token=a@b c statusCode=1` holds
 * `a@b c`), so the rest of it becomes the marker after the URL. The scan resumes after the
 * removed text, and each authority ends before the next scheme's slash, so
 * the scan is linear.
 */
function stripEmbeddedUserinfo(
  value: string,
  depth: number,
  mode: "text" | "reference" | "url",
  redactionMarker = REDACTED,
): string {
  if (!value.includes("@")) return value;
  // The last `#` and the last break between URLs (whitespace; in text also
  // `<`, `>` or a quote) before the current scheme, read forward once. Outside
  // text the bytes of a quoted credential value hold data, so a `#` or a break
  // inside one counts for nothing. In every mode a scheme inside one is left
  // to the quote pass. Those spans are the quote pre-pass's own
  // (`QuotedCredentials`), so both passes agree on every quote and escape.
  let lastHash = -1;
  let lastBreak = -1;
  const quotes = new QuotedCredentials(value, depth, mode);
  let span: QuotedCredential | undefined;
  // The next `<`, `>` or quote, where a URL in text ends; read forward once.
  let urlEnd = -1;
  const gluedSearch = { from: 0, next: -1 };
  let scanned = 0;
  let stripped = "";
  let cursor = 0;
  // Each call owns its matcher: the kept hash route below redacts text that
  // can call this function again, which must not move this scan's position.
  const schemeRun = new RegExp(SCHEME_RUN.source, SCHEME_RUN.flags);
  for (let match = schemeRun.exec(value); match !== null; match = schemeRun.exec(value)) {
    const run = match[2];
    const schemeOffset = findSchemeStart(`${run}:`);
    if (schemeOffset === -1) {
      // A run with no scheme (`7:/`) lets its last slash lead the next run.
      schemeRun.lastIndex -= 1;
      continue;
    }
    const scheme = run.slice(schemeOffset);
    const schemeStart = match.index + match[1].length + schemeOffset;
    const slashStart = schemeStart + scheme.length + 1;
    const special = SPECIAL_SCHEMES.has(scheme.toLowerCase());
    // A file URL has no userinfo. A special scheme's parser reads `\` as `/`;
    // any other scheme's authority follows exactly `//`.
    if (schemeStart < cursor || /^file$/i.test(scheme) || (!special && !value.startsWith("//", slashStart))) continue;
    const authorityStart = special ? match.index + match[0].length : slashStart + 2;
    // In text an embedded URL also ends at `<`, `>` or a quote.
    const textEnds = mode === "text" ? `<>"'` : "";
    const delimiters = `${special ? "/\\?#" : "/?#"}${textEnds}`;
    // A URL that is a parameter, named (`?next=…`) or bare (`?…`, `&…`),
    // ends with that parameter, at `&`, or at `#` unless it is already in a
    // fragment (`#/r?next=…`), where a further `#` is data.
    const parameter = schemeStart > 0 && "=?&".includes(value[schemeStart - 1]);
    for (; scanned < schemeStart; scanned += 1) {
      while (span === undefined || span.end <= scanned) {
        span = quotes.next(schemeStart);
        if (span === undefined) break;
      }
      if (mode !== "text" && span !== undefined && span.quoteIndex <= scanned) {
        scanned = Math.min(span.end, schemeStart) - 1;
      } else if (value[scanned] === "#") {
        lastHash = scanned;
      } else if ((mode === "text" ? /[\s<>"']/ : /\s/).test(value[scanned])) {
        lastBreak = scanned;
      }
    }
    // The quote pass already masks any scheme inside this value. An
    // authority scan here could consume its closing quote and the next field.
    // In text that holds only for a closed value followed by an independent
    // field (`%22+https://h%22&email=…`). Userinfo that runs on past the
    // close (a `:` and a password after it) is still removed through its `@`.
    if (
      span !== undefined && span.quoteIndex < schemeStart && schemeStart < span.end &&
      (mode !== "text" || span.end >= value.length || /^(?:[#\s<>"']|&[^&=:@/\s]+=)/.test(value.slice(span.end, span.end + 256)))
    ) {
      continue;
    }
    const inFragment = lastHash > lastBreak;
    const parameterEnds = `${parameter ? (inFragment ? "&" : "&#") : ""}${textEnds}`;
    const removal = findUserinfoEnd(value, authorityStart, delimiters, parameterEnds, depth, mode, inFragment);
    if (removal === undefined) continue;
    let { end } = removal;
    let tail = "";
    const credential = mode === "text" && removal.valueStarts.length > 0;
    if (
      credential && !inKeptRoute && value[end] === "#" && /^!?\//.test(value.slice(end + 1, end + 3)) &&
      isRelativeUrlReference(value.slice(lastBreak + 1, schemeStart))
    ) {
      // In text, a hash route (`#/r?…`, `#!/r?…`) of an enclosing relative
      // reference (`/cb?next=…`) is a real fragment: it keeps its public
      // parameters and is redacted as that reference's fragment would be.
      let routeEnd = end + 1;
      while (routeEnd < value.length && !/[\s<>"']/.test(value[routeEnd])) routeEnd += 1;
      // Read the original value before the nested rewrite can erase the key
      // or insert a marker between its separator and opening quote.
      const trailing = findTrailingCredential(value, end + 1, routeEnd, redactionMarker, depth, true) ??
        findRouteQuotedCredential(value, end + 1, routeEnd, depth);
      const valueInRoute = trailing !== undefined && trailing.start <= routeEnd;
      const cut = valueInRoute ? trailing.start : routeEnd;
      const continuation = trailing === undefined ? "" : redactTrailingCredential(value, cut, trailing, redactionMarker);
      const route = value.slice(end + 1, cut) + (valueInRoute ? continuation : "");
      inKeptRoute = true;
      try {
        tail = `#${redactPathAndQuery(route, redactionMarker, depth)}${valueInRoute ? "" : continuation}`;
      } finally {
        inKeptRoute = false;
      }
      end = trailing?.end ?? routeEnd;
    } else if (credential && /[\s#]/.test(value.charAt(end))) {
      // Text reads a value on past whitespace or any other `#`, which end the
      // URL or its parameter. At whitespace every reading's free-text extent
      // counts and the furthest wins; after `#` the value runs as glued text,
      // which stops before a later credential key, so that key is masked on
      // its own. The URL, and so its fragment, ends at `<`, `>` or a quote.
      if (value[end] === "#" && urlEnd <= end) {
        urlEnd = Math.max(urlEnd + 1, end + 1);
        while (urlEnd < value.length && !`<>"'`.includes(value[urlEnd])) urlEnd += 1;
      }
      let extent = value[end] === "#"
        ? gluedValueEnd(value, end + 1, urlEnd, gluedSearch)
        : Math.max(end, ...removal.valueStarts.map((start) => matchCredentialValue(value, start)?.end ?? end));
      // A later key keeps its delimiter (`&token=`), so no marker is glued to it.
      if (extent > end && /[a-z0-9_-]/i.test(value.charAt(extent)) && /[^a-z0-9_-]/i.test(value[extent - 1])) {
        extent -= 1;
      }
      if (extent > end) {
        // The marker follows the `#` or the whitespace, never in an authority.
        let whitespaceEnd = value[end] === "#" ? end + 1 : end;
        while (whitespaceEnd < extent && /\s/.test(value[whitespaceEnd])) whitespaceEnd += 1;
        tail = `${value.slice(end, whitespaceEnd)}${redactionMarker}`;
        end = extent;
      }
    }
    stripped += `${value.slice(cursor, schemeStart)}${scheme}://${tail}`;
    cursor = end;
    quotes.remove(authorityStart, end);
    scanned = Math.max(scanned, end);
  }
  return stripped + value.slice(cursor);
}

/**
 * The userinfo to remove from an embedded authority: where it ends, and where
 * each reading's credential value holding its last `@` starts (none when that
 * value is public), or undefined when there is none. The authority runs to
 * `delimiters` or whitespace. The URL parser takes the userinfo through its
 * last `@`, so that much is always removed: fail closed. The same bytes can
 * also be outer parameters split at `&key=` or `;key=`. When that `@` is
 * inside a credential parameter's value, the parser would keep the value's
 * tail as the host, so the removal runs on to the value's end as the
 * enclosing text reads it: whitespace, `parameterEnds`, or the closing quote
 * of a quoted credential, whichever is later. Inside that quote, `&key=` does
 * not start another parameter. Keys are read as the quote pre-pass reads them.
 */
function findUserinfoEnd(
  value: string,
  start: number,
  delimiters: string,
  parameterEnds: string,
  depth: number,
  mode: "text" | "reference" | "url",
  inFragment: boolean,
): { end: number; valueStarts: number[] } | undefined {
  let lastAt = -1;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (delimiters.includes(character) || /\s/.test(character)) break;
    if (character === "@") lastAt = index;
  }
  if (lastAt === -1) return undefined;
  // Whether the parameter holding the last `@` is a credential, and the end
  // of its value's quote (-1 when unquoted). Only openers before the `@` are
  // read, so a quote scan stays within the removed text or this authority.
  // A URL that is a parameter is split at `&` as the enclosing query reads
  // it, and also at `;` as the free-text scan reads its assignments
  // (`?https://h;token=a@b`); a credential under either reading counts, and
  // the removal runs to the furthest end any of them reads.
  const valueStarts: number[] = [];
  let quoteEnd = -1;
  for (const separators of parameterEnds.includes("&") ? ["&", "&;"] : ["&;"]) {
    let readingStart = -1;
    let readingQuoteEnd = -1;
    for (let index = start; index < lastAt; index += 1) {
      if (!separators.includes(value[index]) || (readingStart !== -1 && index < readingQuoteEnd)) continue;
      // A parameter-shaped run inside a quoted credential belongs to it.
      const key = readParameterKey(value, index + 1, delimiters);
      if (key === undefined) continue;
      readingStart = isCredentialParameterKey(key, depth < MAX_DECODE_LAYERS) ? index + key.length + 2 : -1;
      const opening = readingStart === -1 ? undefined : findQuoteOpening(value, readingStart, depth);
      readingQuoteEnd = opening === undefined ? -1 : quotedCredentialEnd(value, opening, depth, mode, inFragment) ?? value.length;
    }
    if (readingStart === -1) continue;
    valueStarts.push(readingStart);
    quoteEnd = Math.max(quoteEnd, readingQuoteEnd);
  }
  if (valueStarts.length === 0) return { end: lastAt + 1, valueStarts };
  // An empty-key segment (`&=b`) still belongs to it; a bare `&flag` does not.
  let end = lastAt + 1;
  for (;;) {
    while (end < value.length && !parameterEnds.includes(value[end]) && !/\s/.test(value[end])) end += 1;
    if (value[end] !== "&" || value[end + 1] !== "=") break;
    end += 1;
  }
  return { end: Math.max(quoteEnd, end), valueStarts };
}

/** The parameter key that starts at `start` and ends at a `=`, if any. */
function readParameterKey(value: string, start: number, delimiters: string): string | undefined {
  let index = start;
  while (index < value.length && !"&;=@".includes(value[index]) &&
    !delimiters.includes(value[index]) && !/\s/.test(value[index])) {
    index += 1;
  }
  return index > start && value[index] === "=" ? value.slice(start, index) : undefined;
}

function isRelativeUrlReference(value: string): boolean {
  return (value.includes("?") || value.includes("#")) &&
    RELATIVE_URL_REFERENCE.test(value);
}

/**
 * Redacts a path-relative URL reference (`/path`, `./path` or `../path`)
 * without resolving it, so its path keeps its original spelling. The path gets
 * free-text redaction; query and `key=value` fragment parameters are redacted
 * like absolute URL query parameters, including a hash-route fragment
 * (`#/callback?code=…` or `#!/callback?code=…`). Any other fragment is
 * removed, as it is for absolute URLs.
 */
function redactRelativeUrl(
  reference: string,
  redactionMarker: string,
  depth: number,
): string {
  // Embedded userinfo is removed before the query or fragment is split at `&`.
  const value = maskQuotedCredentials(stripEmbeddedUserinfo(reference, depth, "reference"), redactionMarker, depth, "reference");
  const hashIndex = value.indexOf("#");
  let redacted = redactPathAndQuery(
    hashIndex === -1 ? value : value.slice(0, hashIndex),
    redactionMarker,
    depth,
  );
  const fragment = hashIndex === -1 ? "" : value.slice(hashIndex + 1);
  if (fragment.startsWith("/") || fragment.startsWith("!/")) {
    redacted += `#${redactPathAndQuery(fragment, redactionMarker, depth)}`;
  } else if (isFormFragment(fragment)) {
    redacted += `#${redactFormParameters(fragment, redactionMarker, depth)}`;
  }
  return redacted;
}

/**
 * Masks credential values that open with a quote through their closing quote,
 * or to the end when an unterminated raw quote, as the free-text scan does. It
 * runs on raw text before a URL's `?` is chosen or its query is split, so `&`,
 * `?` or `#` inside a quoted credential (`?token="a&b"`, `;token="a?b"`) never
 * ends it early. Below the decode budget, `%22` or `%27` (a `URL`'s href)
 * opens one too, closed by either spelling or else by the line end. Keys come
 * from the one segmenter (`ParameterKeys`) and are classified by
 * `isCredentialParameterKey`; after a masked value the segmenter resumes past
 * it, so no byte inside a quote is ever read as a key. Only that span is
 * replaced. Unquoted values are left to the URL rules.
 */
function maskQuotedCredentials(
  value: string,
  redactionMarker: string,
  depth: number,
  mode: "text" | "reference" | "url" = "text",
  decided?: Set<number>,
): string {
  let masked = "";
  let cursor = 0;
  const quotes = new QuotedCredentials(value, depth, mode);
  for (let span = quotes.next(); span !== undefined; span = quotes.next()) {
    masked += value.slice(cursor, span.quoteIndex);
    if (span.authorization && span.quote !== "") decided?.add(masked.length);
    masked += `${span.quote}${redactionMarker}${span.quote}`;
    cursor = span.end;
  }
  return masked + value.slice(cursor);
}

type UrlPart = "path" | "query" | "fragment";

/**
 * Reads, once and forward, which part of a URL embedded in text holds each
 * index: a run that an embedded URL can span starts after whitespace, `<`, `>`
 * or a quote (as `EMBEDDED_URL` reads it), and its last `:/`, `?` and `#` give
 * the part. Callers ask for increasing indices, so each character is read
 * once. The quote pass `skip`s the values it masks; the text passes read
 * every character, so a line break inside a masked line still ends a run.
 */
class EmbeddedUrlParts {
  private scanned = 0;
  private runStart = 0;
  private schemeAt = -1;
  private queryAt = -1;
  private hashAt = -1;
  // Where the current run of scheme characters starts, and whether the
  // current text run has met its first `:/` (only that one can start a URL,
  // as `EMBEDDED_URL` consumes the whole run from there).
  private schemeCharsStart = 0;
  private runDecided = false;
  /** A span `readUrlPartValue` read to its URL's end without a separator. */
  unseparated: { from: number; end: number; separators: string } | undefined;

  constructor(private readonly text: string) {}

  /** The embedded URL part holding `index`, or undefined outside one. */
  partAt(index: number): UrlPart | undefined {
    for (; this.scanned < index; this.scanned += 1) {
      const character = this.text[this.scanned];
      const schemeCharacter = /[a-z0-9+.-]/i.test(character);
      if (schemeCharacter && !/[a-z0-9+.-]/i.test(this.text[this.scanned - 1] ?? "")) this.schemeCharsStart = this.scanned;
      if (character === "#") this.hashAt = this.scanned;
      if (character === "?" || character === "#") {
        this.queryAt = this.scanned;
      } else if (character === ":" && this.text[this.scanned + 1] === "/" && !this.runDecided && this.schemeCharsStart < this.scanned &&
        /[a-z0-9+.-]/i.test(this.text[this.scanned - 1]) &&
        // A run with no scheme (`42:/`) leaves the run open for a later
        // scheme, as the free-text URL pass reads it.
        findSchemeStart(`${this.text.slice(this.schemeCharsStart, this.scanned)}:`) !== -1) {
        this.runDecided = true;
        if (this.startsUrl(this.schemeCharsStart)) this.schemeAt = this.scanned;
      } else if (/[\s<>"']/.test(character)) {
        this.runStart = this.scanned + 1;
        this.runDecided = false;
      }
    }
    if (this.schemeAt < this.runStart) return undefined;
    return this.hashAt > this.schemeAt ? "fragment" : this.queryAt > this.schemeAt ? "query" : "path";
  }

  skip(to: number): void {
    this.scanned = Math.max(this.scanned, to);
  }

  /**
   * Whether the run from `start` is a URL the free-text URL pass redacts: a
   * scheme `findSchemeStart` accepts (`1https:` is none), not a credential
   * key (`token:/…`), and a value the URL parser reads (`h.test:bad` is none).
   * Each text run is read here at most once.
   */
  private startsUrl(start: number): boolean {
    let end = start;
    while (end < this.text.length && !/[\s<>"']/.test(this.text[end])) end += 1;
    const candidate = this.text.slice(start, end);
    const schemeStart = findSchemeStart(candidate);
    if (schemeStart === -1) return false;
    const url = candidate.slice(schemeStart);
    const scheme = /^([a-z][a-z0-9+.-]*):\//i.exec(url)?.[1];
    return scheme !== undefined && !isSecretKey(scheme) && parseUrl(url) !== undefined;
  }
}

/** Where a close in a URL part is read; outside a URL, as text. */
function partCloseMode(part: UrlPart | undefined): CloseMode {
  return part === undefined ? "text" : part === "path" ? "path" : "query";
}

/** The separators that end a parameter in a URL part. */
function partSeparators(part: UrlPart | undefined): string {
  return part === "fragment" ? "&" : part === "query" ? "&#" : "?&#";
}

/**
 * The line limit of an authorization payload whose value ends at `valueEnd`
 * inside `part` of a URL embedded in text: the part's separator that ends its
 * parameter, as in a whole URL. A parameter that runs to the end of the URL
 * (whitespace, `<`, `>`, a quote or the end) gives -1 (no limit), and so does
 * a value outside a URL: there its payload's line runs on as text. It is read
 * only when the payload takes a line extent, which covers the text read.
 */
function embeddedPartLimit(text: string, valueEnd: number, part: UrlPart | undefined): (() => number) | undefined {
  if (part === undefined) return undefined;
  return () => {
    const separators = partSeparators(part);
    const end = parameterValueEnd(text, valueEnd, `${separators}<>"'`, true);
    return end < text.length && separators.includes(text[end]) ? end : -1;
  };
}

/** Whether `text[from, to)` leaves the run an embedded URL can span. */
function leavesUrlRun(text: string, from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) {
    if (/[\s<>"']/.test(text[index])) return true;
  }
  return false;
}

/**
 * The line limit and close mode for a credential value read by a text pass
 * (`closeMode` "text"). An encoded-quoted or unquoted value inside an
 * embedded URL ends its line at the URL part's separator
 * (`embeddedPartLimit`). Its close is read as text, so glued text (`+tail`,
 * `;tail`, `%3Btail`) still takes the line up to that separator. A raw
 * quote, or a value that leaves the URL's run, reads as text.
 */
function textValueBounds(
  text: string,
  parts: EmbeddedUrlParts | undefined,
  credential: CredentialValue,
  closeMode: CloseMode,
): { lineLimit?: () => number; closeMode: CloseMode } {
  if (parts === undefined || credential.quote.length === 1) return { closeMode };
  const part = parts.partAt(credential.quoteIndex);
  if (part === undefined || leavesUrlRun(text, credential.quoteIndex, credential.end)) return { closeMode };
  return { lineLimit: embeddedPartLimit(text, credential.end, part), closeMode };
}

/**
 * An unquoted authorization value that starts at `valueStart` inside an
 * embedded URL, read as a whole URL reads it: to its URL part's separator,
 * unless it is a scheme alone (`Basic?x token`), whose payload may run on as
 * text. Otherwise undefined. It reads only up to the end it returns or to the
 * URL's end, so a run of short values stays linear.
 */
function readUrlPartValue(text: string, parts: EmbeddedUrlParts | undefined, valueStart: number): CredentialValue | undefined {
  if (parts === undefined || /^(?:["'\s]|%2[27])/i.test(text.slice(valueStart, valueStart + 3))) return undefined;
  const part = parts.partAt(valueStart);
  if (part === undefined) return undefined;
  const separators = partSeparators(part);
  // A value inside a span already read to the URL's end with no separator
  // ends there too, so that span is not read again for every later key.
  const unseparated = parts.unseparated;
  if (unseparated !== undefined && unseparated.separators === separators &&
    unseparated.from <= valueStart && valueStart <= unseparated.end) {
    return undefined;
  }
  const end = parameterValueEnd(text, valueStart, `${separators}<>"'`, true);
  if (!separators.includes(text[end])) {
    parts.unseparated = { from: valueStart, end, separators };
    return undefined;
  }
  if (end === valueStart || isAuthorizationScheme(text.slice(valueStart, end))) return undefined;
  return { end, whitespace: "", quote: "", quoteIndex: valueStart, close: -1 };
}

/** A quoted credential value: its opening quote and where its value ends. */
interface QuotedCredential {
  quoteIndex: number;
  quote: string;
  end: number;
  /** Whether an authorization key's payload was ended at this quote. */
  authorization?: boolean;
}

/**
 * The one quoted-credential locator: yields the quoted credential values of
 * `value` in order, not overlapping, as `maskQuotedCredentials` masks them.
 * The embedded authority scan reads its quote, escape and fragment state from
 * it too, so both passes close a quote at the same byte (`\` and `%5C`
 * escapes included). That scan asks only for quotes before a limit and drops
 * removed userinfo (`remove`), so a quote or `#` in it counts for nothing, as
 * in the text the quote pass later reads. Each character is read once.
 */
class QuotedCredentials {
  private readonly keys: ParameterKeys;
  private readonly active: boolean;
  /** The next credential key whose value opens with a quote, not yet read. */
  private pending: { key: string; keyStart: number; valueStart: number; quoteIndex: number; quote: string } | undefined;
  // Whether a `#` (or `?`) outside the masked values comes before the current one.
  private inFragment = false;
  private inQuery = false;
  // In text, the embedded URL part outside the masked values that holds a key,
  // so a key inside an embedded URL reads its value as that URL part does.
  private readonly parts: EmbeddedUrlParts;
  private hashScanned = 0;
  // Where each later step of a quote chain ends (`quotedCredentialEnd`).
  private readonly chains = new Map<string, number | undefined>();

  constructor(
    private readonly value: string,
    private readonly depth: number,
    private readonly mode: "text" | "reference" | "url",
  ) {
    this.keys = new ParameterKeys(value);
    this.parts = new EmbeddedUrlParts(value);
    this.active = (depth < MAX_DECODE_LAYERS ? /["']|%2[27]/ : /["']/).test(value);
  }

  /** The next quoted credential whose opening quote is before `limit`. */
  next(limit = Infinity): QuotedCredential | undefined {
    while (this.active) {
      if (this.pending === undefined) {
        const key = this.keys.next();
        if (key === undefined) return undefined;
        const opening = findQuoteOpening(this.value, key.valueStart, this.depth);
        if (opening !== undefined && isCredentialParameterKey(key.key, this.depth < MAX_DECODE_LAYERS)) {
          this.pending = { ...key, ...opening };
        }
        continue;
      }
      const { key, valueStart, quoteIndex, quote } = this.pending;
      if (quoteIndex >= limit) return undefined;
      this.pending = undefined;
      this.scanHashes(quoteIndex);
      let end = quotedCredentialEnd(this.value, { quoteIndex, quote }, this.depth, this.mode, this.inFragment, this.chains);
      if (end === undefined) continue;
      let replacementQuote = quote;
      // The payload's extent is read here, before the replacement erases its
      // scheme: from the value's first closing quote. In a whole URL its line
      // is the rest of the URL.
      if (AUTHORIZATION_KEY.test(key)) {
        const close = quote.length === 3
          ? findEncodedQuoteClose(this.value, quoteIndex + 3, quote, this.mode === "url")
          : matchCredentialValue(this.value, quoteIndex, false)?.close ?? -1;
        // In a URL or reference the payload's line ends with its parameter; a
        // path parameter's also at the query's `?`. In text, so does one inside
        // an embedded URL (`embeddedPartLimit`).
        const valueEnd = end;
        // In text, a raw quote or a payload that leaves the embedded URL's run
        // (`%22Basic v%22` with a raw space) is read as text.
        const part = this.mode === "text"
          ? quote.length === 3 && !leavesUrlRun(this.value, quoteIndex, end) ? this.parts.partAt(quoteIndex) : undefined
          : this.inFragment ? "fragment" : this.inQuery ? "query" : "path";
        const extent = credentialExtent(
          this.value,
          key,
          { end, whitespace: "", quote, quoteIndex, close: close < 0 || close > end ? -1 : close },
          -1,
          NO_DECIDED_QUOTES,
          this.mode === "text"
            ? embeddedPartLimit(this.value, valueEnd, part)
            : () => Math.max(valueEnd, parameterValueEnd(this.value, valueEnd, partSeparators(part))),
          partCloseMode(part),
        );
        end = extent.end;
        replacementQuote = extent.quote;
      }
      this.hashScanned = Math.max(this.hashScanned, end);
      this.parts.skip(end);
      this.keys.resume(Math.max(end - 1, valueStart), end);
      return { quoteIndex, quote: replacementQuote, end, authorization: AUTHORIZATION_KEY.test(key) };
    }
    return undefined;
  }

  /** Drops `value[from, to)`, which was removed: no key, quote or `#` in it counts. */
  remove(from: number, to: number): void {
    this.scanHashes(from);
    this.hashScanned = Math.max(this.hashScanned, to);
    this.parts.skip(to);
    const rewind = this.pending !== undefined && this.pending.keyStart < to;
    if (rewind) this.pending = undefined;
    this.keys.skip(from, to, rewind);
  }

  private scanHashes(to: number): void {
    for (; this.hashScanned < to; this.hashScanned += 1) {
      const character = this.value[this.hashScanned];
      if (character === "#") this.inFragment = true;
      if (character === "?") this.inQuery = true;
    }
    this.parts.partAt(to);
  }
}

/**
 * The one parameter-key segmenter. It finds each `key=` or `key:` (the key run
 * as `ASSIGNMENT_KEY` reads it) and reads the parameter key that holds the run
 * forward from the last key delimiter, so a run led by an escape or `+`
 * (`%74oken`, `status+state`) keeps its whole key. A resume floor (the end of
 * a masked value) is never crossed: bytes before it never join a key. Every
 * character is walked once, so the scan is linear.
 */
class ParameterKeys {
  private readonly pattern = new RegExp(ASSIGNMENT_KEY.source, "gi");
  private walked = 0;
  private segmentStart = 0;
  private floor = 0;

  constructor(private readonly value: string) {}

  /** Continues the search at `index`; no key starts before `floor`. */
  resume(index: number, floor: number): void {
    this.pattern.lastIndex = index;
    this.walked = Math.max(this.walked, floor);
    this.segmentStart = Math.max(this.segmentStart, floor);
  }

  /**
   * Drops the removed text `value[from, to)`: no key starts in it, and a key
   * run that crosses `to` keeps only its bytes after it. With `rewind`, a key
   * already read past `from` is read again from there.
   */
  skip(from: number, to: number, rewind: boolean): void {
    if (rewind) this.pattern.lastIndex = Math.min(this.pattern.lastIndex, from);
    this.floor = Math.max(this.floor, to);
    this.walked = Math.max(this.walked, to);
    this.segmentStart = Math.max(this.segmentStart, to);
  }

  next(): { key: string; keyStart: number; valueStart: number } | undefined {
    for (let match = this.pattern.exec(this.value); match !== null; match = this.pattern.exec(this.value)) {
      const runStart = Math.max(match.index + match[1].length, this.floor);
      const runEnd = match.index + match[1].length + match[2].length;
      const valueStart = match.index + match[0].length;
      // Resume at the `=` or `:`, which can lead the next key.
      this.pattern.lastIndex = valueStart - 1;
      if (runStart >= runEnd) continue;
      for (; this.walked < runStart; this.walked += 1) {
        if (PARAMETER_KEY_DELIMITERS.includes(this.value[this.walked])) this.segmentStart = this.walked + 1;
      }
      const keyStart = "%+".includes(this.value.charAt(runStart - 1)) && runStart > 0
        ? Math.min(this.segmentStart, runStart)
        : runStart;
      return { key: this.value.slice(keyStart, runEnd), keyStart, valueStart };
    }
    // A failed search resets `lastIndex` to 0; the segmenter stays at the end.
    this.pattern.lastIndex = this.value.length;
    return undefined;
  }
}

/**
 * Where the quoted credential value that `opening` starts ends, or undefined.
 * Its closing quote never opens a new key, so every byte up to it is masked.
 * When the quoted bytes end in a credential key's `=` (`%74oken=%22&token=%22…`),
 * that closing quote can also be read as opening the later key's value, so the
 * mask runs on through that value too: the furthest reading wins. A closed
 * later value is read the same way again; an unclosed one is read unquoted, in
 * text to the furthest of its free-text extent and its extent as a URL
 * parameter, and in a URL to its parameter's end (`#` is data when the value
 * is `inFragment`). A raw
 * quote's glued text is part of its value. Each step starts at the previous
 * closing quote, so every character is read once.
 */
function quotedCredentialEnd(
  value: string,
  opening: { quoteIndex: number; quote: string },
  depth: number,
  mode: "text" | "reference" | "url",
  inFragment: boolean,
  chains?: Map<string, number | undefined>,
): number | undefined {
  // Later steps already followed by an earlier chain (whose payload an
  // authorization key then cut back) give the same end again, so the chain
  // is read once however many keys start inside it.
  const visited: string[] = [];
  const end = followQuoteChain(value, opening, depth, mode, inFragment, chains, visited);
  if (chains !== undefined) for (const step of visited) chains.set(step, end);
  return end;
}

function followQuoteChain(
  value: string,
  opening: { quoteIndex: number; quote: string },
  depth: number,
  mode: "text" | "reference" | "url",
  inFragment: boolean,
  chains: Map<string, number | undefined> | undefined,
  visited: string[],
): number | undefined {
  let { quoteIndex, quote } = opening;
  for (let later = false; ; later = true) {
    if (later && chains !== undefined) {
      const step = `${quoteIndex}:${quote}:${inFragment}`;
      if (chains.has(step)) return chains.get(step);
      visited.push(step);
    }
    const contentStart = quoteIndex + quote.length;
    const encodedClose = quote.length === 3 ? findEncodedQuoteClose(value, contentStart, quote, mode === "url") : 0;
    const close = quote.length === 3 ? encodedClose : matchCredentialValue(value, quoteIndex, false)?.close ?? -1;
    if (close < 0) {
      if (later) {
        return mode === "text"
          ? Math.max(laterTextValueEnd(value, quoteIndex, contentStart), parameterValueEnd(value, contentStart, `&#<>"'`, true))
          : parameterValueEnd(value, contentStart, inFragment ? "&" : "&#");
      }
      return quote.length === 3 ? ~encodedClose : matchCredentialValue(value, quoteIndex)?.end;
    }
    const closeStart = value[close - 1] === '"' || value[close - 1] === "'" ? close - 1 : close - 3;
    if (!endsInCredentialKey(value, contentStart, closeStart, depth)) {
      return quote.length === 3 ? close : matchCredentialValue(value, quoteIndex)?.end;
    }
    quoteIndex = closeStart;
    quote = value.slice(closeStart, close);
  }
}

/**
 * Where an unclosed later value opened at `quoteIndex` ends in text: read
 * unquoted to its free-text end on its line, where an encoded quote (`%22…`)
 * is part of the text.
 */
function laterTextValueEnd(value: string, quoteIndex: number, contentStart: number): number {
  // After a raw quote, padding up to a line break leaves the value empty.
  let padding = contentStart;
  while (padding < value.length && (value[padding] === " " || value[padding] === "\t")) padding += 1;
  if (contentStart - quoteIndex === 1 && (value[padding] === "\r" || value[padding] === "\n")) return contentStart;
  const start = contentStart - quoteIndex === 3 ? quoteIndex : contentStart;
  return Math.max(matchCredentialValue(value, start)?.end ?? contentStart, contentStart);
}

/**
 * Whether the quoted bytes `value[from, closeStart)` end in a later
 * credential key's `=` or `:` whose value the quote at `closeStart` opens,
 * as the segmenter reads those bytes on their own.
 */
function endsInCredentialKey(value: string, from: number, closeStart: number, depth: number): boolean {
  const keys = new ParameterKeys(value.slice(from, closeStart));
  let last: { key: string; keyStart: number; valueStart: number } | undefined;
  for (let key = keys.next(); key !== undefined; key = keys.next()) last = key;
  // A key at the very start of the quoted bytes (`token="code="`) is part of
  // the value, not a later parameter.
  return last !== undefined &&
    last.keyStart > 0 &&
    isCredentialParameterKey(last.key, depth < MAX_DECODE_LAYERS) &&
    findQuoteOpening(value, from + last.valueStart, depth)?.quoteIndex === closeStart;
}

/**
 * Where a URL parameter value that starts at `start` ends: at `&` or another
 * of `ends` (`#` outside a fragment; in text also `<`, `>`, a quote and,
 * with `whitespace`, whitespace). It runs past any `&` segment without a
 * named key (`b` or `=b` in `token="a&b&view=ok`), which an unclosed quote may
 * still hold. Each character is read once.
 */
function parameterValueEnd(value: string, start: number, ends: string, whitespace = false): number {
  const isEnd = (character: string) => ends.includes(character) || (whitespace && /\s/.test(character));
  let end = start;
  for (;;) {
    while (end < value.length && !isEnd(value[end])) end += 1;
    if (value[end] !== "&") return end;
    let next = end + 1;
    while (next < value.length && value[next] !== "=" && !isEnd(value[next])) next += 1;
    // A named parameter ends the value; an empty key (`&=…`) does not.
    if (value[next] === "=" && next > end + 1) return end;
    end = next;
  }
}

/**
 * The quote that opens the value at `valueStart`, after its padding, or
 * undefined. Below the decode budget `%22` and `%27` open one too.
 */
function findQuoteOpening(
  value: string,
  valueStart: number,
  depth: number,
): { quoteIndex: number; quote: string } | undefined {
  const encoded = depth < MAX_DECODE_LAYERS;
  const padding = encoded ? QUOTE_PADDING : RAW_QUOTE_PADDING;
  padding.lastIndex = valueStart;
  const quoteIndex = valueStart + (padding.exec(value)?.[0].length ?? 0);
  const quote = ['"', "'", "%22", "%27"].find((opening) => value.startsWith(opening, quoteIndex));
  return quote === undefined || (quote.length === 3 && !encoded) ? undefined : { quoteIndex, quote };
}

/**
 * The end of a value opened by `quote` (`%22` or `%27`) at `from`: after the
 * first closing quote in either spelling that no odd run of backslashes (`\`
 * or `%5C`) escapes, as a raw quoted value reads `\"`. Without one, it is the
 * bitwise complement (`~`) of the line end (the end of a whole URL, whose
 * parser drops line breaks). The caller resumes there, so each character is
 * read once.
 */
function findEncodedQuoteClose(value: string, from: number, quote: string, wholeUrl: boolean): number {
  const raw = quote === "%22" ? '"' : "'";
  let index = from;
  for (; index < value.length && (wholeUrl || !"\r\n".includes(value[index])); index += 1) {
    const length = value[index] === raw ? 1 : value.startsWith(quote, index) ? 3 : 0;
    if (length === 0) continue;
    let escapes = 0;
    for (let start = index; start > from; escapes += 1) {
      if (value[start - 1] === "\\") start -= 1;
      else if (start - 3 >= from && /^%5c$/i.test(value.slice(start - 3, start))) start -= 3;
      else break;
    }
    if (escapes % 2 === 0) return index + length;
  }
  return ~index;
}

/**
 * Whether a raw URL parameter key (`1-state`, `%74oken`) names a credential.
 * With `decode` false (a key at the last decode layer), only its raw
 * spelling counts: decoding it would read a third layer.
 */
function isParameterSecretKey(rawKey: string, decode: boolean): boolean {
  return isAssignmentSecretKey(rawKey) || (decode && isSecretKey(decodeFormComponent(rawKey)));
}

/**
 * Whether a raw parameter key names its whole value a credential: the key
 * itself, or its trailing key run, raw or (below the last layer at `depth`)
 * decoded once (`access.token`, `x.code`, `%74oken`), unless the assignment scan decides
 * the value (`scannedValue`, the value after that scan; see `scanDecidesValue`).
 */
function ownsCredentialValue(
  rawKey: string,
  depth: number,
  scannedValue: string | undefined,
  redactionMarker: string,
): boolean {
  const decode = depth < MAX_DECODE_LAYERS;
  if (isParameterSecretKey(rawKey, decode)) return true;
  return isCredentialParameterKey(rawKey, decode) && !scanDecidesValue(rawKey, scannedValue, redactionMarker, depth);
}

// A sibling `key=` or `key:` field after an inner key's masked value (`;display=public`).
// Its key is a run the assignment scan reads as one (`display.=` is none).
const SIBLING_ASSIGNMENT = /^[;,+][a-z][a-z0-9_-]*[=:]/i;

/**
 * Whether the assignment scan, not the parameter key, decides a value: the raw
 * key ends in a credential key that a raw `;`, `:`, `=`, `+` or space leads
 * (`view:state`; not `view:route.code`, `view%3Astate` or `view:%63ode`), and
 * the scan masked that key's value and left after it nothing or a sibling
 * `key=` or `key:` field whose text, decoded within the budget at `depth`,
 * redacts to itself (`view:state=a;display=hello%20world`). Other text after
 * the mask (`;tail`, `+tail`, `%3Btail`, `,redirect=%2Fshare%23token%3D…`)
 * belongs to the parameter's value, so the key owns it whole. An undefined `scannedValue` (the scan also masked text inside
 * the raw key) leaves the value to the scan.
 */
function scanDecidesValue(
  rawKey: string,
  scannedValue: string | undefined,
  redactionMarker: string,
  depth: number,
): boolean {
  let runStart = rawKey.length;
  while (runStart > 0 && /[a-z0-9_-]/i.test(rawKey[runStart - 1])) runStart -= 1;
  if (runStart === 0 || !/[;:=+\s]/.test(rawKey[runStart - 1]) || !isAssignmentSecretKey(rawKey.slice(runStart))) {
    return false;
  }
  if (scannedValue === undefined) return true;
  let index = 0;
  while (index < scannedValue.length && /[ \t]/.test(scannedValue[index])) index += 1;
  const quote = ['"', "'", "%22", "%27"].find((opening) =>
    scannedValue.slice(index, index + opening.length).toLowerCase() === opening);
  if (quote !== undefined) index += quote.length;
  if (!scannedValue.startsWith(redactionMarker, index)) return false;
  index += redactionMarker.length;
  if (quote !== undefined && scannedValue.slice(index, index + quote.length).toLowerCase() === quote) index += quote.length;
  const rest = scannedValue.slice(index);
  if (rest === "") return true;
  return SIBLING_ASSIGNMENT.test(rest) && !redactsOnceDecoded(rest, redactionMarker, depth);
}

/** Whether `text`, decoded once within the budget at `depth`, holds text that redaction masks. */
function redactsOnceDecoded(text: string, redactionMarker: string, depth: number): boolean {
  if (depth >= MAX_DECODE_LAYERS || !PERCENT_ESCAPE.test(text)) return false;
  const decoded = decodeFormComponent(text);
  return redactParameterValue(decoded, redactionMarker, depth + 1) !== decoded;
}

/**
 * Whether a raw parameter key names a credential as the quote pre-pass and
 * the embedded authority scan both read it: its trailing key run
 * (`status+state` holds `state`) or the whole key, raw or, only with `decode`
 * (below the last decode layer), decoded once (`%74oken`, `x%2Ecode`).
 */
function isCredentialParameterKey(rawKey: string, decode = true): boolean {
  return (decode ? [rawKey, decodeFormComponent(rawKey)] : [rawKey]).some((key) => {
    let runStart = key.length;
    while (runStart > 0 && /[a-z0-9_-]/i.test(key[runStart - 1])) runStart -= 1;
    return isAssignmentSecretKey(key.slice(runStart)) || isAssignmentSecretKey(key);
  });
}

/** Every `&`-separated part of the fragment is empty or a `key=value` pair. */
function isFormFragment(fragment: string): boolean {
  return fragment.includes("=") &&
    fragment.split("&").every((parameter) => parameter === "" || FORM_PARAMETER.test(parameter));
}

function redactPathAndQuery(value: string, redactionMarker: string, depth: number): string {
  const queryIndex = value.indexOf("?");
  const path = redactFreeText(
    queryIndex === -1 ? value : value.slice(0, queryIndex),
    redactionMarker,
    depth,
    "path",
  );
  return queryIndex === -1
    ? path
    : `${path}?${redactFormParameters(value.slice(queryIndex + 1), redactionMarker, depth)}`;
}

function redactFormParameters(
  parameters: string,
  redactionMarker: string,
  depth: number,
): string {
  return parameters
    .split("&")
    .map((parameter) => redactFormParameter(parameter, redactionMarker, depth))
    .join("&");
}

/**
 * Redacts one `&`-separated parameter of a relative URL query or fragment that
 * is at decode depth `depth`. Free-text redaction comes first (embedded URLs,
 * `token:…`, `a?token=…`), so a parameter is never redacted less than the same
 * text outside a URL. Then a credential key masks the whole value, and any
 * other value is form-decoded and redacted while the budget allows.
 */
function redactFormParameter(
  parameter: string,
  redactionMarker: string,
  depth: number,
): string {
  const text = redactFreeText(parameter, redactionMarker, depth, "query");
  const valueStart = text.indexOf("=") + 1;
  if (valueStart === 0) {
    // A parameter with no raw `=` can still encode an assignment
    // (`code%3D…`): it is form-decoded and redacted like a value.
    if (depth >= MAX_DECODE_LAYERS) return text;
    const decoded = decodeFormComponent(text);
    if (decoded === text) return text;
    const redacted = redactParameterValue(decoded, redactionMarker, depth + 1);
    return redacted === decoded ? text : encodeUriComponent(redacted);
  }
  const rawKey = text.slice(0, valueStart - 1);
  if (ownsCredentialValue(rawKey, depth, text.slice(valueStart), redactionMarker)) {
    return `${rawKey}=${redactionMarker}`;
  }
  if (depth >= MAX_DECODE_LAYERS) return text;
  const rawValue = text.slice(valueStart);
  const value = decodeFormComponent(rawValue);
  if (value === rawValue) return text;
  const redacted = redactParameterValue(value, redactionMarker, depth + 1);
  return redacted === value
    ? text
    : `${text.slice(0, valueStart)}${encodeUriComponent(redacted)}`;
}

/**
 * Redacts a decoded URL parameter value at decode depth `depth`, such as a
 * redirect target. While the budget allows, the redacted value is decoded once
 * more, even when this layer already masked something, and its redacted form
 * is re-encoded in place.
 */
function redactParameterValue(
  value: string,
  redactionMarker: string,
  depth: number,
): string {
  if (value === "") return value;
  const redacted = redactText(value, redactionMarker, depth);
  if (depth >= MAX_DECODE_LAYERS || !PERCENT_ESCAPE.test(redacted)) return redacted;
  const decoded = decodePercent(redacted);
  if (decoded === redacted) return redacted;
  const redactedDecoded = redactParameterValue(decoded, redactionMarker, depth + 1);
  return redactedDecoded === decoded ? redacted : encodeUriComponent(redactedDecoded);
}

function encodeFormComponent(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

function decodeFormComponent(value: string): string {
  return decodePercent(value.replace(/\+/g, " "));
}

/**
 * Percent-decodes a value as `URLSearchParams` does: escapes are read as UTF-8
 * bytes and each malformed or non-UTF-8 byte becomes U+FFFD, so one bad escape
 * never leaves the rest of the value undecoded. Nothing throws, so a long run
 * of bad escapes stays linear.
 */
function decodePercent(value: string): string {
  return value.replace(PERCENT_ESCAPE_RUN, decodeEscapeRun);
}

function decodeEscapeRun(run: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < run.length; index += 3) {
    bytes.push(Number.parseInt(run.slice(index + 1, index + 3), 16));
  }
  let decoded = "";
  let index = 0;
  while (index < bytes.length) {
    const length = utf8SequenceLength(bytes[index]);
    const codePoint = length === 0 ? -1 : decodeUtf8Sequence(bytes, index, length);
    if (codePoint === -1) {
      decoded += "\uFFFD";
      index += 1;
    } else {
      decoded += String.fromCodePoint(codePoint);
      index += length;
    }
  }
  return decoded;
}

/** The code point of a well-formed UTF-8 sequence, or -1. */
function decodeUtf8Sequence(bytes: readonly number[], start: number, length: number): number {
  if (length === 1) return bytes[start];
  if (start + length > bytes.length) return -1;
  let codePoint = bytes[start] & (0xff >> (length + 1));
  for (let index = start + 1; index < start + length; index += 1) {
    if ((bytes[index] & 0xc0) !== 0x80) return -1;
    codePoint = (codePoint << 6) | (bytes[index] & 0x3f);
  }
  const overlong = codePoint < [0, 0, 0x80, 0x800, 0x10000][length];
  const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
  return overlong || surrogate || codePoint > 0x10ffff ? -1 : codePoint;
}

/** The byte length of a UTF-8 sequence from its lead byte, or 0 if invalid. */
function utf8SequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead < 0xe0) return 2;
  if (lead >= 0xe0 && lead < 0xf0) return 3;
  if (lead >= 0xf0 && lead < 0xf5) return 4;
  return 0;
}

/**
 * Percent-encodes a redacted value. Lone UTF-16 surrogates, which
 * `encodeURIComponent` rejects, become U+FFFD as they do in `URLSearchParams`.
 */
function encodeUriComponent(value: string): string {
  return encodeURIComponent(LONE_SURROGATE.test(value) ? toWellFormed(value) : value);
}

function toWellFormed(value: string): string {
  let wellFormed = "";
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        wellFormed += value.slice(index, index + 2);
        index += 1;
        continue;
      }
      wellFormed += "\uFFFD";
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      wellFormed += "\uFFFD";
    } else {
      wellFormed += value.charAt(index);
    }
  }
  return wellFormed;
}

/**
 * A genuine `Error` (one with the error brand) from any realm, such as a `vm`
 * context or another frame. The prototype chain is not trusted, so a record
 * made with `Object.create(Error.prototype)` is not an error in any realm.
 * Without `Error.isError`, the brand comes from `Object.prototype.toString`,
 * which would read a caller-settable `Symbol.toStringTag`: an object that has
 * one is an ordinary record, and its tag is never read.
 */
function isErrorObject(value: object): boolean {
  const isError = (Error as { isError?: (candidate: unknown) => boolean }).isError;
  if (typeof isError === "function") return isError(value);
  return !(Symbol.toStringTag in value) &&
    Object.prototype.toString.call(value) === "[object Error]";
}

function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return SECRET_KEYS.has(normalized) ||
    normalized.endsWith("_api_key") ||
    normalized.endsWith("_token") ||
    normalized.endsWith("_password") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("_authorization") ||
    normalized.endsWith("_cookie") ||
    normalized.endsWith("_credential") ||
    normalized.endsWith("_credentials");
}

function normalizeKey(key: string): string {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-z0-9]+/gi, "_");
  return trimUnderscores(normalized).toLowerCase();
}

function trimUnderscores(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "_") start += 1;
  while (end > start && value[end - 1] === "_") end -= 1;
  return value.slice(start, end);
}
