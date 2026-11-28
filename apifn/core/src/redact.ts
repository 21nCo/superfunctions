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
const STAND_IN_HOST = "redaction.invalid";
const DUMMY_BASE = `https://${STAND_IN_HOST}/`;
/** A stand-in directory a relative-path reference's .. segments climb out of. */
const STAND_IN_DIR = "redaction.invalid-dir/";
/** Report markers: a value inside one is never registered, so scrubbing a sanitized text again changes nothing. */
const MARKERS = [REDACTED, WITHHELD, TOO_DEEP, REPEATED, TOO_LARGE];

import { redactCookie } from "./redact-cookie.js";
import { buildAutomaton, isWordCode, spansOf, type Automaton } from "./redact-automaton.js";
import {
  isLineBreak,
  trimUrlToken,
} from "./redact-scan.js";
import { readHeaderMap } from "./header-map.js";
import { applyEdits, applySpans, keywordSpans, mergeSpans, type UrlRange } from "./redact-text.js";
import {
  REDACTED,
  NAME_KEYS,
  OAUTH_EXCHANGE_KEYS,
  URL_HEADERS,
  isBaseBodyKey,
  VALUE_KEYS,
  collectable,
  collectableParam,
  formDecode,
  isCount,
  isOpaqueValue,
  isCredentialCookie,
  isParamName,
  isStrongName,
  isTokenShaped,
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

/**
 * @internal What a structured pass replaced, reported while it redacts, so the registry records exactly what the
 * structured passes redact (one parse for both; only the weak-name gate differs).
 */
export interface Capture {
  /** Values a pass replaced under the key that named them, the decoded value first; no key: recorded whatever they are. */
  found(key: string | undefined, values: readonly string[]): void;
  /** A URL with credential syntax the parser could not read: the credentials it carried are unknown. */
  unparsed(): void;
}

/** @internal */
export interface Context {
  names: ReadonlySet<string>;
  registry: CredentialRegistry;
  capture?: Capture;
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
/** Headers whose value starts with an auth scheme (RFC 9110 credentials). */
const AUTH_HEADERS = new Set(["authorization", "proxy-authorization"]);
/** An auth-param (name=value with a value), read by the auth-param rule rather than as a token. */
const AUTH_PARAM = /^[A-Za-z0-9_-]{1,64}=[^=]/;
/** An auth scheme token and the single credential after it (RFC 9110 credentials in token68 form). */
const AUTH_SCHEME = /^\s*([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)\s+(\S+)\s*$/;

/** A grant_type that exchanges a code (authorization_code, a device_code URN): there a code member is the credential whatever it looks like. */
const isCodeExchange = (key: string, value: unknown): boolean =>
  OAUTH_EXCHANGE_KEYS.has(key) && typeof value === "string" && /(?:^|[^A-Za-z0-9])code$/i.test(value.trim());

const utf8Bytes = new TextDecoder("utf-8");

/** The password of a Basic credential, decoded as UTF-8 (RFC 7617) and as atob's Latin-1 byte string when they differ. */
function basicPasswords(token: string): string[] {
  const latin1 = safe(() => atob(token), "");
  const utf8 = safe(() => utf8Bytes.decode(Uint8Array.from(latin1, (char) => char.charCodeAt(0))), latin1);
  return [...new Set([utf8, latin1])].filter((decoded) => decoded.includes(":")).map((decoded) => decoded.slice(decoded.indexOf(":") + 1));
}

class Registry implements CredentialRegistry {
  private readonly values = new Map<string, boolean>();
  /** The longest registered spelling (an encoded form may be up to 9 times its value's length). */
  private longest = 0;
  /**
   * The values in log-structured automata: a value added since the last scan waits in pending, and a scan builds
   * pending into a level and merges it with each newer level no larger than it (a binary counter), so each value is
   * rebuilt O(log n) times and a scan runs O(log n) automata, however adds and scrubs interleave.
   */
  private levels: Array<{ values: Map<string, boolean>; automaton: Automaton; lower?: Automaton }> = [];
  private pending = new Map<string, boolean>();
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
        this.pending.set(form, this.values.get(form)!);
        this.longest = Math.max(this.longest, form.length);
      }
    }
  }

  /** Variables and environments: credential-named values, never a code (one is only an OAuth code in an exchange). */
  collectNamed(values: Record<string, unknown> | undefined): void {
    for (const [key, value] of Object.entries(values ?? {})) {
      if (isParamName(key, this.names) && collectable(key, value, this.names, false)) this.add(value);
    }
  }

  /**
   * Set when a source read during the current collection was incomplete (a URL that did not parse, a header map that
   * is not all text, a url, body or redirect list of the wrong type); collectRequest and collectResponse then throw.
   */
  private incompleteSeen = false;

  /** A context whose structured passes report what they replace to this registry (an empty registry scrubs nothing). */
  private collecting(exchange = false): Context {
    return {
      names: this.names,
      registry: (EMPTY ??= new Registry()),
      capture: {
        found: (key, values) => {
          const value = values[0] ?? "";
          if (key === undefined || collectableParam(key, value, this.names) || (exchange && collectable(key, value, this.names, true))) values.forEach((item) => this.add(item));
        },
        unparsed: () => {
          this.incompleteSeen = true;
        },
      },
    };
  }

  /** Runs a collection; an incomplete source in it makes it throw after everything else was collected. */
  private guarded(work: () => void): void {
    this.incompleteSeen = false;
    try {
      work();
    } catch {
      this.incompleteSeen = true;
    }
    if (this.incompleteSeen) {
      this.incompleteSeen = false;
      throw new Error("A source could not be read completely; the credentials it carried are unknown");
    }
  }

  /** The text fields of a header map, noting a map that is not all text as incomplete. */
  private headersOf(headers: unknown): Array<[string, string]> {
    const map = readHeaderMap(headers);
    if (!map.complete) this.incompleteSeen = true;
    return map.headers;
  }

  /** A text field, or undefined; a field that is there but is not text is incomplete. */
  private textOf(value: unknown): string | undefined {
    if (value !== undefined && value !== null && typeof value !== "string") this.incompleteSeen = true;
    return typeof value === "string" ? value : undefined;
  }

  collectRequest(request: { url?: unknown; headers?: unknown; body?: unknown }): void {
    this.guarded(() => {
      const headers = this.headersOf(request.headers);
      const url = this.textOf(request.url);
      if (url !== undefined) this.collectUrl(url);
      this.collectHeaders(headers, url);
      this.collectAnyBody(request.body, headerValue(headers, "content-type"), true);
    });
  }

  collectResponse(response: { url?: unknown; headers?: unknown; body?: unknown; redirects?: unknown }): void {
    this.guarded(() => {
      const headers = this.headersOf(response.headers);
      if (response.redirects !== undefined && response.redirects !== null && !Array.isArray(response.redirects)) this.incompleteSeen = true;
      const redirects = Array.isArray(response.redirects) ? (response.redirects as Array<Record<string, unknown>>) : [];
      for (const record of redirects) {
        const url = this.textOf(record?.url);
        const location = this.textOf(record?.location);
        if (url !== undefined) this.collectUrl(url);
        if (location !== undefined) this.collectUrl(location, url);
      }
      // A response's own URL (a hop a custom client reports through onReceived) holds values of its own, not only a base.
      const url = this.textOf(response.url);
      if (url !== undefined) this.collectUrl(url);
      this.collectHeaders(headers, finalUrl(url, redirects));
      this.collectAnyBody(response.body, headerValue(headers, "content-type"), false);
    });
  }

  /** The values urlIn redacts in the URL (userinfo, keyed path segments, matrix, query, fragment and nested values). */
  private collectUrl(ref: string, base?: string): void {
    if (base !== undefined) {
      urlIn(ref, this.collecting(), base);
      return;
    }
    // A top-level URL is read with the emitter's parse (on its own: https:alice:V@host has userinfo) when it parses
    // that way, and against a stand-in too (the union: there it is a path); a relative one only against the stand-in.
    const own = safe(() => new URL(ref), undefined) !== undefined;
    if (own) urlIn(ref, this.collecting(), undefined);
    urlIn(ref, own ? recordOnly(this.collecting()) : this.collecting(), DUMMY_BASE);
  }

  private collectHeaders(headers: Array<[string, string]>, url: string | undefined): void {
    const base = baseOf(url ?? DUMMY_BASE);
    // Each cookie name is classified once per map (a Set-Cookie field reports every attribute under its owner's name).
    const cookieNames = new Map<string, boolean>();
    const credentialCookie = (name: string): boolean => {
      let credential = cookieNames.get(name);
      if (credential === undefined) cookieNames.set(name, (credential = isCredentialCookie(name, this.names)));
      return credential;
    };
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (lower === "cookie" || lower === "set-cookie") {
        // Every cookie value is redacted in place; it is registered when its cookie is a credential by name or it is opaque (not theme=dark).
        redactCookie(value, lower === "set-cookie", (cookieName, cookieValue) => {
          if (credentialCookie(cookieName) || isOpaqueValue(cookieValue)) this.add(cookieValue);
        });
      } else if (isParamName(name, this.names)) {
        // The auth-scheme rule (any scheme and the one credential after it) applies only to a credential header
        // (Authorization, X-Api-Key, a configured name); under a weak or generic name (code: HTTP 404, X-Auth-Request-*
        // with ?state=pending) a value is registered only when it looks generated.
        const strong = isStrongName(name, this.names);
        const scheme = AUTH_SCHEME.exec(value);
        if (collectable(name, value, this.names, isOpaqueValue(value)) || (scheme && strong)) this.add(value);
        // Auth-params (Digest response="V", AWS4 Signature=V): a strong header's Digest params, a credential-named
        // param that passes the weak-name gate, or an opaque value.
        for (const param of value.matchAll(/([A-Za-z0-9_-]{1,64})\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*))/g)) {
          const item = param[2] === undefined ? param[3] : param[2].replace(/\\(.)/g, "$1");
          const named = isParamName(param[1], this.names) && collectableParam(param[1], item, this.names);
          if ((strong && AUTH_PARAMS.has(param[1].toLowerCase())) || named || isOpaqueValue(item)) this.add(item);
        }
        // The credential after any auth scheme (Bearer, Negotiate, NTLM, SSWS, ApiKey): a credential header's whatever
        // it looks like, a weak-named header's only when opaque.
        if (scheme && (strong || isOpaqueValue(scheme[2]))) {
          this.add(scheme[2]);
          if (/^basic$/i.test(scheme[1])) basicPasswords(scheme[2]).forEach((password) => this.add(password));
        }
        // A credential header that is not one value or a scheme and one token (Bearer V extra) is masked whole: each
        // whitespace-separated token in it is registered too (after the scheme of an Authorization header), except
        // auth-params (name=value), which the rule above reads.
        const tokens = value.trim().split(/\s+/);
        if (strong && !scheme && tokens.length > 1) {
          for (const token of tokens.slice(AUTH_HEADERS.has(lower) ? 1 : 0)) if (!AUTH_PARAM.test(token)) this.add(token.replace(/,$/, ""));
        }
      } else if (URL_HEADERS.has(lower)) {
        refIn(value, this.collecting(), base);
      } else {
        // Any other header (Link: <https://h/next?access_token=V>, Refresh: 0; url=...): what the text passes'
        // URL-token pass redacts in it is registered, as for Location.
        redactTextIn(value, this.collecting());
      }
    }
  }

  /** A text body by its content, a parsed one (an object a direct result carries) as JSON; a function or symbol is unreadable. */
  private collectAnyBody(body: unknown, contentType: string | undefined, request: boolean): void {
    if (typeof body === "string") this.collectBody(body, contentType, request);
    else if (typeof body === "function" || typeof body === "symbol") this.incompleteSeen = true;
    else if (body !== null && typeof body === "object") this.collectJson(body, false);
  }

  /** A code member is collected whatever it looks like only from a code exchange: a request body whose grant_type is a code grant. */
  private collectBody(body: string, contentType: string | undefined, request: boolean): void {
    const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
    if (parsed) {
      const value = parsed.value;
      const oauth = request && value !== null && typeof value === "object" && !Array.isArray(value) && Object.entries(value).some(([key, item]) => isCodeExchange(key, item));
      this.collectJson(value, oauth);
      // Members a JSON parser drops (earlier duplicates) are still on the wire.
      for (const match of body.matchAll(/"((?:[^"\\]|\\.){1,256})"\s*:\s*/g)) {
        const key = safe(() => JSON.parse(`"${match[1]}"`) as string, match[1]);
        if (!isParamName(key, this.names, true)) continue;
        const scalar = safe(() => JSON.parse(jsonScalarAt(body, match.index! + match[0].length)) as unknown, undefined);
        if (collectable(key, scalar, this.names, oauth)) this.add(scalar);
      }
    } else if (isFormBody(body, contentType)) {
      // The values redactParams redacts; in a token-endpoint exchange (grant_type=...) a code is recorded whatever it looks like.
      redactParams(body, this.collecting(request && splitParams(body).some(([key, value]) => key !== undefined && isCodeExchange(key, value))));
    } else if (request) {
      // A text request body: what the text passes' URL-token pass redacts in it is registered, as for a header.
      redactTextIn(body, this.collecting());
    }
  }

  /** Collects credential-keyed leaves whatever their length; a leaf nested deeper under a credential member only when token-shaped. */
  private collectJson(root: unknown, oauth: boolean): void {
    const pending: Array<{ value: unknown; key?: string; inherited?: boolean }> = [{ value: root }];
    // A parsed object a direct result carries may share references or be cyclic: each object is read once, and a
    // tree larger than walkJson copies is not read completely.
    const seen = new Set<object>();
    while (pending.length > 0) {
      const { value, key, inherited } = pending.pop()!;
      if (value !== null && typeof value === "object") {
        if (seen.has(value)) continue;
        if (seen.size >= MAX_JSON_NODES) {
          this.incompleteSeen = true;
          return;
        }
        seen.add(value);
      }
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

  /** The automata over every registered value, with pending values built into a level first. */
  private automata(): Array<{ values: Map<string, boolean>; automaton: Automaton; lower?: Automaton }> {
    if (this.pending.size > 0) {
      let values = this.pending;
      this.pending = new Map();
      while (this.levels.length > 0 && this.levels[this.levels.length - 1].values.size <= values.size) {
        values = new Map([...this.levels.pop()!.values, ...values]);
      }
      this.levels.push({ values, automaton: buildAutomaton(values) });
    }
    return this.levels;
  }

  /** The length of the longest end of text that begins a known value (what a cut through that value left behind). */
  danglingPrefix(text: string): number {
    let longest = 0;
    for (const { automaton } of this.automata()) {
      let state = 0;
      // A dangling end is shorter than the longest spelling, so the scan starts that far back and covers every form.
      for (let i = Math.max(0, text.length - this.longest); i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        let next = automaton.edges.get(state * 65_536 + code);
        while (next === undefined && state !== 0) {
          state = automaton.fail[state];
          next = automaton.edges.get(state * 65_536 + code);
        }
        state = next ?? 0;
      }
      longest = Math.max(longest, automaton.depth[state]);
    }
    return longest;
  }

  /** Whether a host holds a known value, compared without case (a host is case-insensitive and the parser lowercases it). */
  inHost(host: string): boolean {
    if (this.values.size === 0 || host.length < MIN_VALUE_LENGTH) return false;
    const lower = host.toLowerCase();
    return this.automata().some((level) => {
      level.lower ??= buildAutomaton(new Map([...level.values].map(([value, bounded]) => [value.toLowerCase(), bounded])));
      return spansOf(lower, level.lower).length > 0;
    });
  }

  /** The merged [start, end) ranges of known values in text. */
  spans(text: string): Array<[number, number]> {
    if (this.values.size === 0 || text.length < MIN_VALUE_LENGTH) return [];
    const levels = this.automata();
    if (levels.length === 1) return spansOf(text, levels[0].automaton);
    const all = levels.flatMap(({ automaton }) => spansOf(text, automaton)).sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    // Adjacent ranges merge, as one automaton's do.
    for (const [start, end] of all) {
      const last = merged[merged.length - 1];
      if (last && last[1] >= start) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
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


/** The empty registry the collecting passes run with, so they see every value as written. */
let EMPTY: Registry | undefined;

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

/**
 * A reference as the WHATWG parser reads it before tokenizing: every tab and newline removed and leading and trailing
 * C0 controls and spaces stripped (index scans, linear whatever the input). Every rooted and URL test reads this form.
 */
function urlText(ref: string): string {
  const text = /[\t\n\r]/.test(ref) ? ref.replace(/[\t\n\r]/g, "") : ref;
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 32) start += 1;
  while (end > start && text.charCodeAt(end - 1) <= 32) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}
/** The scheme of a reference (lowercased, with its colon), if it names one. */
const schemeOf = (ref: string): string | undefined => /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(urlText(ref))?.[0].toLowerCase();

const MAX_NESTING = 3;
/** Most later segments of a keyed tail read as URL starts; past them the tail is unparsed. */
const MAX_TAIL_URLS = 8;
/**
 * How a decoded parameter value is read: as a URL reference when it is rooted as one (a scheme with slashes, a
 * leading slash, ? or #) or the WHATWG parser reads it as an absolute URL (https:u:t=V@host, a leading space or tab,
 * which the parser strips); such an absolute URL with an = is read as a parameter list too ("both", the union of
 * the two readings). Otherwise it is a parameter list when it has an = (email=u@x&access_token=V is a list, whatever
 * @ ? # it holds), a relative reference when it has @ ? or # (u:V@host), else not nested.
 */
function nestedKind(value: string): "url" | "params" | "both" | undefined {
  // An absolute URL (with a scheme the parser accepts) is a URL first; with an = its list reading is added.
  const text = urlText(value);
  if (schemeOf(text) && safe(() => new URL(value), undefined)) return value.includes("=") ? "both" : "url";
  // Leading C0 controls, spaces, tabs and newlines, which the parser removes, never hide a rooted reference (' //user:t=V@host').
  if (/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/?#]/.test(text)) return "url";
  if (value.includes("=")) return "params";
  return /[@?#]/.test(value) ? "url" : undefined;
}
/**
 * A collecting context for the list reading of a value the URL reading parsed whole: it records values only, and a
 * piece of it that does not parse on its own (the scheme and user before an = in the password) does not make the source incomplete.
 */
const recordOnly = (ctx: Context): Context => (ctx.capture ? { ...ctx, capture: { found: ctx.capture.found, unparsed: () => undefined } } : ctx);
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
  const kind = nestedKind(decoded);
  if (kind) {
    if (depth >= MAX_NESTING) {
      // Past the cap the value is masked whole; what it nests is not read, so derived diagnostics are withheld.
      ctx.capture?.found(undefined, [decoded, written]);
      ctx.capture?.unparsed();
      return REDACTED;
    }
    let nested = kind === "params" ? redactParams(decoded, ctx, depth + 1) : redactRef(decoded, ctx, depth + 1);
    if (kind === "both") {
      // The union: the list reading of what the URL reading left, and (for the registry) of the value as written.
      // The URL reading read the whole value (and marks what it cannot read): the list readings only add values.
      if (ctx.capture) redactParams(decoded, recordOnly(ctx), depth + 1, true);
      nested = redactParams(nested, recordOnly(ctx), depth + 1, true);
    }
    if (nested !== decoded) out = decoded === written ? nested : encodePiece(nested);
  }
  return scrubPiece(out, ctx, formDecode);
}

/**
 * An absolute or scheme-relative URL (an = in its userinfo too), read as the parser reads it (tabs and newlines
 * removed, C0 and spaces stripped): a scheme followed by a slash or two slashes is one even when it does not parse
 * (userinfo with '=' before a host like [bad), so it fails closed instead of being split at =.
 */
function isRootedUrl(value: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]|^[\\/]{2}/.test(urlText(value))) return true;
  const kind = nestedKind(value);
  return (kind === "url" || kind === "both") && safe(() => new URL(value), undefined) !== undefined;
}

/**
 * Redacts parameters split on & only, keys decoded as URLSearchParams decodes them (a malformed escape stays
 * literal). A part without =, a part that is an absolute or scheme-relative URL (unless split: a URL reading read it)
 * and every other key's value go through redactPiece (next=/cb?code=V, a fragment URL with userinfo).
 */
function redactParams(raw: string, ctx: Context, depth = 0, split = false): string {
  return raw
    .split("&")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq < 0 || (!split && isRootedUrl(formDecode(part)))) return redactPiece(part, ctx, depth);
      const key = part.slice(0, eq);
      const value = part.slice(eq + 1);
      // A key is a piece too: a URL with userinfo in it (a fragment URL before ?code=1) loses the userinfo whatever the value.
      const name = formDecode(key);
      // A key the base runner's body rule masked (passcode, totp) is masked in every position, URLs included.
      const credential = value !== "" && value !== REDACTED && (isParamName(name, ctx.names) || isBaseBodyKey(name));
      if (credential && ctx.capture) {
        ctx.capture.found(name, [formDecode(value), value]);
        // A URL or list nested in a credential's value (access_token=/cb?client_secret=V): its own leaves are recorded too.
        redactPiece(value, ctx, depth);
      }
      return `${redactPiece(key, ctx, depth)}=${credential ? REDACTED : redactPiece(value, ctx, depth)}`;
    })
    .join("&");
}

