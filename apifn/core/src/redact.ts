/**
 * Credential redaction for ApiFn run reports (API-41), shared by every
 * reporter: the collections runner, its JSON, JUnit and console reporters and
 * the LogFn integration. Every function is idempotent and never recurses, and
 * every scan is linear, because the inputs (collections, scripts, remote
 * responses) are untrusted.
 *
 * Layer 1 redacts structured data exactly: URLs through the WHATWG parser,
 * headers by name, JSON by member (including name/value objects in any member
 * order) and form bodies by key. Layer 2 redacts unstructured text in three
 * passes: credential values the run already knows (the registry), a
 * line-oriented keyword rule that fails closed, and URL tokens through the
 * Layer 1 URL function. Only Layer 2 may over-redact.
 */

export const WITHHELD = "[REDACTED: withheld because it could not be sanitized]";
const TOO_DEEP = "[REDACTED: nesting too deep]";
const REPEATED = "[REDACTED: repeated reference]";
const TOO_LARGE = "[REDACTED: too many values]";
const MAX_JSON_DEPTH = 200;
/** Most objects and arrays walkJson copies; each object is visited once, so shared references and cycles stay linear. */
const MAX_JSON_NODES = 100_000;
export const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;
/** Shortest value the registry collects; shorter ones are redacted only by key. */
const MIN_VALUE_LENGTH = 4;
const SCAN_BACK_LIMIT = 16_384;
const DUMMY_BASE = "https://redaction.invalid/";
/** Report markers: a value inside one is never registered, so scrubbing a sanitized text again changes nothing. */
const MARKERS = [REDACTED, WITHHELD, TOO_DEEP, REPEATED, TOO_LARGE];

import { cookiePairs, redactCookie } from "./redact-cookie.js";
import { buildAutomaton, isWordCode, type Automaton } from "./redact-automaton.js";
import { readHeaderMap } from "./header-map.js";
import {
  BARE_WORDS,
  REDACTED,
  NAME_KEYS,
  OAUTH_CALLBACK_KEYS,
  OAUTH_EXCHANGE_KEYS,
  URL_HEADERS,
  isBaseBodyKey,
  VALUE_KEYS,
  collectable,
  decodeEscapes,
  formDecode,
  isCount,
  isOpaqueValue,
  isCredentialCookie,
  isParamName,
  isTextKeyword,
  isTokenShaped,
  normalize,
  percentDecode,
} from "./redact-keys.js";

export { DEFAULT_REDACT_HEADERS, REDACTED, isSensitiveKey } from "./redact-keys.js";
export { readHeaderMap } from "./header-map.js";

export interface RedactionOptions {
  /** Extra header names whose values are credentials (the run's redactHeaders). */
  redactHeaders?: readonly string[];
  /** Credential values the run already knows; they are scrubbed wherever they appear. */
  registry?: CredentialRegistry;
}

/** @internal */
export interface Context {
  names: ReadonlySet<string>;
  registry: CredentialRegistry;
}

/** @internal Shared with report-redaction.ts. */
export function contextOf(options: RedactionOptions = {}): Context {
  const names = new Set((options.redactHeaders ?? []).map((name) => name.trim().toLowerCase()));
  return { names, registry: options.registry ?? createCredentialRegistry(options.redactHeaders) };
}


// ---------------------------------------------------------------------------
// Registry: credential values the run knows
// ---------------------------------------------------------------------------

export interface CredentialRegistry {
  /** Records a credential value (and its JSON-escaped and percent-encoded forms). */
  add(value: unknown): void;
  collectRequest(request: { url?: unknown; headers?: unknown; body?: unknown }): void;
  collectResponse(response: { url?: unknown; headers?: unknown; body?: unknown; redirects?: unknown }): void;
  /** Records values held under credential-named keys (variables, environment). */
  collectNamed(values: Record<string, unknown> | undefined): void;
  /** Replaces every known value in text; short and numeric values only as whole words. */
  scrub(text: string): string;
  /** True for a string or number equal to a known value. */
  has(value: unknown): boolean;
}

/** Digest auth-params that carry the credential proof or are bound to it. */
const AUTH_PARAMS = new Set(["response", "cnonce", "nonce", "opaque"]);

class Registry implements CredentialRegistry {
  private readonly values = new Map<string, boolean>();
  private automaton: Automaton | undefined;
  private readonly names: ReadonlySet<string>;

  constructor(redactHeaders: readonly string[] = []) {
    this.names = new Set(redactHeaders.map((name) => name.trim().toLowerCase()));
  }

  has(value: unknown): boolean {
    return (typeof value === "string" || typeof value === "number" || typeof value === "bigint") && this.values.has(String(value));
  }

  /** Records the value as written and its JSON-escaped, percent-encoded and form-encoded (+ for space) spellings. */
  add(value: unknown): void {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return;
    const text = String(value);
    if (text.length < MIN_VALUE_LENGTH || text.length > 65_536 || text.includes(REDACTED.slice(0, 9)) || MARKERS.some((marker) => marker.includes(text))) return;
    const encoded = safe(() => encodeURIComponent(text), text);
    for (const form of [text, JSON.stringify(text).slice(1, -1), encoded, encoded.replace(/%20/g, "+")]) {
      if (!this.values.has(form)) {
        this.values.set(form, form.length < 8 || /^\d+$/.test(form) || typeof value !== "string");
        this.automaton = undefined;
      }
    }
  }

  /** Variables and environments: credential-named values, never a code (one is only an OAuth code in an exchange). */
  collectNamed(values: Record<string, unknown> | undefined): void {
    for (const [key, value] of Object.entries(values ?? {})) {
      if (isParamName(key, this.names) && collectable(key, value, this.names, false)) this.add(value);
    }
  }

  collectRequest(request: { url?: unknown; headers?: unknown; body?: unknown }): void {
    const headers = asHeaders(request.headers);
    if (typeof request.url === "string") this.collectUrl(request.url);
    this.collectHeaders(headers, typeof request.url === "string" ? request.url : undefined);
    if (typeof request.body === "string") this.collectBody(request.body, headerValue(headers, "content-type"), true);
  }

  collectResponse(response: { url?: unknown; headers?: unknown; body?: unknown; redirects?: unknown }): void {
    const headers = asHeaders(response.headers);
    const redirects = Array.isArray(response.redirects) ? (response.redirects as Array<Record<string, unknown>>) : [];
    for (const record of redirects) {
      if (typeof record?.url === "string") this.collectUrl(record.url);
      if (typeof record?.location === "string") this.collectUrl(record.location, typeof record.url === "string" ? record.url : undefined);
    }
    this.collectHeaders(headers, finalUrl(response.url, redirects));
    if (typeof response.body === "string") this.collectBody(response.body, headerValue(headers, "content-type"), false);
  }

