/**
 * The credential key vocabulary of the ApiFn redaction engine (API-41): one
 * classifier (isParamName) for every structured position (query, fragment and
 * form keys, cookie and header names, JSON members, name/value names), the
 * collection rule for the run registry and the Layer 2 keyword rule. Split
 * from redact.ts, which owns the engine. Every function is linear.
 */

export const REDACTED = "[REDACTED]";

/** A plain word after an auth label (credentials., invalid_token) is prose, judged as written: a digit, padding or mixed case can make it generated. */
export function isProseAuthWord(token: string): boolean {
  // Numeric, hyphenated tokens and ones with two or more inner dots are also used as Bearer credentials.
  return !/\w\.\w+\.\w/.test(token) && (/^[a-z_.=-]*$/i.test(token) || /^[a-z\d_.=]*$/i.test(token)) && !isOpaqueValue(token);
}

export const DEFAULT_REDACT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-refresh-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-amz-security-token",
  "x-goog-api-key",
  "dpop",
];
const DEFAULT_HEADER_SET = new Set(DEFAULT_REDACT_HEADERS);
/** Exact credential keys, OAuth 1.0a and OIDC request keys included (pwd, oauth_verifier, id_token_hint, SAMLResponse). */
const EXACT_KEYS = new Set([
  "bearer", "code", "devicecode", "handoffcode", "otp", "session", "sid", "usercode", "key", "auth", "sig", "pwd",
  "idtokenhint", "logintokenhint", "samlresponse",
]);
/** Names redacted as credentials whose values are collected only when token-shaped (they also name plain data). */
const WEAK_KEYS = new Set(["key", "auth", "sig", "state", "nonce"]);
const KEY_SUFFIXES = [
  "accesskey", "apikey", "assertion", "authorization", "backupcode", "codeverifier", "cookie", "credential",
  "credentials", "jwt", "passphrase", "passwd", "password", "privatekey", "recoverycode", "secret", "secretkey",
  "sessionid", "sessionkey", "signature", "signingkey", "token", "verifier",
];
const HEADER_WORDS = ["authorization", "cert", "cookie", "credential", "hmac", "jwt", "passwd", "password", "secret", "session", "signature", "token"];
const HEADER_PARTS = new Set(["auth", "csrf", "otp", "sig", "xsrf"]);
const PARAM_ONLY_KEYS = new Set(["state", "nonce"]);
const TEXT_WORDS = [
  "token", "secret", "passw", "passphrase", "apikey", "authoriz", "credential", "cookie", "session", "signature",
  "privatekey", "accesskey", "jwt", "assertion", "csrf", "xsrf", "bearer",
];
const TEXT_EXACT = new Set(["code", "codes", "sid", "state", "auth", "pwd"]);
/** The base runner's body keys: key= anywhere in a word (xtoken=V) stays a keyword, as it was on the base. */
const BASE_TEXT_KEYS = /(?:apikey|api_key|authorization|bearer|code|handoffcode|otp|password|refreshtoken|sessiontoken|token)$/i;
/** A form body key the base runner's body rule masked (totp, passcode, barcode), whatever the classifier says. */
export const isBaseBodyKey = (key: string): boolean => BASE_TEXT_KEYS.test(key);
/** Prose words that are credential keys but do not mark a quoted name in value position. */
export const BARE_WORDS = new Set(["token", "tokens", "secret", "secrets", "key", "keys", "code", "codes", "state", "auth", "bearer"]);
export const NAME_KEYS = new Set(["name", "key", "header", "field", "param", "parameter"]);
export const VALUE_KEYS = new Set(["value", "values", "val", "content"]);
export const URL_HEADERS = new Set(["location", "content-location", "referer"]);
/** Set-Cookie attributes and the values each keeps; any other value is redacted (a cookie joined into the field may carry that name). */
const COOKIE_ATTRIBUTES = new Map<string, RegExp>([
  // A kept Path has no ? # = (Path=/cb?access_token=V is a cookie joined into the field, or a credential).
  ["path", /^\/[^\s,;"?#=]*$/],
  ["domain", /^\.?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/],
  // An RFC 1123, RFC 850 or asctime date and nothing else (Expires=Wed, V is not a date).
  [
    "expires",
    /^(?:[A-Za-z]{3,9},? \d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4} \d{1,2}:\d{2}:\d{2}(?: GMT| UTC| [+-]\d{4})?|[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{1,2}:\d{2}:\d{2} \d{4})$/,
  ],
  ["max-age", /^-?\d{1,12}$/],
  ["samesite", /^(?:strict|lax|none)$/i],
  ["priority", /^(?:low|medium|high)$/i],
  ["secure", /^$/],
  ["httponly", /^$/],
  ["partitioned", /^$/],
]);

/** A Set-Cookie part (after the first pair) that is an attribute with a well-formed value. */
export function isCookieAttribute(part: string): boolean {
  const eq = part.indexOf("=");
  const name = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
  return COOKIE_ATTRIBUTES.get(name)?.test(eq < 0 ? "" : part.slice(eq + 1).trim()) ?? false;
}

/** ignoreBOM: a decoded U+FEFF is kept, as URLSearchParams keeps it (a default decoder drops one at the start of each run). */
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Percent-decodes as WHATWG URL and URLSearchParams do: valid %XX runs as UTF-8 (U+FFFD for bad bytes), others kept. */
export const percentDecode = (text: string): string =>
  text.includes("%")
    ? text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))))
    : text;