/**
 * A key=value part of a path (a matrix parameter or an opaque path's part): a credential-named or base body key
 * (;passcode=V) loses its value, and any other value gets a query value's nested readings (a URL or list in it,
 * depth-bounded); with capture, a credential value's nested values are recorded too.
 */
function redactPathParam(part: string, ctx: Context, depth: number, decode: (text: string) => string): string {
  const eq = part.indexOf("=");
  const value = part.slice(eq + 1);
  if (eq <= 0 || value === "" || value === REDACTED) return part;
  const key = decode(part.slice(0, eq));
  if (!(isParamName(key, ctx.names) || isBaseBodyKey(key))) {
    const redacted = redactPiece(value, ctx, depth);
    return redacted === value ? part : `${part.slice(0, eq)}=${redacted}`;
  }
  ctx.capture?.found(key, [decode(value), value]);
  if (ctx.capture) redactPiece(value, ctx, depth);
  return `${part.slice(0, eq)}=${REDACTED}`;
}

/** Path matrix parameters (/x;jsessionid=V), each read as a path key=value part. */
function redactMatrix(segment: string, ctx: Context, depth: number): string {
  if (!segment.includes(";")) return segment;
  const [head, ...params] = segment.split(";");
  return [head, ...params.map((param) => redactPathParam(param, ctx, depth, percentDecode))].join(";");
}