  private collectUrl(ref: string, base?: string, depth = 0): void {
    const url = safe(() => new URL(ref, base ?? DUMMY_BASE), undefined);
    if (!url) return;
    for (const part of [url.username, url.password]) {
      this.add(part);
      this.add(percentDecode(part));
    }
    for (const param of url.pathname.split("/").flatMap((segment) => segment.split(";").slice(1))) {
      const eq = param.indexOf("=");
      if (eq > 0 && isParamName(percentDecode(param.slice(0, eq)), this.names)) [param.slice(eq + 1), percentDecode(param.slice(eq + 1))].forEach((item) => this.add(item));
    }
    // A code is an authorization code in a callback URL that also carries state; otherwise only when opaque.
    const oauth = [url.search, url.hash].some((part) => splitParams(part.slice(1)).some(([key]) => key !== undefined && OAUTH_CALLBACK_KEYS.has(key)));
    this.collectParams(url.search.slice(1), oauth, depth);
    this.collectParams(url.hash.slice(1), oauth, depth);
  }

  /** Collects credential values of a query, fragment or form body (decoded and as written), and of URLs and lists nested in values. */
  private collectParams(raw: string, oauth: boolean, depth: number): void {
    for (const [key, value, written] of splitParams(raw)) {
      if (key !== undefined) this.collectPiece(key, oauth, depth);
      if (key !== undefined && value !== "" && (isParamName(key, this.names) || isBaseBodyKey(key))) {
        if (collectable(key, value, this.names, oauth || isOpaqueValue(value))) {
          this.add(value);
          this.add(written);
        }
      }
      // A URL or list nested in any value, a credential's included (access_token=/cb?client_secret=V): its own leaves are registered too.
      this.collectPiece(value, oauth, depth);
    }
  }

  /** A key or value read as redactPiece reads it: a nested URL or list, or past MAX_NESTING the whole piece (it is redacted whole). */
  private collectPiece(piece: string, oauth: boolean, depth: number): void {
    if (!/[=@?#]/.test(piece)) return;
    if (depth >= MAX_NESTING) this.add(piece);
    else if (isUrlLike(piece)) this.collectUrl(piece, DUMMY_BASE, depth + 1);
    else this.collectParams(piece, oauth, depth + 1);
  }

  private collectHeaders(headers: Array<[string, string]>, url: string | undefined): void {
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (lower === "cookie" || lower === "set-cookie") {
        // Every cookie value is redacted in place; it is registered when its cookie is a credential by name or it is opaque (not theme=dark).
        for (const [cookieName, cookieValue] of cookiePairs(value, lower === "set-cookie")) {
          if (isCredentialCookie(cookieName, this.names) || isOpaqueValue(cookieValue)) this.add(cookieValue);
        }
      } else if (isParamName(name, this.names)) {
        if (collectable(name, value, this.names, isOpaqueValue(value)) || /^\s*(?:Bearer|Basic|Token|Digest|DPoP)\s/i.test(value)) this.add(value);
        // Auth-params of any scheme (Digest response="V", AWS4 Signature=V): a credential-named, Digest or opaque one is registered.
        for (const param of value.matchAll(/([A-Za-z0-9_-]{1,64})\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*))/g)) {
          const item = param[2] === undefined ? param[3] : param[2].replace(/\\(.)/g, "$1");
          if (AUTH_PARAMS.has(param[1].toLowerCase()) || isParamName(param[1], this.names) || isOpaqueValue(item)) this.add(item);
        }
        const scheme = /^\s*(?:Bearer|Basic|Token|Digest|DPoP)\s+(\S+)\s*$/i.exec(value);
        if (scheme) {
          this.add(scheme[1]);
          const decoded = /^basic/i.test(value.trim()) ? safe(() => atob(scheme[1]), "") : "";
          if (decoded.includes(":")) this.add(decoded.slice(decoded.indexOf(":") + 1));
        }
      } else if (URL_HEADERS.has(lower)) {
        this.collectUrl(value, url);
      }
    }
  }

  /** A code member is collected only from an OAuth exchange: a request body whose parsed top-level keys include grant_type. */
  private collectBody(body: string, contentType: string | undefined, request: boolean): void {
    const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
    if (parsed) {
      const value = parsed.value;
      const oauth = request && value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).some((key) => OAUTH_EXCHANGE_KEYS.has(key));
      this.collectJson(value, oauth);
      // Members a JSON parser drops (earlier duplicates) are still on the wire.
      for (const match of body.matchAll(/"((?:[^"\\]|\\.){1,256})"\s*:\s*/g)) {
        const key = safe(() => JSON.parse(`"${match[1]}"`) as string, match[1]);
        if (!isParamName(key, this.names, true)) continue;
        const scalar = safe(() => JSON.parse(jsonScalarAt(body, match.index! + match[0].length)) as unknown, undefined);
        if (collectable(key, scalar, this.names, oauth)) this.add(scalar);
      }
    } else if (isFormBody(body, contentType)) {
      this.collectParams(body, request && splitParams(body).some(([key]) => key !== undefined && OAUTH_EXCHANGE_KEYS.has(key)), 0);
    }
  }

  /** Collects credential-keyed leaves whatever their length; a leaf nested deeper under a credential member only when token-shaped. */
  private collectJson(root: unknown, oauth: boolean): void {
    const pending: Array<{ value: unknown; key?: string; inherited?: boolean }> = [{ value: root }];
    while (pending.length > 0) {
      const { value, key, inherited } = pending.pop()!;
      if (value === null || typeof value !== "object") {
        if (key === undefined || !collectable(key, value, this.names, oauth)) continue;
        if (typeof value === "string" ? !inherited || isTokenShaped(value) : !inherited) this.add(value);
        continue;
      }
      if (Array.isArray(value)) {
        const pair = isCredentialPair(value, this.names) ? (value[0] as string) : undefined;
        value.forEach((item, index) => pending.push(pair !== undefined && index === 1 ? { value: item, key: pair } : { value: item, key, inherited: key !== undefined }));
        continue;
      }
      const record = value as Record<string, unknown>;
      const named = credentialNameOf(record, this.names);
      for (const [member, item] of Object.entries(record)) {
        const own = isParamName(member, this.names, true) ? member : named !== undefined && VALUE_KEYS.has(member.toLowerCase()) ? named : undefined;
        pending.push(own !== undefined ? { value: item, key: own } : { value: item, key, inherited: key !== undefined });
      }
    }
  }

  scrub(text: string): string {
    return applySpans(text, this.spans(text));
  }

  /** The length of the longest end of text that begins a known value (what a cut through that value left behind). */
  danglingPrefix(text: string): number {
    if (this.values.size === 0) return 0;
    const automaton = (this.automaton ??= buildAutomaton(this.values));
    let state = 0;
    for (let i = Math.max(0, text.length - 65_536); i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      let next = automaton.edges.get(state * 65_536 + code);
      while (next === undefined && state !== 0) {
        state = automaton.fail[state];
        next = automaton.edges.get(state * 65_536 + code);
      }
      state = next ?? 0;
    }
    return automaton.depth[state];
  }

  /** The merged [start, end) ranges of known values in text. */
  spans(text: string): Array<[number, number]> {
    if (this.values.size === 0 || text.length < MIN_VALUE_LENGTH) return [];
    const automaton = (this.automaton ??= buildAutomaton(this.values));
    const intervals: Array<[number, number]> = [];
    let state = 0;
    let budget = 4 * text.length + 1_000_000;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      let next = automaton.edges.get(state * 65_536 + code);
      while (next === undefined && state !== 0) {
        state = automaton.fail[state];
        next = automaton.edges.get(state * 65_536 + code);
        if ((budget -= 1) < 0) throw new Error("credential scrub budget exceeded");
      }
      state = next ?? 0;
      let start = automaton.long[state] > 0 ? i - automaton.long[state] + 1 : i + 1;
      for (let node = automaton.bounded[state] > 0 ? state : automaton.boundedLink[state]; node > 0; node = automaton.boundedLink[node]) {
        if ((budget -= 1) < 0) throw new Error("credential scrub budget exceeded");
        const from = i - automaton.bounded[node] + 1;
        if (from < start && !isWordCode(text.charCodeAt(from - 1)) && !isWordCode(text.charCodeAt(i + 1))) start = from;
      }
      if (start > i) continue;
      while (intervals.length > 0 && intervals[intervals.length - 1][1] >= start - 1) {
        start = Math.min(start, intervals.pop()![0]);
      }
      intervals.push([start, i]);
    }
    return intervals.map(([start, end]) => [start, end + 1]);
  }
}