/** Decodes a query, fragment or form component exactly as URLSearchParams does (+ is a space). */
export const formDecode = (text: string): string => percentDecode(text.replace(/\+/g, " "));

/** Decodes \uXXXX escapes (any backslash run, found without backtracking) and runs of %XX escapes. */
export function decodeEscapes(text: string): string {
  const unescaped = text.includes("\\")
    ? text.replace(/(?<!\\)\\+u([0-9a-f]{4})/gi, (_match, unicode: string) => String.fromCharCode(Number.parseInt(unicode, 16)))
    : text;
  return percentDecode(unescaped);
}

export const normalize = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The decoded key and, for bracketed form keys such as user[password], its last segment. */
function keyCandidates(key: string): string[] {
  const decoded = decodeEscapes(key).replace(/\\/g, "");
  const segment = /\[([^[\]]*)\]\s*$/.exec(decoded)?.[1];
  return segment === undefined ? [decoded] : [decoded, segment];
}

export function isSensitiveKey(key: string): boolean {
  return keyCandidates(key).some((candidate) => {
    const n = normalize(candidate);
    const singular = n.endsWith("s") ? n.slice(0, -1) : n;
    return [n, singular].some((form) => EXACT_KEYS.has(form) || KEY_SUFFIXES.some((suffix) => form.endsWith(suffix)));
  });
}

/** A plural of "token" (max_tokens): a number under it is a count, kept and never collected. */
/** A count's name: a plural count (tokens) or one naming a rate limit or a count (x-ratelimit-reset, remaining, used, limit). */
const isCountKey = (key: string): boolean => {
  const n = normalize(decodeEscapes(key));
  return n.endsWith("tokens") || n.includes("ratelimit") || /(?:remaining|used|limit|count)$/.test(n);
};

/** A number, or a decimal string (a header value), under a count's name: never a credential. */
export const isCount = (key: string, value: unknown): boolean => isCountValue(value) && isCountKey(key);

const isCountValue = (value: unknown): boolean =>
  typeof value === "number" || typeof value === "bigint" || (typeof value === "string" && /^\d{1,32}$/.test(value.trim()));

function headerWordMatch(name: string): boolean {
  const n = normalize(name);
  const lower = name.trim().toLowerCase();
  return (
    DEFAULT_HEADER_SET.has(lower) ||
    HEADER_WORDS.some((word) => n.includes(word)) ||
    (n.endsWith("key") && lower.includes("-")) ||
    lower.split(/[-_\s]+/).some((part) => HEADER_PARTS.has(part))
  );
}

/** A name whose value is a credential by name alone (configured, a credential key, or a header-shaped credential name). */
export function isCredentialName(name: string, names: ReadonlySet<string>): boolean {
  return names.has(name.trim().toLowerCase()) || isSensitiveKey(name) || keyCandidates(name).some((candidate) => candidate.includes("-") && headerWordMatch(candidate));
}

/** Metadata about a credential, not one (token_type, token_endpoint, session_expires_in): exempt from the header-word rules only. */
const METADATA_SUFFIX = /(?:type|endpoint|uri|url|expiresin|expiresat|expires|ttl|count|length|lifetime|method|methods|supported|format|policy|enabled|required)$/;

function isCredentialHeader(name: string, names: ReadonlySet<string>): boolean {
  if (isCredentialName(name, names)) return true;
  const n = normalize(name);
  return !METADATA_SUFFIX.test(n) && (headerWordMatch(name) || (n.endsWith("key") && n.length > 3));
}

/**
 * The one classifier for every structured position: query, fragment and form keys, cookie and header names, JSON
 * members and the names of name/value objects and [name, value] pairs (also the part after a nested ? ; or #). The
 * OAuth redirect parameters state and nonce are credentials everywhere except as JSON members ({"state":"completed"}).
 */