/** The key=value parts of an opaque path (mailto:token=V&x=1), each read as a path key=value part; other text stays. */
function redactOpaquePath(path: string, ctx: Context, depth: number): string {
  return path
    .split("&")
    .map((part) => redactPathParam(part, ctx, depth, formDecode))
    .join("&");
}

/** For a URL that does not parse (after the parser's whitespace stripping): its scheme and slashes, or the text before : @ ? # \ ; =. */
function failClosedUrl(ref: string): string {
  const trimmed = urlText(ref);
  const prefix = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*|^[\\/]{2}/.exec(trimmed);
  if (prefix) return prefix[0] + REDACTED;
  const cut = trimmed.search(/[:@?#\\;=]/);
  return cut < 0 ? trimmed : trimmed.slice(0, cut) + REDACTED;
}

/**
 * A hierarchical path's segments redacted: a keyed segment (/x/token=V, as the base's token= rule withheld it) loses
 * its value and the rest of the path, since the value may contain a slash; matrix parameters are split first, so
 * app;jsessionid=V;version=2 is matrix, not a keyed segment. Then known values in each segment and in the decoded
 * whole path (test/auth pass in /test/auth%20pass).
 */
function redactSegments(pathname: string, ctx: Context, depth = 0): string {
  const segments = pathname.split("/");
  const keyed = segments.findIndex((segment) => {
    const head = segment.split(";")[0];
    const eq = head.indexOf("=");
    const key = eq > 0 ? percentDecode(head.slice(0, eq)) : "";
    return key !== "" && head.slice(eq + 1) !== REDACTED && (isBaseBodyKey(key) || isParamName(key, ctx.names));
  });
  if (keyed >= 0) {
    const eq = segments[keyed].indexOf("=");
    const rest = [segments[keyed].slice(eq + 1), ...segments.slice(keyed + 1)];
    const own = rest[0].split(";")[0];
    const tail = rest.join("/");
    // A tail that is a URL (/token= followed by a URL with userinfo) is one value: its first segment is only its scheme.
    const pieces = isRootedUrl(percentDecode(tail)) ? [] : [percentDecode(own), own, percentDecode(rest[0]), rest[0]];
    ctx.capture?.found(percentDecode(segments[keyed].slice(0, eq)), [...pieces, percentDecode(tail), tail]);
    // What the cut removes is captured on its own too, with the readings an uncut value gets: the keyed segment's
    // matrix parameters (/token=A;sid=V2), every later keyed segment (/password=A/access_token=V2), and the tail as a
    // nested list or URL (/token=a&client_secret=V, /token= then a URL with userinfo, /token=a/next=%2Fcb%3Fcode%3DV).
    if (ctx.capture) {
      redactMatrix(segments[keyed].slice(eq + 1 + own.length), ctx, depth);
      redactPiece(tail, ctx, depth);
      let rooted = 0;
      for (let j = keyed + 1; j < segments.length; j += 1) {
        redactSegments(segments[j], ctx, depth);
        redactParams(segments[j], ctx, depth);
        // A later segment that starts a URL (a scheme, or an empty segment before an authority, as in /token=a//host)
        // is read to the end of the path as that URL, userinfo included; past a few such starts, as unparsed.
        const from = segments[j] === "" ? `/${segments.slice(j).join("/")}` : schemeOf(percentDecode(segments[j])) ? segments.slice(j).join("/") : undefined;
        if (from === undefined) continue;
        if ((rooted += 1) > MAX_TAIL_URLS) {
          ctx.capture.unparsed();
          break;
        }
        if (isRootedUrl(percentDecode(from))) redactPiece(from, ctx, depth);
      }
    }
    segments[keyed] = `${segments[keyed].slice(0, eq + 1)}${REDACTED}`;
    segments.length = keyed + 1;
  }
  let path = segments.map((segment) => scrubPiece(redactMatrix(segment, ctx, depth), ctx, percentDecode)).join("/");
  const decoded = percentDecode(path);
  const scrubbed = ctx.registry.scrub(decoded);
  if (scrubbed !== decoded) path = scrubbed.split("/").map(encodePiece).join("/");
  return path;
}

/** A dot segment (. or .., percent-encoded or not) in a path as written, its separators read as /. */
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
/** The schemes whose paths the WHATWG parser also splits on a backslash. */
const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

/**
 * The path of a reference as the WHATWG parser tokenizes it, before it drops dot segments: leading and trailing C0
 * controls and spaces and every tab and newline removed, no scheme, authority, query or fragment, and for a special
 * scheme each backslash read as a slash (token=V\..\safe is token=V/../safe).
 */
function rawPath(ref: string, special: boolean): string {
  const text = urlText(ref);
  const end = text.search(/[?#]/);
  const head = end < 0 ? text : text.slice(0, end);
  const authority = special ? /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?(?:[\\/]{2}[^\\/]*)?/ : /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?(?:\/\/[^/]*)?/;
  const path = head.slice(authority.exec(head)![0].length);
  return special ? path.replace(/\\/g, "/") : path;
}

/**
 * A query or fragment: read as a URL first when it is one (absolute or scheme-relative, = in its password), then as a
 * parameter list of what that reading left (the union of both readings; with capture, of the original too), so an =
 * in its userinfo never splits it before the URL reading. Any other component is a parameter list.
 */
function redactComponent(raw: string, ctx: Context, depth: number): string {
  const kind = nestedKind(raw);
  if (kind !== "url" && kind !== "both") return redactParams(raw, ctx, depth);
  if (depth >= MAX_NESTING) {
    ctx.capture?.found(undefined, [raw]);
    ctx.capture?.unparsed();
    return REDACTED;
  }
  if (ctx.capture) redactParams(raw, recordOnly(ctx), depth, true);
  return redactParams(redactRef(raw, ctx, depth + 1), recordOnly(ctx), depth, true);
}

/** Whether a host holds a known value; this module's registry compares without case, as hosts are. */
function hostHasKnown(registry: CredentialRegistry, host: string): boolean {
  return registry instanceof Registry ? registry.inHost(host) : registry.scrub(host) !== host;
}

/** @internal Shared with report-redaction.ts. Userinfo, credential parameters and known values (as written or decoded) in any component. */
export function urlIn(ref: string, ctx: Context, base: string | undefined, depth = 0): string {
  // A marker this module emits passes through every later pass unchanged.
  if (MARKERS.includes(ref)) return ref;
  // A base an earlier pass masked (https://[REDACTED]/x) resolves nothing but its scheme: a reference is read against
  // a stand-in of that scheme (a relative one was sanitized against the raw base in that pass and stays relative).
  if (base !== undefined && !safe(() => new URL(base), undefined)) {
    const scheme = schemeOf(base);
    return redactRef(ref, ctx, depth, scheme !== undefined && SPECIAL_SCHEMES.has(scheme) ? `${scheme}//${STAND_IN_HOST}/` : undefined);
  }
  const url = safe(() => (base === undefined ? new URL(ref) : new URL(ref, base)), undefined);
  if (!url) {
    // A host this function already replaced (https://[REDACTED]:8443/x): the rest of the URL is read with a placeholder host.
    const marked = /^([A-Za-z][A-Za-z0-9+.-]*:)\/\/\[REDACTED\](?=[:/?#]|$)/.exec(ref);
    if (marked) {
      const placeholder = `${marked[1].toLowerCase()}//redaction.invalid`;
      const inner = urlIn(placeholder + ref.slice(marked[0].length), ctx, undefined, depth);
      if (inner.startsWith(placeholder)) return `${marked[1].toLowerCase()}//${REDACTED}${inner.slice(placeholder.length)}`;
    }
    const closed = failClosedUrl(ref);
    if (closed !== ref) {
      // Userinfo the parser could not read (a host like [bad) is still userinfo: its pieces are captured.
      const userinfo = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?[\\/]*([^\\/?#]*)@/.exec(urlText(ref))?.[1];
      if (userinfo !== undefined) {
        const colon = userinfo.indexOf(":");
        const [user, password] = colon < 0 ? [userinfo, ""] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
        ctx.capture?.found(undefined, [percentDecode(password), password, percentDecode(user), user, ...percentDecode(password).split("=").slice(1)]);
      }
      ctx.capture?.unparsed();
    }
    return ctx.registry.scrub(closed);
  }
  let changed = false;
  if (url.username || url.password) {
    // A password with = (https:alice:t=V@host) also gives the pieces a list reading of it would take as values.
    const pieces = percentDecode(url.password).split("=").slice(1);
    ctx.capture?.found(undefined, [percentDecode(url.password), url.password, percentDecode(url.username), url.username, ...pieces]);
    url.username = "";
    url.password = "";
    changed = true;
  }
  let opaque: string | undefined;
  if (!url.pathname.startsWith("/")) {
    // An opaque path (mailto:token=V?subject=x, urn:x:token=V): its key=value pairs are read as parameters.
    const path = redactOpaquePath(url.pathname, ctx, depth);
    if (scrubPiece(path, ctx, percentDecode) !== path) return url.protocol + REDACTED;
    if (path !== url.pathname) [opaque, changed] = [path, true];
  } else {
    const path = redactSegments(url.pathname, ctx, depth);
    // The parser drops dot segments (/token=V/../safe is /safe): the path as written is read too, so a position
    // only the raw spelling holds is found (and its values recorded); the serialized URL then no longer has it.
    const raw = rawPath(ref, SPECIAL_SCHEMES.has(url.protocol));
    if (DOT_SEGMENT.test(raw) && redactSegments(raw, ctx, depth) !== raw) changed = true;
    if (path !== url.pathname) {
      url.pathname = path;
      changed = true;
    }
  }
  for (const part of ["search", "hash"] as const) {
    const raw = url[part].slice(1);
    const redacted = redactComponent(raw, ctx, depth);
    if (redacted !== raw) {
      url[part] = redacted;
      changed = true;
    }
  }
  const href = opaque === undefined ? url.href : `${url.protocol}${opaque}${url.search}${url.hash}`;
  // The host as the parser decodes it (https://%74oken.example.test is token.example.test): a known value in it
  // replaces the whole host, which has no syntax for a marker.
  if (url.hostname.length >= MIN_VALUE_LENGTH && [url.hostname, percentDecode(url.hostname)].some((host) => hostHasKnown(ctx.registry, host))) {
    return ctx.registry.scrub(`${url.protocol}//${REDACTED}${url.port ? `:${url.port}` : ""}${url.pathname}${url.search}${url.hash}`);
  }
  return ctx.registry.scrub(changed ? href : ref);
}

/**
 * A header map's base, parsed once and reduced to its scheme with a constant stand-in host (DUMMY_BASE when hostless
 * or unparseable; none without a base): what a reference resolves to depends only on the scheme (https:/token=V is a
 * path under an https base, a host on its own), and the work per field stays independent of the base's length.
 */
function baseOf(base: string | undefined): string | undefined {
  if (base === undefined) return undefined;
  const url = safe(() => new URL(base), undefined);
  if (url?.host) return `${url.protocol}//${STAND_IN_HOST}/`;
  // A hostless, masked or unparseable base keeps its special scheme (http://[REDACTED]/x reads http:/token=V as http).
  const scheme = url?.protocol ?? schemeOf(base);
  return scheme !== undefined && SPECIAL_SCHEMES.has(scheme) ? `${scheme}//${STAND_IN_HOST}/` : DUMMY_BASE;
}

/**
 * Whether a reference is relative to a base of scheme baseScheme, from its own syntax as the WHATWG parser reads it
 * (after urlText): no scheme and no authority (two slashes, or for a special base any mix of / and \\), or the base's
 * own special scheme without one (https:/token=V under https). Never decided by the host it resolves to.
 */
function isRelativeRef(ref: string, baseScheme: string | undefined): boolean {
  const text = urlText(ref);
  const scheme = schemeOf(text);
  const special = baseScheme !== undefined && SPECIAL_SCHEMES.has(baseScheme);
  const authority = special ? /^[\\/]{2}/ : /^\/\//;
  if (scheme === undefined) return !authority.test(text);
  return special && scheme === baseScheme && !authority.test(text.slice(scheme.length));
}

/**
 * A reference in work and output linear in it: a relative one is read against the base's scheme and kept relative
 * (as the base runner emitted Location); without a base it is read on its own and fails closed.
 */
function refIn(ref: string, ctx: Context, short: string | undefined): string {
  return short === undefined ? urlIn(ref, ctx, undefined) : redactRef(ref, ctx, 0, short);
}

/**
 * A reference read exactly as the parser resolves it against base (a nested one, which has none, against a stand-in
 * of its own special scheme too, so https:/token=V is a path): an absolute one is redacted whole; a relative one keeps
 * its relative form (its scheme and leading slash as written) when it has nothing to redact or was relative.
 */
function redactRef(ref: string, ctx: Context, depth: number, base?: string): string {
  const scheme = schemeOf(ref);
  const special = scheme !== undefined && SPECIAL_SCHEMES.has(scheme);
  if (base === undefined && special && !/^[\\/]{2}/.test(urlText(ref).slice(scheme.length))) {
    // Without a base, https:u:p@host and https:/token=V are read both ways (on their own: userinfo and host; against
    // their scheme: a path); both readings are captured, and the one that redacts is emitted.
    const own = urlIn(ref, ctx, undefined, depth);
    const relative = redactRef(ref, ctx, depth, `${scheme}//${STAND_IN_HOST}/`);
    return own === ref && relative !== ref ? relative : own;
  }
  const root = base ?? (special ? `${scheme}//${STAND_IN_HOST}/` : DUMMY_BASE);
  const text = urlText(ref);
  const rest = scheme === undefined ? text : text.slice(scheme.length);
  const relative = isRelativeRef(ref, schemeOf(root));
  // A relative-path reference (../callback) is read in a stand-in directory as deep as its .. segments can climb,
  // so the levels it climbs above itself survive the parser's dot-segment removal and are written back as ../.
  const pathRelative = relative && !/^[\\/]/.test(rest) && !/^[?#]/.test(rest);
  const climbs = pathRelative ? rawPath(rest, SPECIAL_SCHEMES.has(schemeOf(root) ?? "")).split("/").filter((segment) => /^(?:\.|%2e){2}$/i.test(segment)).length : 0;
  const stand = root + STAND_IN_DIR.repeat(climbs);
  const redacted = urlIn(ref, ctx, stand, depth);
  if (!relative || redacted === ref || !redacted.startsWith(root)) return redacted;
  if (!pathRelative) return (scheme ?? "") + (/^[\\/]/.test(rest) ? "/" : "") + redacted.slice(root.length);
  let path = redacted.slice(root.length);
  let kept = 0;
  while (kept < climbs && path.startsWith(STAND_IN_DIR)) [path, kept] = [path.slice(STAND_IN_DIR.length), kept + 1];
  path = "../".repeat(climbs - kept) + path;
  // ./ keeps a reference to the directory itself (.) and a first segment with a colon from reading as a scheme.
  if ((path === "" || /^[?#]/.test(path)) && !/^[?#]/.test(rest) && rest !== "") path = `./${path}`;
  else if (/^[^/?#]*:/.test(path)) path = `./${path}`;
  return (scheme ?? "") + path;
}

/**
 * Removes userinfo and credential query and fragment parameters from a URL,
 * resolved against base by the WHATWG parser. A URL with nothing to redact is
 * returned as written; otherwise the serialized absolute URL is returned.
 */
export function redactUrl(ref: string, options: RedactionOptions & { base?: string } = {}): string {
  return urlIn(ref, contextOf(options), options.base);
}

/** @internal Shared with report-redaction.ts. The URL a response came from: the request URL resolved through each redirect hop's Location. */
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

/**
 * @internal Shared with report-redaction.ts. Redacts each header field on its own; repeated fields (a pair list, Set-Cookie) are joined only for display, after
 * redaction (Set-Cookie with a line break, as the fetch client joins it, others with a comma). Names are own data
 * properties, so __proto__ or toString stays a header.
 */
export function redactHeaderMap(headers: unknown, ctx: Context, base: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  const parsed = baseOf(base);
  for (const [name, value] of asHeaders(headers)) {
    const lower = name.toLowerCase();
    const redacted = safe(() => {
      if (lower === "cookie" || lower === "set-cookie") return ctx.registry.scrub(redactCookie(value, lower === "set-cookie"));
      if (isParamName(name, ctx.names)) return REDACTED;
      if (URL_HEADERS.has(lower)) return refIn(value, ctx, parsed);
      return redactTextIn(value, ctx);
    }, WITHHELD);
    const key = ctx.registry.scrub(name);
    const previous = Object.hasOwn(result, key) ? result[key] : undefined;
    setMember(result, key, previous === undefined ? redacted : `${previous}${lower === "set-cookie" ? "\n" : ", "}${redacted}`);
  }
  return result;
}

export function redactHeaders(headers: Record<string, string>, options: RedactionOptions & { base?: string } = {}): Record<string, string> {
  return redactHeaderMap(headers, contextOf(options), options.base);
}

/** The credential name of a name/value object ({"name": "X-Api-Key", "value": ...} in any member order), if any. */
function credentialNameOf(record: Record<string, unknown>, names: ReadonlySet<string>): string | undefined {
  // The strongest alias wins whatever the member order ({name: "code", header: "Authorization"} is an Authorization value).
  let weak: string | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (!NAME_KEYS.has(key.toLowerCase()) || typeof value !== "string" || !isParamName(value, names)) continue;
    if (isStrongName(value, names)) return value;
    weak ??= value;
  }
  return weak;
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
        next = isCount(String(key), value) ? value : REDACTED;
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
 * token takes its structured redaction and owns only its own extent: a range covering its start marks it whole,
 * ranges inside it give way to a scan of its redacted form (known values, and keyword ranges before its query or
 * fragment, which the structured pass owns, so a safe #fragment stays), and the part of a range past its end is
 * dropped (text after the whitespace that ends a URL is never absorbed by it). A known value running past a token's
 * end (a value with spaces) marks the token and the value whole, and the output is scrubbed of known values once
 * more, so every registry match survives the union.
 */
/** @internal Shared with report-redaction.ts. */
export function redactTextIn(text: string, ctx: Context): string {
  if (text.length === 0) return text;
  // Every value the base rule masks is captured as the input has it, whichever pass masks it (token=[REDACTED]V too).
  if (ctx.capture) baseKeywordRule(text, ctx);
  const own = ctx.registry instanceof Registry ? ctx.registry : undefined;
  const plain = (value: string, before = value.length, urls: UrlRange[] = []): Array<[number, number]> =>
    mergeSpans([...(own?.spans(value) ?? []), ...keywordSpans(value, ctx.names, urls).filter(([start]) => start < before)]);
  const tokens = urlTokenEdits(text, ctx);
  const known = own?.spans(text) ?? [];
  const spans = plain(text, text.length, tokens.map(([start, end]) => [start, end]));
  const kept: Array<[number, number]> = [];
  const edits: Array<[number, number, string]> = [];
  let k = 0;
  let r = 0;
  let covered = 0;
  for (const [start, end, replacement] of tokens) {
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
    // The URL's structure says where its values end: the part of a range that started inside the token and runs past it is dropped.
    while (k < spans.length && spans[k][0] < end) k += 1;
    edits.push([start, end, redacted]);
  }
  for (; k < spans.length; k += 1) kept.push(spans[k]);
  const marked = mergeSpans(kept).map(([start, end]): [number, number, string] => [start, end, REDACTED]);
  const output = applyEdits(text, [...marked, ...edits].sort((a, b) => a[0] - b[0]));
  return ctx.registry.scrub(baseKeywordRule(output, ctx));
}

/** What ends a value the base rule reads: & or whitespace (a URL or prose delimiter does not). */
const VALUE_BOUNDARY = /[&\s]/;
/** The base runner's text body rule: (key=)([^&\s]+) for each of its body keys, anywhere, case-insensitive. */
const BASE_KEYWORD = /(apikey|api_key|authorization|bearer|handoffcode|code|otp|password|refreshtoken|sessiontoken|token)=([^&\s]+)/gi;

/**
 * The URL-token and keyword passes only add to what the base rule removed: every value it masked (inside a URL token
 * too: a path, matrix, opaque path or host) is masked to the base extent (a path or fragment after it is lost, as in
 * the base), and captured, unless it is exactly a marker up to & whitespace or the end, so applying the rule to its
 * own output changes nothing.
 */
function baseKeywordRule(text: string, ctx: Context): string {
  if (!text.includes("=")) return text;
  return text.replace(BASE_KEYWORD, (match: string, key: string, value: string, offset: number) => {
    const start = offset + key.length + 1;
    // Already masked only when a marker is the whole value, up to & whitespace or the end; anything after a marker
    // (token=[REDACTED]V, token=[REDACTED]/V#top) is masked to the base extent, as the base masked it.
    const marker = MARKERS.find((item) => text.startsWith(item, start));
    if (marker !== undefined && (start + marker.length === text.length || VALUE_BOUNDARY.test(text[start + marker.length]))) return match;
    // After a marker, the value is what follows it past any delimiter (token=[REDACTED]/V#top holds V#top).
    const own = marker !== undefined && value.startsWith(marker) ? value.slice(marker.length).replace(/^[#?/\\;,]+/, "") : value;
    // The value's head before a URL or prose delimiter (token=V#top, token=V/path) and the value as the rule masks it,
    // each judged on its own by the weak-name gate (a base64 value with a slash looks generated only whole).
    for (const item of [own, value]) {
      const head = item.split(/[#?/\\;,)"'<>\]}]/)[0];
      ctx.capture?.found(key, [head, percentDecode(head)]);
      ctx.capture?.found(key, [item, percentDecode(item)]);
    }
    return `${key}=${REDACTED}`;
  });
}

const isSchemeCode = (c: number): boolean => (isWordCode(c) && c !== 95) || c === 43 || c === 46 || c === 45;
const isTokenStop = (c: number): boolean => c === 32 || isLineBreak(c);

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