/** The JSON string (up to 64 KiB) or integer starting at i, or "" (scanned without a backtracking regex). */
function jsonScalarAt(text: string, i: number): string {
  if (text[i] !== '"') return /^-?\d{1,64}/.exec(text.slice(i, i + 65))?.[0] ?? "";
  for (let j = i + 1; j < text.length && j - i <= 65_536; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === '"') return text.slice(i, j + 1);
  }
  return "";
}


export function createCredentialRegistry(redactHeaders: readonly string[] = []): CredentialRegistry {
  return new Registry(redactHeaders);
}

/** @internal Shared with report-redaction.ts. How much of the end of text begins a value this module's registry knows. */
export function danglingPrefix(registry: CredentialRegistry, text: string): number {
  return registry instanceof Registry ? registry.danglingPrefix(text) : 0;
}

// ---------------------------------------------------------------------------
// Layer 1: URLs, headers, JSON and form bodies
// ---------------------------------------------------------------------------

/** @internal Shared with report-redaction.ts. */
export function safe<T, F>(work: () => T, fallback: F): T | F {
  try {
    return work();
  } catch {
    return fallback;
  }
}

/** Splits a query, fragment or form body on & only, as URLSearchParams does: [decoded key (none without =), decoded value, value as written]. */
function splitParams(raw: string): Array<[string | undefined, string, string]> {
  return raw.split("&").flatMap((part): Array<[string | undefined, string, string]> => {
    if (part === "") return [];
    const eq = part.indexOf("=");
    return eq < 0 ? [[undefined, formDecode(part), part]] : [[formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1)), part.slice(eq + 1)]];
  });
}

const MAX_NESTING = 3;
/** A decoded parameter value read as a URL reference: a scheme with slashes, a leading slash, or a ? # @ in it. */
const isUrlLike = (value: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/]|[?#@]/.test(value);
const ENCODED_REDACTED = encodeURIComponent(REDACTED);
const encodePiece = (text: string): string => safe(() => encodeURIComponent(text).split(ENCODED_REDACTED).join(REDACTED), REDACTED);

/** A URL component piece with every known value scrubbed, matched as written and then in its decoded (canonical) form. */
function scrubPiece(written: string, ctx: Context, decode: (text: string) => string): string {
  if (written.length < MIN_VALUE_LENGTH) return written;
  const scrubbed = ctx.registry.scrub(written);
  const decoded = decode(scrubbed);
  if (decoded === scrubbed) return scrubbed;
  const canonical = ctx.registry.scrub(decoded);
  return canonical === decoded ? scrubbed : encodePiece(canonical);
}

/**
 * A parameter value (or a part without =): a URL or parameter list nested in it first (up to MAX_NESTING levels),
 * then known values in the result, so a known value never hides the syntax the structured pass needs.
 */
function redactPiece(written: string, ctx: Context, depth: number): string {
  if (written === "" || written === REDACTED) return written;
  const decoded = formDecode(written);
  let out = written;
  if (/[=@?#]/.test(decoded)) {
    if (depth >= MAX_NESTING) return REDACTED;
    const nested = isUrlLike(decoded) ? redactRef(decoded, ctx, depth + 1) : redactParams(decoded, ctx, depth + 1);
    if (nested !== decoded) out = decoded === written ? nested : encodePiece(nested);
  }
  return scrubPiece(out, ctx, formDecode);
}

/**
 * Redacts parameters split on & only, keys decoded as URLSearchParams decodes them (a malformed escape stays
 * literal). A part without = and every other key's value go through redactPiece (next=/cb?code=V, a fragment URL with userinfo).
 */
function redactParams(raw: string, ctx: Context, depth = 0): string {
  return raw
    .split("&")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq < 0) return redactPiece(part, ctx, depth);
      const key = part.slice(0, eq);
      const value = part.slice(eq + 1);
      // A key is a piece too: a URL with userinfo in it (a fragment URL before ?code=1) loses the userinfo whatever the value.
      const name = formDecode(key);
      // A key the base runner's body rule masked (passcode, totp) is masked in every position, URLs included.
      const credential = value !== "" && value !== REDACTED && (isParamName(name, ctx.names) || isBaseBodyKey(name));
      return `${redactPiece(key, ctx, depth)}=${credential ? REDACTED : redactPiece(value, ctx, depth)}`;
    })
    .join("&");
}

/** Path matrix parameters (/x;jsessionid=V): a credential-named one loses its value. */
function redactMatrix(segment: string, ctx: Context): string {
  if (!segment.includes(";")) return segment;
  const [head, ...params] = segment.split(";");
  const redacted = params.map((param) => {
    const eq = param.indexOf("=");
    return eq > 0 && param.slice(eq + 1) !== REDACTED && isParamName(percentDecode(param.slice(0, eq)), ctx.names) ? `${param.slice(0, eq)}=${REDACTED}` : param;
  });
  return [head, ...redacted].join(";");
}

