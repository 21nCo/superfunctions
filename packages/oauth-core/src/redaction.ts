import { bracketValueEnd, maskCredentialSpans } from "./redaction-spans.js";

const REDACTED = "[REDACTED]";

const SECRET_KEYS = new Set([
  "api_key",
  "authorization",
  "authorization_code",
  "bearer",
  "client_secret",
  "code_verifier",
  "cookie",
  "credential",
  "credentials",
  "nonce",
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
// Credential keys added after the base key set. They are masked by passes that
// run over the base passes' output, so the base masking is a floor: the added
// passes only replace text with the marker.
const ADDED_SECRET_KEYS = new Set([
  "auth_code",
  "code",
  "o_auth_code",
  "o_auth_state",
  "oauth_code",
]);
const EMBEDDED_URL = /\b[a-z][a-z0-9+.-]*:\/{1,2}[^\s<>"']+/gi;
const AUTHORIZATION_CREDENTIAL_LINE =
  /(\b(?:proxy[-_])?authorization\b["']?\s*[=:]\s*)[^\r\n]*/gi;
// Percent-escaped spellings of the authorization keys (`%61uthorization`,
// `proxy%2Dauthorization`). A key starts after a non-word character or an
// escape of one, so `x%41authorization` stays a different key. The leading
// character is captured rather than looked behind, since Safari 16.0-16.3
// lacks lookbehind.
const ESCAPED_AUTHORIZATION_LINE = new RegExp(
  "(^|%(?:[01][0-9a-f]|2[0-9a-f]|3[a-f]|40|5[b-e]|60|7[b-f])|[^a-z0-9_])" +
    `((?:${escapable("proxy")}(?:[-_]|%2d|%5f))?${escapable("authorization")}` +
    "[\"']?\\s*[=:]\\s*)[^\\r\\n]*",
  "gi",
);
const ESCAPED_AUTHORIZATION_KEY = new RegExp(ESCAPED_AUTHORIZATION_LINE.source, "i");
const KEY_VALUE_ASSIGNMENT =
  /(\b([a-z][a-z0-9_-]*)\b["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*(?=\r?\n|$)|'(?:\\.|[^'\\])*(?=\r?\n|$)|[^\r\n]+?(?=(?:[ \t,;]+[a-z][a-z0-9_-]*\b["']?\s*[=:])|\r?\n|$))/gi;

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
    return truncate(
      maskSpans(
        maskAddedUrlKeys(
          redactUrl(value, options.maxStringLength, options.redactionMarker),
          options.redactionMarker,
        ),
        options.redactionMarker,
        true,
      ),
      options.maxStringLength,
    );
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
  const enumerable = redactRecord(value as Record<string, unknown>, options, depth, ancestors);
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
        typeof key === "string" && isCredentialKey(key)
          ? options.redactionMarker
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
      isCredentialKey(key)
        ? options.redactionMarker
        : redact(value[key], options, depth + 1, ancestors),
    );
    retained += 1;
  }
  return redacted;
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

function maybeRedactUrl(
  value: string,
  maxLength: number,
  redactionMarker: string,
): string | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\//i.test(value)) return undefined;
  try {
    return redactUrl(new URL(value), maxLength, redactionMarker);
  } catch {
    return undefined;
  }
}

function redactUrl(url: URL, maxLength: number, redactionMarker: string): string {
  const copy = new URL(url.toString());
  for (const key of copy.searchParams.keys()) {
    if (isSensitiveUrlKey(key)) copy.searchParams.set(key, redactionMarker);
  }
  copy.hash = "";
  copy.username = "";
  copy.password = "";
  const serialized = copy.toString();
  return serialized.length > maxLength
    ? `${serialized.slice(0, maxLength)}…`
    : serialized;
}

function redactString(
  value: string,
  maxLength: number,
  redactionMarker: string,
): string {
  const redactedUrl = maybeRedactUrl(value, maxLength, redactionMarker);
  if (redactedUrl !== undefined) {
    return truncate(
      maskSpans(maskAddedUrlKeys(redactedUrl, redactionMarker), redactionMarker, true),
      maxLength,
    );
  }
  try {
    const base = redactBaseString(value, maxLength, redactionMarker);
    const cut = truncate(base, maxLength);
    const text = maskAddedCredentials(cut, redactionMarker, cut === base ? undefined : base);
    const whole = base.length > maxLength ? maskAddedCredentials(base, redactionMarker) : undefined;
    return truncate(maskSpans(text, redactionMarker, false, whole), maxLength);
  } catch (error) {
    // A pattern runs out of stack on a word of several million characters. Show none of the text then.
    if (!(error instanceof RangeError)) throw error;
    return (redactionMarker || REDACTED).slice(0, maxLength);
  }
}

/**
 * The last pass: credential spans in free text (see `redaction-spans.ts`),
 * over the output of every other pass. It only replaces text with the marker.
 */
function maskSpans(value: string, redactionMarker: string, inUrl = false, whole?: string): string {
  return maskCredentialSpans(value, {
    marker: redactionMarker,
    encodedMarker: encodeQueryValue(redactionMarker),
    inUrl,
    isCredentialKey,
  }, whole);
}

/** The base passes. Their output is the floor the added passes build on. */
function redactBaseString(
  value: string,
  maxLength: number,
  redactionMarker: string,
): string {
  const redactedUrl = maybeRedactUrl(value, maxLength, redactionMarker);
  if (redactedUrl !== undefined) return redactedUrl;
  const redacted = value
    .replace(
      EMBEDDED_URL,
      (candidate) => maybeRedactUrl(candidate, maxLength, redactionMarker) ?? candidate,
    )
    .replace(
      AUTHORIZATION_CREDENTIAL_LINE,
      (_match, prefix: string) => `${prefix}${redactionMarker}`,
    );
  return maskAssignments(redacted, redactionMarker);
}

/**
 * The added passes, over the base output of a string that is not itself a
 * URL: the added credential keys in embedded URL queries and in key=value
 * text, then escaped authorization keys. Each only replaces text with the
 * marker, so nothing the base masked becomes visible. An added value that
 * holds an escaped authorization key keeps that key, so the last pass still
 * masks the rest of its line.
 */
function maskAddedCredentials(value: string, redactionMarker: string, beforeCut?: string): string {
  const withUrls = value.replace(
    EMBEDDED_URL,
    (candidate) => maskAddedUrlKeys(candidate, redactionMarker, true),
  );
  const bracketSource = withUrls === value ? beforeCut : undefined;
  return maskAssignments(withUrls, redactionMarker, urlSpans(withUrls), bracketSource).replace(
    ESCAPED_AUTHORIZATION_LINE,
    (_match, lead: string, prefix: string) => `${lead}${prefix}${redactionMarker}`,
  );
}

/** Start and end offsets of the embedded URLs in `value`, in order. */
function urlSpans(value: string): Array<[number, number]> {
  return Array.from(value.matchAll(EMBEDDED_URL), (match) => [match.index, match.index + match[0].length]);
}

/**
 * Masks assignments, with URL spans for the added-key pass. With an empty marker, the
 * base pass leaves a base credential's value empty, so the scan resumes right
 * after that key's prefix instead of letting it absorb the next assignment.
 */
function maskAssignments(
  value: string,
  redactionMarker: string,
  urls?: Array<[number, number]>,
  bracketSource = value,
): string {
  // Every added key contains one of these words, so other texts need no scan.
  if (urls && !/code|state/i.test(value)) return value;
  const encodedMarker = urls ? encodeQueryValue(redactionMarker) : "";
  const pattern = new RegExp(KEY_VALUE_ASSIGNMENT.source, "gi");
  const bracketEnd = bracketValueEnd(bracketSource);
  const bracketLimit = bracketSource === value ? value.length : value.length - 1;
  let output = "";
  let copied = 0;
  let url = 0;
  for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
    const [text, prefix, key] = match;
    if (!(urls ? isAddedKey(key) : isSensitiveUrlKey(key))) {
      if (urls && !redactionMarker && isSensitiveUrlKey(key)) pattern.lastIndex = match.index + prefix.length;
      continue;
    }
    let escapedKey: string | undefined;
    if (urls) {
      while (url < urls.length && urls[url][1] <= match.index) url += 1;
      const inUrl = url < urls.length && urls[url][0] <= match.index;
      if (isMaskedValue(text.slice(prefix.length), redactionMarker, encodedMarker, inUrl)) continue;
      escapedKey = escapedAuthorizationKeyIn(text.slice(prefix.length));
    }
    // Keep the legacy match even when it extends beyond a bracketed value.
    const end = Math.max(pattern.lastIndex, Math.min(bracketLimit, bracketEnd(match.index + prefix.length)));
    // A key shared by both passes needs only one mask. An empty value left by
    // the base pass could make the added pass consume the next line.
    if (!urls && !redactionMarker && end > pattern.lastIndex && isAddedKey(key)) continue;
    if (match.index < copied) {
      copied = Math.max(copied, end);
      continue;
    }
    output += value.slice(copied, match.index) + maskAssignment(text, prefix, redactionMarker) +
      (escapedKey === undefined ? "" : ` ${escapedKey}${redactionMarker}`);
    copied = end;
  }
  return output + value.slice(copied);
}

/** The first escaped authorization key in `value` with its separator, if any. */
function escapedAuthorizationKeyIn(value: string): string | undefined {
  return ESCAPED_AUTHORIZATION_KEY.exec(value)?.[2];
}

/**
 * Whether a key=value value is already just the marker. Inside an embedded
 * URL, the URL pass leaves `%5BREDACTED%5D` followed by the next `&`
 * parameters. An encoded marker that reads the same as the raw one proves
 * nothing.
 */
function isMaskedValue(
  value: string,
  redactionMarker: string,
  encodedMarker: string,
  inUrl: boolean,
): boolean {
  if (!redactionMarker) return false;
  if (value === redactionMarker) return true;
  return inUrl && encodedMarker !== redactionMarker &&
    (value === encodedMarker || value.startsWith(`${encodedMarker}&`));
}

/**
 * Masks the values of added credential keys in a serialized URL's query in
 * place, leaving every other character as it was. In text, a value that holds
 * an escaped authorization key keeps that key as its own segment for the
 * line pass.
 */
function maskAddedUrlKeys(url: string, redactionMarker: string, inText = false): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;
  const hashStart = url.indexOf("#", queryStart);
  const queryEnd = hashStart === -1 ? url.length : hashStart;
  let encodedMarker: string | undefined;
  let changed = false;
  const segments = url.slice(queryStart + 1, queryEnd).split("&").map((segment) => {
    const [entry] = new URLSearchParams(segment);
    if (!entry || !isAddedKey(entry[0])) return segment;
    encodedMarker ??= encodeQueryValue(redactionMarker);
    const separator = segment.indexOf("=");
    const escapedKey = inText && separator !== -1
      ? escapedAuthorizationKeyIn(segment.slice(separator + 1))
      : undefined;
    const masked = `${separator === -1 ? segment : segment.slice(0, separator)}=${encodedMarker}` +
      (escapedKey === undefined ? "" : `&${escapedKey}${encodedMarker}`);
    if (masked !== segment) changed = true;
    return masked;
  });
  return changed
    ? `${url.slice(0, queryStart + 1)}${segments.join("&")}${url.slice(queryEnd)}`
    : url;
}

function maskAssignment(match: string, prefix: string, redactionMarker: string): string {
  const valueStart = match.slice(prefix.length, prefix.length + 1);
  const quote = valueStart === '"' || valueStart === "'" ? valueStart : "";
  return `${prefix}${quote}${redactionMarker}${quote}`;
}

function encodeQueryValue(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function isSensitiveUrlKey(key: string): boolean {
  return normalizeKey(key) === "code" || isSecretKey(key);
}

function isCredentialKey(key: string): boolean {
  return isSecretKey(key) || isAddedKey(key);
}

function isAddedKey(key: string): boolean {
  return ADDED_SECRET_KEYS.has(normalizeKey(key));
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

/** Matches `word` with any of its characters percent-escaped. */
function escapable(word: string): string {
  return [...word].map((char) => {
    const lower = char.toLowerCase().charCodeAt(0).toString(16);
    const upper = char.toUpperCase().charCodeAt(0).toString(16);
    return lower === upper ? `(?:${char}|%${lower})` : `(?:${char}|%${lower}|%${upper})`;
  }).join("");
}