export function isParamName(key: string, names: ReadonlySet<string>, member = false): boolean {
  const nested = /[?;#]([^?;#]*)$/.exec(key)?.[1];
  return [key, ...(nested ? [nested] : [])].some(
    (form) => isCredentialHeader(form, names) || (!member && keyCandidates(form).some((candidate) => PARAM_ONLY_KEYS.has(normalize(candidate)))),
  );
}

const lastForm = (key: string): string => {
  const candidates = keyCandidates(/[?;#]([^?;#]*)$/.exec(key)?.[1] ?? key);
  const n = normalize(candidates[candidates.length - 1]);
  return n.endsWith("s") && n.length > 3 ? n.slice(0, -1) : n;
};

/**
 * Whether the registry collects the value of a credential-classified name: never a count, a code only from an
 * OAuth exchange or a URL, a weak or header-word-only name's only when token-shaped; any other one whatever its length.
 */
export function collectable(key: string, value: unknown, names: ReadonlySet<string>, oauth: boolean): boolean {
  return collectableBy(capturePolicy(key, names), value, oauth);
}

/** collectable for a name already classified (capturePolicy), so a long name shared by many values is read once. */
export function collectableBy(policy: string, value: unknown, oauth: boolean): boolean {
  if (policy === "configured") return true;
  if (policy.endsWith("+count") && isCountValue(value)) return false;
  if (policy.startsWith("code")) return oauth;
  if (policy.startsWith("strong")) return true;
  return typeof value === "string" && value.length >= 8 && isOpaqueValue(value);
}

/** The name's part of collectable's decision: configured (whatever the value), else code, strong or weak, +count refusing numbers. */
export function capturePolicy(key: string, names: ReadonlySet<string>): string {
  if ([key, /[?;#]([^?;#]*)$/.exec(key)?.[1] ?? key].some((form) => names.has(form.trim().toLowerCase()))) return "configured";
  const policy = lastForm(key) === "code" ? "code" : isStrongName(key, names) ? "strong" : "weak";
  return isCountKey(key) ? `${policy}+count` : policy;
}

/** A name whose values are credentials whatever they look like: configured or a credential key, never a code or a weak name (key, state). */
export function isStrongName(key: string, names: ReadonlySet<string>): boolean {
  const form = lastForm(key);
  // The part after a nested ? ; or # is judged on its own (app#pwd is a pwd), as isParamName reads it.
  const nested = /[?;#]([^?;#]*)$/.exec(key)?.[1];
  return form !== "code" && [key, ...(nested ? [nested] : [])].some((name) => names.has(name.trim().toLowerCase()) || (isCredentialName(name, names) && !WEAK_KEYS.has(form)));
}

/**
 * Whether the registry records a value a structured URL, form or matrix pass redacted under key: a strong name's or a
 * base body key's (totp=V) whatever it looks like; a code's (barcode, passcode too) and a weak name's only when opaque
 * (an identifier such as VALIDATION_ERROR never), with or without state beside it.
 */
export function collectableParam(key: string, value: string, names: ReadonlySet<string>): boolean {
  if (isBaseBodyKey(key) && !/code$/i.test(normalize(key)) && !isCredentialName(key, names)) return true;
  return collectable(key, value, names, isOpaqueValue(value));
}

/** text without any of chars at either end, by two index scans (linear, no backtracking). */
export function trimEnds(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** Layer 2: a word that, followed by a separator, starts a credential value (followed by =, a base body key too). */
export function isTextKeyword(token: string, names: ReadonlySet<string>, equals = false): boolean {
  if (equals && BASE_TEXT_KEYS.test(token)) return true;
  const trimmed = trimEnds(token, "!#$*+^`|~.");
  return [token, trimmed].some((form) => {
    if (form === "") return false;
    if (isCredentialName(form, names)) return true;
    return keyCandidates(form).some((candidate) => {
      const n = normalize(candidate);
      return TEXT_WORDS.some((word) => n.includes(word)) || TEXT_EXACT.has(n) || n.endsWith("key") || n.endsWith("otp") || n.endsWith("otps");
    });
  });
}

/**
 * Separated words of one case, each letters with at most one digit run (ERR42, OAUTH2, SHA256, E2E, v2), a short
 * digit run before letters (2FA, 3DS, 5XX), or digits (HTTP_404, ERR_RATE-LIMIT, ERR_2FA_REQUIRED, 2024-01-01, v_1):
 * an identifier or code, not a credential. One unseparated letter and digit run (ERR40401) is not an identifier, and
 * neither is a UUID (550E8400 has digits on both sides of its letters).
 */
const IDENTIFIER = /^(?:[A-Z]+(?:\d+[A-Z]*)?|\d{1,3}[A-Z]+|[a-z]+(?:\d+[a-z]*)?|\d{1,3}[a-z]+|\d+)(?:[_.-](?:[A-Z]+(?:\d+[A-Z]*)?|\d{1,3}[A-Z]+|[a-z]+(?:\d+[a-z]*)?|\d{1,3}[a-z]+|\d+))+$/;

/**
 * camelCase or PascalCase words (InProgress, createdAtDesc, Http404Error, OAuth2Error, Sha256Mismatch): a first word,
 * then capitalized words (one or two capitals, then lowercase), at most two digit runs of up to four digits between
 * words, three letters a word on average. Each run is maximal (lookaheads), so the test is linear.
 */
function isCamelWords(value: string): boolean {
  if (!/^(?:[A-Z]{1,2}[a-z]+|[a-z]{2,})(?![a-z])(?:(?:\d{1,4}(?!\d))?[A-Z]{1,2}[a-z]+(?![a-z]))*$/.test(value)) return false;
  const words = value.match(/[A-Z]*[a-z]+/g)!;
  return (value.match(/\d+/g)?.length ?? 0) <= 2 && words.join("").length / words.length >= 3;
}

/**
 * A value that looks generated, beyond identifier syntax: a digit or base64 punctuation, or mixed case, and not
 * camelCase/PascalCase words (not created_at, VALIDATION_ERROR, HTTP_404, InProgress, createdAtDesc or Http404Error).
 */
export const isOpaqueValue = (value: string): boolean =>
  isTokenShaped(value) && !IDENTIFIER.test(value) && !isCamelWords(value) && (/[0-9+/]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));

/** A cookie whose value is a credential by its name (a session, auth, CSRF or remember-me cookie); other cookie values are collected only when opaque. */
export const isCredentialCookie = (name: string, names: ReadonlySet<string>): boolean =>
  isParamName(name, names) || cookieWords(name).some((word) => COOKIE_WORD_END.test(word) || COOKIE_WORD_START.test(word));

/** A cookie name's words: split at separators and at a lower-to-upper case change (connect.sid, PHPSESSID, rememberMe). */
const cookieWords = (name: string): string[] => name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((word) => word.toLowerCase()).filter(Boolean);
/** A credential word ending a cookie word (sid, phpsessid, jsessionid, authtoken), or a whole word. */
const COOKIE_WORD_END = /(?:sid|sessid|session|sessionid|auth|token|csrf|xsrf|jwt|login|secret|pass|passwd|password|remember|rememberme)$/;
/** A credential word starting a cookie word (sessionstate, tokenv2, authn), never another word around it (sidebar, author). */
const COOKIE_WORD_START = /^(?:sess|token|csrf|xsrf|jwt|secret|passw|remember|auth(?!or(?!iz)))/;

/** A recorded text leaf of a masked container: token-shaped, or 8+ non-space characters that are not a plain word (test!auth!value). */
export const isLeafShaped = (value: string): boolean =>
  isTokenShaped(value) || (value.length >= 8 && !/\s/.test(value) && /[^A-Za-z]/.test(value) && /[A-Za-z0-9]/.test(value));

/** A value shaped like a token: 8+ token68 characters, not a plain word. */
export const isTokenShaped = (value: string): boolean =>
  /^[A-Za-z0-9\-._~+/]{8,}=*$/.test(value) && (/[^A-Za-z]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));

/** A code grant value (authorization_code, a device_code URN): a request body holding one is a code exchange, where a code is the credential whatever it looks like. */
export const isCodeGrant = (value: unknown): boolean => typeof value === "string" && /(?:^|[^A-Za-z0-9])code$/i.test(value.trim());

/** The credential name of a name/value object ({"name": "X-Api-Key", "value": ...} in any member order), if any. */
export function credentialNameOf(record: Record<string, unknown> | Array<[string, unknown]>, names: ReadonlySet<string>, aliases?: string[]): string | undefined {
  // The first strong alias wins whatever the member order ({name: "code", header: "Authorization"} is an Authorization value); every alias is in
  // aliases, so one whose policy accepts what the winner's refuses (a configured X-Credential-Count beside a count-named token) still captures.
  let [strong, weak]: Array<string | undefined> = [];
  // Given entries, a caller walking the same snapshot reads each member once (a getter cannot name one pair and emit another).
  for (const [key, value] of Array.isArray(record) ? record : Object.entries(record)) {
    if (!NAME_KEYS.has(key.toLowerCase()) || typeof value !== "string" || !isParamName(value, names)) continue;
    if (isStrongName(value, names)) strong ??= value;
    weak ??= value;
    aliases?.push(value);
  }
  return strong ?? weak;
}

/** A [name, value] pair (header lists, form tuples) whose name is a credential name. */
export const isCredentialPair = (items: unknown[], names: ReadonlySet<string>): boolean =>
  items.length === 2 && typeof items[0] === "string" && isParamName(items[0], names);

export const isCredentialMember = (key: string, container: boolean, names: ReadonlySet<string>): boolean =>
  isParamName(key, names, true) || (container && VALUE_KEYS.has(key.toLowerCase()));