/** For a URL that does not parse (after the parser's whitespace stripping): its scheme and slashes, or the text before : @ ? # \ ; =. */
function failClosedUrl(ref: string): string {
  const trimmed = ref.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+/, "");
  const prefix = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*|^[\\/]{2}/.exec(trimmed);
  if (prefix) return prefix[0] + REDACTED;
  const cut = trimmed.search(/[:@?#\\;=]/);
  return cut < 0 ? trimmed : trimmed.slice(0, cut) + REDACTED;
}

/** @internal Shared with report-redaction.ts. Userinfo, credential parameters and known values (as written or decoded) in any component. */
export function urlIn(ref: string, ctx: Context, base: string | undefined, depth = 0): string {
  const url = safe(() => (base === undefined ? new URL(ref) : new URL(ref, base)), undefined);
  if (!url) {
    // A host this function already replaced (https://[REDACTED]/x): the rest of the URL is read with a placeholder host.
    const marked = /^([A-Za-z][A-Za-z0-9+.-]*:)\/\/\[REDACTED\](?=[/?#]|$)/.exec(ref);
    if (marked) {
      const placeholder = `${marked[1].toLowerCase()}//redaction.invalid`;
      const inner = urlIn(placeholder + ref.slice(marked[0].length), ctx, undefined, depth);
      if (inner.startsWith(placeholder)) return `${marked[1].toLowerCase()}//${REDACTED}${inner.slice(placeholder.length)}`;
    }
    return ctx.registry.scrub(failClosedUrl(ref));
  }
  let changed = false;
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
    changed = true;
  }
  if (!url.pathname.startsWith("/")) {
    if (scrubPiece(url.pathname, ctx, percentDecode) !== url.pathname) return url.protocol + REDACTED;
  } else {
    const segments = url.pathname.split("/");
    // A path segment key=V under a credential or base body key (/x/token=V, as the base's token= rule withheld it):
    // its value and the rest of the path are redacted, since the value may itself contain a slash.
    const keyed = segments.findIndex((segment) => {
      const eq = segment.indexOf("=");
      const key = eq > 0 ? percentDecode(segment.slice(0, eq)) : "";
      return key !== "" && segment.slice(eq + 1) !== REDACTED && (isBaseBodyKey(key) || isParamName(key, ctx.names));
    });
    if (keyed >= 0) {
      segments[keyed] = `${segments[keyed].slice(0, segments[keyed].indexOf("=") + 1)}${REDACTED}`;
      segments.length = keyed + 1;
    }
    const path = segments.map((segment) => scrubPiece(redactMatrix(segment, ctx), ctx, percentDecode)).join("/");
    if (path !== url.pathname) {
      url.pathname = path;
      changed = true;
    }
  }
  for (const part of ["search", "hash"] as const) {
    const raw = url[part].slice(1);
    const redacted = redactParams(raw, ctx, depth);
    if (redacted !== raw) {
      url[part] = redacted;
      changed = true;
    }
  }
  // The host as the parser decodes it (https://%74oken.example.test is token.example.test): a known value in it
  // replaces the whole host, which has no syntax for a marker.
  if (url.hostname.length >= MIN_VALUE_LENGTH && [url.hostname, percentDecode(url.hostname)].some((host) => ctx.registry.scrub(host) !== host)) {
    return ctx.registry.scrub(`${url.protocol}//${REDACTED}${url.port ? `:${url.port}` : ""}${url.pathname}${url.search}${url.hash}`);
  }
  return ctx.registry.scrub(changed ? url.href : ref);
}

/** A nested reference keeps its relative form when it has nothing to redact or was relative. */
function redactRef(ref: string, ctx: Context, depth: number): string {
  if (safe(() => new URL(ref), undefined)) return urlIn(ref, ctx, undefined, depth);
  const redacted = urlIn(ref, ctx, DUMMY_BASE, depth);
  if (redacted === ref || !redacted.startsWith(DUMMY_BASE)) return redacted;
  return (/^[\\/]/.test(ref) ? "/" : "") + redacted.slice(DUMMY_BASE.length);
}

/**
 * Removes userinfo and credential query and fragment parameters from a URL,
 * resolved against base by the WHATWG parser. A URL with nothing to redact is
 * returned as written; otherwise the serialized absolute URL is returned.
 */
export function redactUrl(ref: string, options: RedactionOptions & { base?: string } = {}): string {
  return urlIn(ref, contextOf(options), options.base);
}

/** The URL a response came from: the request URL resolved through each redirect hop's Location. */
/** @internal Shared with report-redaction.ts. */
export function finalUrl(requestUrl: unknown, redirects: readonly unknown[]): string | undefined {
  let url = typeof requestUrl === "string" ? requestUrl : undefined;
  for (const record of redirects as Array<Record<string, unknown> | undefined>) {
    const hop = typeof record?.url === "string" ? record.url : url;
    const next = typeof record?.location === "string" ? safe(() => new URL(record.location as string, hop).href, undefined) : undefined;
    url = next ?? hop;
  }
  return url;
}

function asHeaders(headers: unknown): Array<[string, string]> {
  return readHeaderMap(headers).headers;
}

/** @internal Shared with report-redaction.ts. */
export function headerValue(headers: Array<[string, string]>, name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name)?.[1];
}

/** @internal Shared with report-redaction.ts. */
export function redactHeaderMap(headers: unknown, ctx: Context, base: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of asHeaders(headers)) {
    const lower = name.toLowerCase();
    result[ctx.registry.scrub(name)] = safe(() => {
      if (lower === "cookie" || lower === "set-cookie") return ctx.registry.scrub(redactCookie(value, lower === "set-cookie"));
      if (isParamName(name, ctx.names)) return REDACTED;
      if (URL_HEADERS.has(lower)) return urlIn(value, ctx, base);
      return redactTextIn(value, ctx);
    }, WITHHELD);
  }
  return result;
}

export function redactHeaders(headers: Record<string, string>, options: RedactionOptions & { base?: string } = {}): Record<string, string> {
  return redactHeaderMap(headers, contextOf(options), options.base);
}

/** The credential name of a name/value object ({"name": "X-Api-Key", "value": ...} in any member order), if any. */
function credentialNameOf(record: Record<string, unknown>, names: ReadonlySet<string>): string | undefined {
  for (const [key, value] of Object.entries(record)) {
    if (NAME_KEYS.has(key.toLowerCase()) && typeof value === "string" && isParamName(value, names)) return value;
  }
  return undefined;
}

/** A [name, value] pair (header lists, form tuples) whose name is a credential name. */
const isCredentialPair = (items: unknown[], names: ReadonlySet<string>): boolean =>
  items.length === 2 && typeof items[0] === "string" && isParamName(items[0], names);

const isCredentialMember = (key: string, container: boolean, names: ReadonlySet<string>): boolean =>
  isParamName(key, names, true) || (container && VALUE_KEYS.has(key.toLowerCase()));

function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Redacts a parsed JSON value: credential members, value members of credential name/value objects, and text
 * leaves. The output is plain data: functions (a toJSON hook) and symbols are dropped and a bigint becomes a string.
 */
/** @internal Shared with report-redaction.ts. */
export function walkJson(root: unknown, ctx: Context): unknown {
  const leaf = (value: unknown): unknown => {
    if (typeof value === "string") return redactTextIn(value, ctx);
    if ((typeof value === "number" || typeof value === "bigint") && ctx.registry.has(value)) return REDACTED;
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    return typeof value === "bigint" ? String(value) : value;
  };
  if (root === null || typeof root !== "object") return leaf(root);
  const output: unknown = Array.isArray(root) ? [] : {};
  const seen = new Set<object>([root]);
  const pending: Array<{ source: object; target: unknown; depth: number }> = [{ source: root, target: output, depth: 1 }];
  while (pending.length > 0) {
    const { source, target, depth } = pending.pop()!;
    const isArray = Array.isArray(source);
    const container = isArray ? isCredentialPair(source as unknown[], ctx.names) : credentialNameOf(source as Record<string, unknown>, ctx.names) !== undefined;
    const entries: Array<[string | number, unknown]> = isArray ? [...(source as unknown[]).entries()] : Object.entries(source);
    for (const [key, value] of entries) {
      let next: unknown;
      if (isArray ? container && key === 1 : isCredentialMember(key as string, container, ctx.names)) {
        next = value === null || typeof value === "boolean" || isCount(String(key), value) ? value : REDACTED;
      } else if (value !== null && typeof value === "object") {
        if (seen.has(value)) next = REPEATED;
        else if (seen.size >= MAX_JSON_NODES) next = TOO_LARGE;
        else if (depth >= MAX_JSON_DEPTH) next = TOO_DEEP;
        else {
          seen.add(value);
          next = Array.isArray(value) ? [] : {};
          pending.push({ source: value, target: next, depth: depth + 1 });
        }
      } else {
        next = leaf(value);
      }
      if (isArray) (target as unknown[])[key as number] = next;
      else if (next !== undefined) setMember(target as Record<string, unknown>, ctx.registry.scrub(key as string), next);
    }
  }
  return output;
}

export function redactJsonValue(value: unknown, options: RedactionOptions = {}): unknown {
  return walkJson(value, contextOf(options));
}

function isFormBody(body: string, contentType: string | undefined): boolean {
  if (contentType !== undefined) return /x-www-form-urlencoded/i.test(contentType);
  return /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/.test(body);
}

/** @internal Shared with report-redaction.ts. */
export function redactBodyIn(body: string, ctx: Context, contentType: string | undefined): string {
  const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
  if (parsed) return JSON.stringify(walkJson(parsed.value, ctx), null, 2) ?? REDACTED;
  if (isFormBody(body, contentType)) return ctx.registry.scrub(redactParams(body, ctx));
  return redactTextIn(body, ctx);
}

export function redactBody(body: string | undefined, options: RedactionOptions & { contentType?: string } = {}): string | undefined {
  return body === undefined ? undefined : redactBodyIn(body, contextOf(options), options.contentType);
}

// ---------------------------------------------------------------------------
// Layer 2: unstructured text
// ---------------------------------------------------------------------------

export function redactText(text: string, options: RedactionOptions = {}): string {
  return redactTextIn(text, contextOf(options));
}

/**
 * Each pass computes its ranges on the original text, so none hides syntax another needs (a known value equal to
 * a key word); a registry that is not this module's own is applied to the result, after the other passes. A URL
 * token takes its structured redaction: a range covering its start marks it whole, ranges inside it give way to a
 * scan of its redacted form (known values, and keyword ranges before its query or fragment, which the structured
 * pass owns, so a safe #fragment stays), and a range running past it applies only when it joins a redacted value
 * that ends the token. A known value running past a token's end (a value with spaces) marks the token and the value
 * whole, and the output is scrubbed of known values once more, so every registry match survives the union.
 */
/** @internal Shared with report-redaction.ts. */
export function redactTextIn(text: string, ctx: Context): string {
  if (text.length === 0) return text;
  const own = ctx.registry instanceof Registry ? ctx.registry : undefined;
  const plain = (value: string, before = value.length, urls: UrlRange[] = []): Array<[number, number]> =>
    mergeSpans([...(own?.spans(value) ?? []), ...keywordSpans(value, ctx.names, urls).filter(([start]) => start < before)]);
  const tokens = urlTokenEdits(text, ctx);
  const known = own?.spans(text) ?? [];
  const spans = plain(text, text.length, tokens.map(([start, end, replacement]) => [start, end, replacement.endsWith(REDACTED)]));
  const kept: Array<[number, number]> = [];
  const edits: Array<[number, number, string]> = [];
  let k = 0;
  let r = 0;
  let absorbed = 0;
  let covered = 0;
  for (const [start, end, replacement] of tokens) {
    if (start < absorbed) continue;
    while (k < spans.length && spans[k][1] <= start) kept.push(spans[k++]);
    while (r < known.length && known[r][1] <= end) r += 1;
    if (start < covered || (r < known.length && known[r][0] < end)) {
      covered = Math.max(covered, r < known.length && known[r][0] < end ? known[r][1] : end);
      kept.push([start, Math.max(end, covered)]);
      continue;
    }
    if (k >= spans.length || spans[k][0] >= end) {
      if (replacement !== text.slice(start, end)) edits.push([start, end, replacement]);
      continue;
    }
    if (spans[k][0] <= start) {
      kept.push([start, end]);
      continue;
    }
    const query = replacement.search(/[?#]/);
    const redacted = applySpans(replacement, plain(replacement, query < 0 ? replacement.length : query));
    let to = end;
    // A range that started inside the token applies after it only when it joins a marker ending the token (a value
    // with spaces); otherwise the URL's structure says where its value ended, and the rest of the range is dropped.
    for (; k < spans.length && spans[k][0] < end; k += 1) {
      if (spans[k][1] > end && redacted.endsWith(REDACTED)) {
        [to, absorbed, k] = [spans[k][1], spans[k][1], k + 1];
        break;
      }
    }
    edits.push([start, to, redacted]);
  }
  for (; k < spans.length; k += 1) if (spans[k][0] >= absorbed) kept.push(spans[k]);
  const marked = mergeSpans(kept).map(([start, end]): [number, number, string] => [start, end, REDACTED]);
  const output = applyEdits(text, [...marked, ...edits].sort((a, b) => a[0] - b[0]));
  return ctx.registry.scrub(output);
}

function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [start, end] of spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

function applyEdits(text: string, edits: Array<[number, number, string]>): string {
  let out = "";
  let last = 0;
  for (const [start, end, replacement] of edits) {
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

function isKeyCode(c: number): boolean {
  return isWordCode(c) || c === 45 || c === 46 || c === 43 || c === 33 || c === 35 || c === 36 || c === 37 || c === 42 || c === 94 || c === 96 || c === 124 || c === 126;
}

const isLineBreak = (c: number): boolean => c === 10 || c === 13;
const OPENERS = "([{<";
const CLOSERS = ")]}>";

/** Length of a backslash run (at most 64, so callers stay linear) plus u+4 hex at i (an escaped character), or 0. */
function escapeLength(text: string, i: number): number {
  let j = i;
  while (text.charCodeAt(j) === 92 && j - i < 64) j += 1;
  return j > i && /^u[0-9a-fA-F]{4}/.test(text.slice(j, j + 5)) ? j - i + 5 : 0;
}

const escapedChar = (text: string, i: number, length: number): string =>
  String.fromCharCode(Number.parseInt(text.slice(i + length - 4, i + length), 16));

/** End of the key token starting at i: key characters, \uXXXX escapes of them and [segment] groups. */
function tokenEnd(text: string, i: number): number {
  let j = i;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c === 37 && /^%(?:3d|3a|26|20|22|27)/i.test(text.slice(j, j + 3))) break;
    if (isKeyCode(c)) {
      j += 1;
      continue;
    }
    const escape = c === 92 ? escapeLength(text, j) : 0;
    if (escape > 0 && isKeyCode(escapedChar(text, j, escape).charCodeAt(0))) {
      j += escape;
      continue;
    }
    if (c === 91 && j > i) {
      // The closer is looked for within 64 characters only, so a run of unclosed brackets stays linear.
      let close = -1;
      for (let k = j + 1; k < text.length && k < j + 64; k += 1) {
        if (text.charCodeAt(k) === 93) {
          close = k;
          break;
        }
      }
      if (close > j && /^\[[^\s[\]"']*\]$/.test(text.slice(j, close + 1))) {
        j = close + 1;
        continue;
      }
    }
    break;
  }
  return j;
}

/** End of the separator after a key (closing quotes and space, then : = => %3D %3A, or > of a tag), or -1. */
function separatorEnd(text: string, start: number, end: number): number {
  // A command-line flag (--password value) or a tab-separated pair (token<TAB>value).
  if (text[end] === "\t" || (text[start] === "-" && text[end] === " " && /[^\s-]/.test(text[end + 1] ?? ""))) return end + 1;
  let j = end;
  let lines = 0;
  const limit = end + 64;
  while (j < text.length && j < limit) {
    const c = text.charCodeAt(j);
    const escape = c === 92 ? escapeLength(text, j) : 0;
    if (c === 34 || c === 39 || c === 32 || c === 9) j += 1;
    else if (isLineBreak(c) && lines < 2) {
      lines += 1;
      j += 1;
    } else if (c === 92 && escape === 0) j += /[ntr]/.test(text[j + 1] ?? "") ? 2 : 1;
    else if (escape > 0 && /["' \t\n\r]/.test(escapedChar(text, j, escape))) j += escape;
    else if (c === 37 && /^%(?:22|27|20)/i.test(text.slice(j, j + 3))) j += 3;
    else break;
  }
  const c = text[j];
  if (c === ":" && text.slice(j, j + 3) !== "://") return j + 1;
  if (c === "=") {
    while (text[j] === "=") j += 1;
    return text[j] === ">" ? j + 1 : j;
  }
  if (/^%3[da]/i.test(text.slice(j, j + 3))) return j + 3;
  // An element named by the key (<password>, <ns:Password attr="x">): its content follows the start tag.
  let k = start - 2;
  while (k >= 0 && k > start - 64 && /[\w.-]/.test(text[k])) k -= 1;
  if (text[start - 1] === "<" || (text[start - 1] === ":" && text[k] === "<")) {
    const close = text.slice(end, end + 256).search(/\/?>/);
    if (close >= 0 && text[end + close] === ">") return end + close + 1;
  }
  return -1;
}

function lineStartOf(text: string, i: number): number {
  let j = i;
  while (j > 0 && !isLineBreak(text.charCodeAt(j - 1))) j -= 1;
  return j;
}

function lineEndOf(text: string, i: number): number {
  let j = i;
  while (j < text.length && !isLineBreak(text.charCodeAt(j))) j += 1;
  return j;
}

/** Marks characters inside quoted strings; strings end at a line break and an apostrophe between letters is not a quote. */
function quoteMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let quote = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (quote !== 0) {
      mask[i] = 1;
      if (isLineBreak(c)) {
        quote = 0;
        mask[i] = 0;
      } else if (c === 92) {
        if (i + 1 < text.length && !isLineBreak(text.charCodeAt(i + 1))) mask[++i] = 1;
      } else if (c === quote) quote = 0;
    } else if (c === 34 || (c === 39 && !(isWordCode(text.charCodeAt(i - 1)) && isWordCode(text.charCodeAt(i + 1))))) {
      quote = c;
      mask[i] = 1;
    }
  }
  return mask;
}

const isOpenerAt = (text: string, i: number): boolean =>
  "([{".includes(text[i]) || (text[i] === "<" && /[A-Za-z/!?[]/.test(text[i + 1] ?? ""));

class Budget {
  constructor(public left: number) {}
  spend(): boolean {
    this.left -= 1;
    return this.left >= 0;
  }
}

/** The innermost unclosed opener before from, or -1 (none within the scan limit, or a mismatched pair). */
function openerBefore(text: string, from: number, mask: Uint8Array | null, budget: Budget): number {
  const stack: string[] = [];
  for (let i = from - 1; i >= 0 && i >= from - SCAN_BACK_LIMIT; i -= 1) {
    if (!budget.spend()) return -1;
    if (mask?.[i]) continue;
    const c = text[i];
    if (CLOSERS.includes(c)) stack.push(c);
    else if (isOpenerAt(text, i)) {
      if (stack.length === 0) return i;
      if (CLOSERS[OPENERS.indexOf(c)] !== stack.pop()) return -1;
    }
  }
  return -1;
}

/** The closer matching the opener at o, or the end of the text when it is unclosed or a closer mismatches. */
function closerAfter(text: string, o: number, mask: Uint8Array | null, budget: Budget): number {
  const stack = [text[o]];
  for (let i = o + 1; i < text.length; i += 1) {
    if (!budget.spend()) return text.length;
    if (mask?.[i]) continue;
    const c = text[i];
    if (isOpenerAt(text, i)) stack.push(c);
    else if (CLOSERS.includes(c)) {
      const expected = CLOSERS[OPENERS.indexOf(stack[stack.length - 1])];
      if (c === ">" && expected !== ">") continue;
      if (c !== expected) return text.length;
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return text.length;
}

/** Extends [start, end) line by line while ( [ { opened in it stay unclosed; a mismatched closer runs to the end of the text. */
function balancedEnd(text: string, start: number, end: number, mask: Uint8Array): number {
  const stacks: [string[], string[]] = [[], []];
  let from = start;
  let to = end;
  for (;;) {
    for (let i = from; i < to; i += 1) {
      const c = text[i];
      const opener = "([{".indexOf(c);
      const closer = ")]}".indexOf(c);
      if (opener < 0 && closer < 0) continue;
      for (const [index, stack] of stacks.entries()) {
        if (index === 0 && mask[i]) continue;
        if (opener >= 0) stack.push(c);
        else if (stack.length > 0) {
          if ("([{"[closer] !== stack.pop()) return text.length;
        }
      }
    }
    if ((stacks[0].length === 0 && stacks[1].length === 0) || to >= text.length) return to;
    from = to;
    to = lineEndOf(text, to + 1);
  }
}

/** A URL token's [start, end) and whether its redacted form ends with a marker (its last value may run past it). */
type UrlRange = [number, number, boolean];

/**
 * Pass 2 spans: (a) keys with separators, (b) credential names in value position, (d) private keys, (e)
 * Bearer/Basic. A key inside a URL token whose structured redaction owns its values is left to that pass, so a
 * key after the token on the same line is still found. Line starts and ends are cached, so the scan stays linear.
 */
function keywordSpans(text: string, names: ReadonlySet<string>, urls: readonly UrlRange[] = []): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let url = 0;
  let startFrom = 0;
  let startAt = 0;
  const lineStart = (i: number): number => {
    if (i < startFrom) return lineStartOf(text, i);
    for (; startFrom < i; startFrom += 1) if (isLineBreak(text.charCodeAt(startFrom))) startAt = startFrom + 1;
    return startAt;
  };
  let endFrom = -1;
  let endAt = -1;
  const lineEnd = (i: number): number => {
    if (i < endFrom || i > endAt) [endFrom, endAt] = [i, lineEndOf(text, i)];
    return endAt;
  };
  let mask: Uint8Array | undefined;
  const getMask = (): Uint8Array => (mask ??= quoteMask(text));
  const budget = new Budget(8 * text.length + 100_000);
  let covered = 0;
  let nameValueAt = -1;
  const memo = new Map<string, boolean>();
  const cached = (token: string, work: () => boolean): boolean => {
    let hit = memo.get(token);
    if (hit === undefined) {
      hit = work();
      if (memo.size < 10_000) memo.set(token, hit);
    }
    return hit;
  };

  const container = (nameStart: number, nameEnd: number): void => {
    if (nameStart < covered) return;
    const lineStartAt = lineStart(nameStart);
    const candidates = [openerBefore(text, nameStart, getMask(), budget), openerBefore(text, nameStart, null, budget)];
    const opener = Math.min(...candidates.map((o) => (o < 0 ? lineStartAt : o)));
    let start: number;
    let end: number;
    if (candidates.includes(opener) && opener >= 0) {
      start = opener + 1;
      end = Math.max(closerAfter(text, opener, getMask(), budget), closerAfter(text, opener, null, budget));
    } else {
      start = lineStartAt;
      const lineEndAt = lineEnd(nameEnd);
      end = /^[\s"';,]*$/.test(text.slice(nameEnd, lineEndAt)) ? partEnd(text, lineStartAt, lineEndAt) : balancedEnd(text, lineStartAt, lineEndAt, getMask());
    }
    if (budget.left < 0) end = text.length;
    spans.push([start, nameStart], [nameEnd, end]);
    covered = Math.max(covered, end);
  };

  let i = 0;
  let keyCovered = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      // A backslash run is stepped over whole (an escape of a non-key character, or \n \t \r after it), never per backslash.
      const escape = escapeLength(text, i);
      if (escape === 0 || !isKeyCode(escapedChar(text, i, escape).charCodeAt(0))) {
        let run = i;
        while (text.charCodeAt(run) === 92) run += 1;
        i = escape > 0 ? i + escape : /[ntr]/.test(text[run] ?? "") ? run + 1 : run;
        continue;
      }
    } else if (!isKeyCode(c)) {
      i += 1;
      continue;
    }
    const end = tokenEnd(text, i);
    // A word longer than 256 characters is read by its last 256 (the base masked xxxtoken=V whatever its length).
    const start = end - i > 256 ? end - 256 : i;
    i = Math.max(end, i + 1);
    const token = text.slice(start, end);
    const equals = text[end] === "=";
    const keyword = cached(equals ? `${token}=` : token, () => isTextKeyword(token, names, equals));
    const nameKey = NAME_KEYS.has(normalize(decodeEscapes(token)));
    const separator = keyword || nameKey ? separatorEnd(text, start, end) : -1;
    while (url < urls.length && urls[url][1] <= start) url += 1;
    if (keyword && separator >= 0 && url < urls.length && urls[url][0] <= start && !urls[url][2]) continue;
    if (keyword && separator >= 0 && start >= keyCovered) {
      let valueStart = separator;
      while (text[valueStart] === " " || text[valueStart] === "\t") valueStart += 1;
      let valueEnd = lineEnd(valueStart);
      if (/^[\s"'{[(<\\]*$/.test(text.slice(valueStart, valueEnd))) {
        let next = valueEnd;
        while (next < text.length && /\s/.test(text[next])) next += 1;
        if (next < text.length) valueEnd = lineEndOf(text, next);
      }
      valueEnd = balancedEnd(text, valueStart, valueEnd, getMask());
      if (valueEnd > valueStart) spans.push([valueStart, valueEnd]);
      // Keep scanning inside the value for credential names in value position, but not for more keys.
      keyCovered = valueEnd;
      continue;
    }
    if (keyword && separator >= 0) continue;
    if (nameKey && separator >= 0) {
      nameValueAt = separator;
      continue;
    }
    if (!keyword || BARE_WORDS.has(normalize(decodeEscapes(token)))) continue;
    // A credential name as a whole quoted string, a whole element, or the value of a name/key member.
    let nameStart = start;
    let nameEnd = end;
    const quote = text[start - 1];
    let ahead = end;
    while (text[ahead] === "\\") ahead += 1;
    if ((quote === '"' || quote === "'") && text[ahead] === quote) {
      nameStart = start - 1;
      while (nameStart > 0 && text[nameStart - 1] === "\\") nameStart -= 1;
      nameEnd = ahead + 1;
    } else if (escapedQuoteBefore(text, start) > 0 && /^\\+u00(?:22|27)/i.test(text.slice(end, end + 12))) {
      nameStart = start - escapedQuoteBefore(text, start);
      nameEnd = end + /^\\+u00(?:22|27)/i.exec(text.slice(end, end + 12))![0].length;
    } else if (
      !(text[start - 1] === ">" && text[end] === "<") &&
      !(nameValueAt >= 0 && start - nameValueAt <= 8 && /^[\s"'\\]*$/.test(text.slice(nameValueAt, start)))
    ) {
      continue;
    }
    container(nameStart, nameEnd);
  }

  // A block runs to its END line, or to the end of the text; the search resumes after it, so each part is scanned once.
  const begin = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY)-----/g;
  for (let match = begin.exec(text); match; match = begin.exec(text)) {
    const from = match.index + match[0].length;
    const close = text.indexOf(`-----END ${match[1]}-----`, from);
    spans.push([from, close < 0 ? text.length : close]);
    if (close < 0) break;
    begin.lastIndex = close;
  }
  for (const match of text.matchAll(/\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9\-._~+/]+=*)/g)) {
    if (isTokenShaped(match[1])) spans.push([match.index! + match[0].length - match[1].length, match.index! + match[0].length]);
  }
  return spans;
}

/**
 * A name that ends its line names the lines that follow (a multipart part header): they are redacted up to the
 * part's own boundary line, found as the nearest earlier line starting with "--", or to the end of the text.
 */
function partEnd(text: string, lineStart: number, lineEnd: number): number {
  let boundary: string | undefined;
  for (let end = lineStart - 1, scanned = 0; end > 0 && scanned < SCAN_BACK_LIMIT && boundary === undefined; ) {
    while (end > 0 && isLineBreak(text.charCodeAt(end - 1))) end -= 1;
    const start = lineStartOf(text, end);
    const line = text.slice(start, end);
    if (/^--\S+$/.test(line)) boundary = line;
    scanned += end - start + 1;
    end = start;
  }
  if (boundary === undefined) return text.length;
  const blank = text.slice(lineEnd).search(/\r?\n\r?\n/);
  if (blank < 0) return text.length;
  for (let from = lineEnd + blank; from < text.length; ) {
    const start = text.indexOf(boundary, from);
    if (start < 0) return text.length;
    // Only a match at a line start is a boundary line, checked in constant time (never a scan to the line end per match).
    let after = start + boundary.length;
    if (text.startsWith("--", after)) after += 2;
    if (isLineBreak(text.charCodeAt(start - 1)) && (after === text.length || isLineBreak(text.charCodeAt(after)))) {
      return text.charCodeAt(start - 2) === 13 ? start - 2 : start - 1;
    }
    from = start + 1;
  }
  return text.length;
}

/** Length of an escaped quote (\\u0022 or \\u0027, any backslash run) ending at i, or 0. */
function escapedQuoteBefore(text: string, i: number): number {
  const from = Math.max(0, i - 12);
  const match = /\\+u00(?:22|27)$/i.exec(text.slice(from, i));
  return match ? match[0].length : 0;
}

function applySpans(text: string, spans: Array<[number, number]>): string {
  return spans.length === 0 ? text : applyEdits(text, mergeSpans(spans).map(([start, end]) => [start, end, REDACTED]));
}

const isSchemeCode = (c: number): boolean => (isWordCode(c) && c !== 95) || c === 43 || c === 46 || c === 45;
const isTokenStop = (c: number): boolean => c === 32 || isLineBreak(c);

const BRACKETS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Drops trailing punctuation from a URL token; a closing bracket stays when the token opened more than it closed before it. */
function trimUrlToken(token: string): string {
  const depth: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  for (const c of token) {
    if (c in depth) depth[c] += 1;
    else if (c in BRACKETS) depth[BRACKETS[c]] -= 1;
  }
  let end = token.length;
  while (end > 0 && `"'<>)]},.;`.includes(token[end - 1])) {
    const c = token[end - 1];
    const opener = BRACKETS[c];
    // Counts over token[0, end - 1): add back the closer at end - 1 itself.
    if (opener && depth[opener] + 1 > 0) break;
    if (opener) depth[opener] += 1;
    end -= 1;
  }
  return token.slice(0, end);
}

/** Pass 3: URL tokens with @ ? or # (from scheme: or a pair of slashes to a space or line break) and their redacted forms. */
function urlTokenEdits(text: string, ctx: Context): Array<[number, number, string]> {
  const edits: Array<[number, number, string]> = [];
  if (!/[@?#]/.test(text)) return edits;
  let termAt = -1;
  let lastAt = -1;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    let prefixEnd = -1;
    let schemeLess = false;
    if (((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) && !isSchemeCode(text.charCodeAt(i - 1))) {
      let j = i + 1;
      while (j < text.length && isSchemeCode(text.charCodeAt(j))) j += 1;
      if (text[j] !== ":") {
        i = j;
        continue;
      }
      prefixEnd = j + 1;
    } else if ((c === 47 || c === 92) && /^[\\/][\t\r\n]*[\\/]/.test(text.slice(i, i + 8))) {
      prefixEnd = i + 1;
      schemeLess = true;
    } else {
      i += 1;
      continue;
    }
    // Slashes after the scheme, with tabs and (between two slashes) line breaks, which the parser removes.
    let authority = prefixEnd;
    for (let k = prefixEnd; k < text.length && /[\\/\t\r\n]/.test(text[k]); k += 1) {
      if (/[\\/\t]/.test(text[k]) || (/[\\/]/.test(text[k - 1] ?? "") || schemeLess) && /^[\t\r\n]*[\\/]/.test(text.slice(k, k + 8))) authority = k + 1;
      else break;
    }
    let end = authority;
    while (end < text.length && !isTokenStop(text.charCodeAt(end))) end += 1;
    if (termAt < authority) {
      lastAt = -1;
      termAt = authority;
      while (termAt < text.length && !/[/?#\r\n]/.test(text[termAt])) {
        if (text[termAt] === "@") lastAt = termAt;
        termAt += 1;
      }
    }
    if (lastAt >= authority && lastAt >= end) {
      end = lastAt;
      while (end < text.length && !isTokenStop(text.charCodeAt(end))) end += 1;
    }
    const token = trimUrlToken(text.slice(i, end));
    // An authority that runs to the end of the line, with the next line starting at @, is userinfo cut by a line break.
    const slashes = schemeLess || /[\\/]/.test(text.slice(prefixEnd, authority));
    if (slashes && isLineBreak(text.charCodeAt(termAt)) && lastAt < authority && /^[\r\n\t ]*@/.test(text.slice(termAt, termAt + 64))) {
      edits.push([i, termAt, text.slice(i, authority) + REDACTED]);
      i = termAt;
      continue;
    }
    if (/[@?#]/.test(token)) {
      let replacement = urlIn(token, ctx, schemeLess ? DUMMY_BASE : undefined);
      if (schemeLess && replacement !== token && replacement.startsWith("https:")) replacement = replacement.slice("https:".length);
      edits.push([i, i + token.length, replacement]);
    }
    i = Math.max(end, i + 1);
  }
  return edits;
}
