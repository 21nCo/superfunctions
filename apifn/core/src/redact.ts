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
/** Longest value the registry collects (64 KiB). */
const MAX_VALUE_LENGTH = 65_536;
const STAND_IN_HOST = "redaction.invalid";
const DUMMY_BASE = `https://${STAND_IN_HOST}/`;
/** Report markers: a value inside one is never registered, so scrubbing a sanitized text again changes nothing. */
const MARKERS = [REDACTED, WITHHELD, TOO_DEEP, REPEATED, TOO_LARGE];

import { redactCookie } from "./redact-cookie.js";
import { buildAutomaton, isWordCode, spansOf, type Automaton } from "./redact-automaton.js";
import {
  isLineBreak,
  trimUrlToken,
} from "./redact-scan.js";
import { readHeaderMap } from "./header-map.js";
import {
  splitParams,
  urlText,
  schemeOf,
  BARE_SCHEME,
  failClosedUrl,
  DOT_SEGMENT,
  SPECIAL_SCHEMES,
  rawPath,
  isRelativeRef,
  derivePieces,
  droppedMembers,
  shortPieces,
  safe,
  nestedKind,
  isRootedUrl,
  suffixOf,
  isFormBody,
} from "./redact-syntax.js";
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
  normalize,
  percentDecode,
} from "./redact-keys.js";

/** @internal Shared with report-redaction.ts. */
export { safe };

export { DEFAULT_REDACT_HEADERS, REDACTED, isSensitiveKey } from "./redact-keys.js";
export { readHeaderMap } from "./header-map.js";

export interface RedactionOptions {
  /** Extra header names whose values are credentials (the run's redactHeaders). */
  redactHeaders?: readonly string[];
  /** Credential values the run already knows; they are scrubbed wherever they appear. */
  registry?: CredentialRegistry;
}

/** @internal How the weak-name gate judges a masked value (Registry.passes). */
export type CaptureKind = "param" | "member" | "nested" | "cookie" | "text";

/**
 * @internal What the emitter masked, reported by mask() as it writes each marker, so the registry records exactly
 * what the reporting positions mask (one pass for both; collection runs the emitter and discards its output).
 */
export interface Capture {
  /** The text a marker replaced under the key that named it, the decoded value first; no key: recorded whatever it is. */
  found(key: string | undefined, values: readonly unknown[], kind?: CaptureKind): void;
  /** Masked text that could not be read or registered (a URL that does not parse, nesting past the cap, a withheld field). */
  unparsed(): void;
}

/**
 * @internal The one place a marker is written over input: the text it replaces is reported to the capture first
 * (values computed only when there is a capture, so a report pays nothing for it).
 */
export function mask(ctx: Context, key: string | undefined, values: readonly unknown[] | (() => readonly unknown[]), kind?: CaptureKind): string {
  if (ctx.capture) ctx.capture.found(key, typeof values === "function" ? values() : values, kind);
  return REDACTED;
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

/** A grant_type that exchanges a code (authorization_code, a device_code URN): there a code member is the credential whatever it looks like. */
const isCodeExchange = (key: string, value: unknown): boolean =>
  OAUTH_EXCHANGE_KEYS.has(key) && typeof value === "string" && /(?:^|[^A-Za-z0-9])code$/i.test(value.trim());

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
  add(value: unknown, floor = MIN_VALUE_LENGTH): void {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return;
    const text = String(value);
    // A marker's own words (deep, values), and text that only resembles a marker, are values like any other:
    // scrub() never matches inside an exact marker span.
    if (text.length < floor || text.length > MAX_VALUE_LENGTH) return;
    // A bare scheme (https:) is URL syntax: scrubbing it would remove every URL's scheme, so it is never a value.
    if (BARE_SCHEME.test(text)) return;
    const encoded = safe(() => encodeURIComponent(text), text);
    for (const form of [text, JSON.stringify(text).slice(1, -1), encoded, encoded.replace(/%20/g, "+")]) {
      const bounded = form.length < 8 || /^\d+$/.test(form) || typeof value !== "string";
      // A spelling first seen bounded (a number) and later as text that needs every match is upgraded; the pending
      // level matches it unbounded, and the union over levels makes the older bounded entry moot.
      if (!this.values.has(form) || (this.values.get(form) && !bounded)) {
        this.values.set(form, bounded);
        this.pending.set(form, bounded);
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

  /**
   * The one gate a masked value passes before it is recorded (unchanged per kind): a URL, form, matrix, header or
   * text value by collectableParam (in a code exchange, a code whatever it looks like); a JSON member's by
   * collectable; a leaf inside a masked JSON container only when token-shaped; a cookie's when its name is a
   * credential (each name classified once) or it is opaque. No key: recorded whatever it is.
   */
  private passes(key: string | undefined, value: unknown, kind: CaptureKind, exchange: boolean): boolean {
    if (key === undefined) return true;
    if (kind === "cookie") {
      let credential = this.cookieNames.get(key);
      if (credential === undefined) {
        credential = isCredentialCookie(key, this.names);
        if (this.cookieNames.size < 10_000) this.cookieNames.set(key, credential);
      }
      return credential || (typeof value === "string" && isOpaqueValue(value));
    }
    if (kind === "nested") return typeof value === "string" && isTokenShaped(value) && collectable(key, value, this.names, exchange);
    if (kind === "member") return collectable(key, value, this.names, exchange);
    return (typeof value === "string" && collectableParam(key, value, this.names)) || (exchange && collectable(key, value, this.names, true));
  }

  private readonly cookieNames = new Map<string, boolean>();

  /**
   * A context whose emitter passes record what they mask (an empty registry scrubs nothing): every value mask()
   * reports passes the gate once, then each of its derived pieces (derivePieces) is registered; a value after name=
   * in URL syntax inside it passes the same gate under that name (?state=pending in a URL-valued header stays
   * unregistered). A Layer 2 keyword span (prose, fail-closed to the end of a line), and a parameter or header value
   * that fails the gate as a whole (auth: Bearer V under a weak name), keep only their generated-looking pieces. A
   * span over the value cap cannot be registered whole, so the source is incomplete.
   */
  private collecting(exchange = false): Context {
    const named = (piece: string, name?: string): boolean => name === undefined || !isParamName(name, this.names) || collectableParam(name, piece, this.names);
    const opaque = (piece: string, name?: string): boolean => isOpaqueValue(piece) && named(piece, name);
    return {
      names: this.names,
      registry: (EMPTY ??= new Registry()),
      capture: {
        found: (key, values, kind = "param") => {
          const passed = this.passes(key, values[0], kind, exchange);
          if (!passed && kind !== "param") return;
          // Each spelling's pieces one short of the floor (Bearer mac, a quoted abc) are recorded, as whole words.
          for (const value of values) if (passed && kind !== "text" && typeof value === "string" && value.length <= MAX_VALUE_LENGTH) shortPieces(blankMarkers(value), key).forEach((piece) => this.add(piece, MIN_VALUE_LENGTH - 1));
          for (const value of values) {
            if (typeof value !== "string") {
              if (passed) this.add(value);
            } else if (value.length > MAX_VALUE_LENGTH) this.incompleteSeen = true;
            else derivePieces(blankMarkers(value), key, passed && kind !== "text" ? named : opaque).forEach((piece) => this.add(piece));
          }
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

  /** Each field is read by the emitter that reports it, with a recording capture; the output is discarded. */
  collectRequest(request: { url?: unknown; headers?: unknown; body?: unknown }): void {
    this.guarded(() => {
      const headers = this.headersOf(request.headers);
      const url = this.textOf(request.url);
      if (url !== undefined) this.collectUrl(url);
      redactHeaderMap(headers, this.collecting(), url ?? DUMMY_BASE);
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
        if (location !== undefined) urlIn(location, this.collecting(), url);
      }
      // A response's own URL (a hop a custom client reports through onReceived) holds values of its own, not only a base.
      const url = this.textOf(response.url);
      if (url !== undefined) this.collectUrl(url);
      redactHeaderMap(headers, this.collecting(), finalUrl(url, redirects) ?? DUMMY_BASE);
      this.collectAnyBody(response.body, headerValue(headers, "content-type"), false);
    });
  }

  /**
   * A URL as the emitter reads it (on its own, a special scheme with no slashes before userinfo still has userinfo) when it parses that way, and against a
   * stand-in too (the union: there it is a path); a relative one only against the stand-in.
   */
  private collectUrl(ref: string): void {
    const own = safe(() => new URL(ref), undefined) !== undefined;
    if (own) urlIn(ref, this.collecting(), undefined);
    urlIn(ref, own ? recordOnly(this.collecting()) : this.collecting(), DUMMY_BASE);
  }

  /** A text body by redactBodyIn, a parsed one (an object a direct result carries) by walkJson; a function or symbol is unreadable. */
  private collectAnyBody(body: unknown, contentType: string | undefined, request: boolean): void {
    // A code member is recorded whatever it looks like only from a code exchange: a request body (text or object) whose grant_type is a code grant.
    // Data properties only (no getter runs, so the walk is the one read of each value).
    const exchangeIn = (value: unknown): boolean =>
      request && value !== null && typeof value === "object" && !Array.isArray(value) && Object.entries(Object.getOwnPropertyDescriptors(value)).some(([key, item]) => item.enumerable && "value" in item && isCodeExchange(key, item.value));
    if (typeof body === "function" || typeof body === "symbol") this.incompleteSeen = true;
    else if (body !== null && typeof body === "object") walkJson(body, this.collecting(exchangeIn(body)));
    if (typeof body !== "string") return;
    const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
    if (parsed) {
      const oauth = exchangeIn(parsed.value);
      walkJson(parsed.value, this.collecting(oauth));
      // Members a parser drops (earlier duplicates in one object) are on the wire: each is walked as a kept member is,
      // and a dropped pair member pairs every value with a credential name ({"name":"access_token","value":V,"name":"x"});
      // a credential-named number is recorded as written too (123456e1). Past the body's length, provenance is incomplete.
      const pair = (key: string) => (NAME_KEYS.has(key.toLowerCase()) ? "name" : VALUE_KEYS.has(key.toLowerCase()) ? "value" : undefined);
      const scan = droppedMembers(body, (key) => key.length <= 256 && isParamName(key, this.names, true), pair, (name) => name.length <= 256 && isParamName(name, this.names));
      // What the scan found is registered even when it stopped or skipped a member (incomplete).
      if (scan.incomplete) this.incompleteSeen = true;
      for (const member of scan.dropped) walkJson(member, this.collecting(oauth));
      for (const [key, written] of scan.numbers) mask(this.collecting(oauth), key, [JSON.parse(written) as unknown, written], "member");
    } else {
      const exchange = request && isFormBody(body, contentType) && splitParams(body).some(([key, value]) => key !== undefined && isCodeExchange(key, value));
      redactBodyIn(body, this.collecting(exchange), contentType);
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
    if (this.values.size === 0 || host.length < MIN_VALUE_LENGTH - 1) return false;
    const lower = host.toLowerCase();
    return this.automata().some((level) => {
      level.lower ??= buildAutomaton(new Map([...level.values].map(([value, bounded]) => [value.toLowerCase(), bounded])));
      return spansOf(lower, level.lower).length > 0;
    });
  }

  /** The merged [start, end) ranges of known values in text. */
  spans(text: string): Array<[number, number]> {
    if (this.values.size === 0 || text.length < MIN_VALUE_LENGTH - 1) return [];
    return withoutMarkers(text, this.matches(text));
  }

  private matches(text: string): Array<[number, number]> {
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

/** Sorted ranges with every report marker in text cut out of them, so scrubbing a sanitized text changes nothing. */
function withoutMarkers(text: string, ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length === 0) return ranges;
  const markers = markerRanges(text);
  if (markers.length === 0) return ranges;
  const out: Array<[number, number]> = [];
  let m = 0;
  for (const range of ranges) {
    let [start] = range;
    const end = range[1];
    while (m < markers.length && markers[m][1] <= start) m += 1;
    for (let k = m; k < markers.length && markers[k][0] < end; k += 1) {
      if (markers[k][0] > start) out.push([start, markers[k][0]]);
      start = Math.max(start, markers[k][1]);
    }
    if (start < end) out.push([start, end]);
  }
  return out;
}

/** The fixed MARKERS in text, spelled exactly; other marker-shaped text ([REDACTED: V]) is input, scrubbed as any. */
function markerRanges(text: string): Array<[number, number]> {
  const markers: Array<[number, number]> = [];
  for (let at = text.indexOf(REDACTED.slice(0, 9)); at >= 0; at = text.indexOf(REDACTED.slice(0, 9), at + 1)) {
    const marker = MARKERS.find((item) => text.startsWith(item, at));
    if (marker !== undefined) markers.push([at, at + marker.length]);
  }
  return markers;
}

/** text with each report marker blanked to a space: what a masked span derives pieces from (a marker's words never are). */
function blankMarkers(text: string): string {
  return applyEdits(text, markerRanges(text).map(([start, end]): [number, number, string] => [start, end, " "]));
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

const MAX_NESTING = 3;
/**
 * A collecting context for the list reading of a value the URL reading parsed whole: it records values only, and a
 * piece of it that does not parse on its own (the scheme and user before an = in the password) does not make the source incomplete.
 */
const recordOnly = (ctx: Context): Context => (ctx.capture ? { ...ctx, capture: { found: ctx.capture.found, unparsed: () => undefined } } : ctx);
const ENCODED_REDACTED = encodeURIComponent(REDACTED);
/** A piece percent-encoded with its markers kept; one that cannot be encoded (a lone surrogate) is masked. */
const encodePiece = (text: string, ctx: Context): string => safe(() => encodeURIComponent(text).split(ENCODED_REDACTED).join(REDACTED), undefined) ?? mask(ctx, undefined, [text]);

/** A URL component piece with every known value scrubbed, matched as written and then in its decoded (canonical) form. */
function scrubPiece(written: string, ctx: Context, decode: (text: string) => string): string {
  if (written.length < MIN_VALUE_LENGTH) return written;
  const scrubbed = ctx.registry.scrub(written);
  const decoded = decode(scrubbed);
  if (decoded === scrubbed) return scrubbed;
  const canonical = ctx.registry.scrub(decoded);
  return canonical === decoded ? scrubbed : encodePiece(canonical, ctx);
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
      ctx.capture?.unparsed();
      return mask(ctx, undefined, [decoded, written]);
    }
    let nested = kind === "params" ? redactParams(decoded, ctx, depth + 1) : redactRef(decoded, ctx, depth + 1);
    if (kind === "both") {
      // The union: the list reading of what the URL reading left, and (for the registry) of the value as written.
      // The URL reading read the whole value (and marks what it cannot read): the list readings only add values.
      if (ctx.capture) redactParams(decoded, recordOnly(ctx), depth + 1, true);
      nested = redactParams(nested, recordOnly(ctx), depth + 1, true);
    }
    if (nested !== decoded) out = decoded === written ? nested : encodePiece(nested, ctx);
  }
  return scrubPiece(out, ctx, formDecode);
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
      // A URL or list nested in a credential's value (access_token=/cb?client_secret=V): its own leaves are recorded too.
      if (credential && ctx.capture) redactPiece(value, ctx, depth);
      return `${redactPiece(key, ctx, depth)}=${credential ? mask(ctx, name, () => [formDecode(value), value]) : redactPiece(value, ctx, depth)}`;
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
  if (value === "" || value === REDACTED) return part;
  const key = eq > 0 ? decode(part.slice(0, eq)) : "";
  // A part with no key or an empty key that holds an absolute URL (;<encoded URL>, ;=<encoded URL>) gets a value's
  // nested readings; other keyless text (an opaque path's \\user@host, which its parser reads as a path) stays.
  if (eq <= 0 && !schemeOf(formDecode(value))) return part;
  if (eq <= 0 || !(isParamName(key, ctx.names) || isBaseBodyKey(key))) {
    const redacted = redactPiece(value, ctx, depth);
    return redacted === value ? part : `${part.slice(0, eq + 1)}${redacted}`;
  }
  if (ctx.capture) redactPiece(value, ctx, depth);
  return `${part.slice(0, eq)}=${mask(ctx, key, () => [decode(value), value])}`;
}

/** Path matrix parameters (/x;jsessionid=V), each read as a path key=value part. */
function redactMatrix(segment: string, ctx: Context, depth: number): string {
  if (!segment.includes(";")) return segment;
  const [head, ...params] = segment.split(";");
  return [head, ...params.map((param) => redactPathParam(param, ctx, depth, percentDecode))].join(";");
}

/**
 * The parts of an opaque path (mailto:token=V&x=1), each read as a path key=value part and masked to the next &;
 * with capture, the parts split on ; too are recorded (urn:x:token=V;client_secret=V2), so each value is captured on its own.
 */
function redactOpaquePath(path: string, ctx: Context, depth: number): string {
  if (ctx.capture) for (const part of path.split(/[&;]/)) redactPathParam(part, recordOnly(ctx), depth, formDecode);
  return path
    .split("&")
    .map((part) => redactPathParam(part, ctx, depth, formDecode))
    .join("&");
}

/**
 * A hierarchical path's segments redacted: a keyed segment (/x/token=V, as the base's token= rule withheld it) loses
 * its value and the rest of the path, since the value may contain a slash; matrix parameters are split first, so
 * app;jsessionid=V;version=2 is matrix, not a keyed segment. Then known values in each segment and in the decoded
 * whole path (test/auth pass in /test/auth%20pass).
 */
function redactSegments(pathname: string, ctx: Context, depth = 0): string {
  const segments = pathname.split("/");
  const cut = keyedCut(segments, ctx);
  const [keyed, start, eq] = cut ?? [0, 0, 0];
  const rest = cut ? [segments[keyed].slice(eq + 1), ...segments.slice(keyed + 1)] : [];
  const tail = rest.join("/");
  const key = percentDecode(segments[keyed].slice(start, eq));
  // A URL under a key that names no credential (a ;next= value with userinfo) keeps its host, path and parts, its userinfo
  // and credentials redacted as a URL's are; one the parser reads with userinfo only once decoded is cut whole.
  const nested = cut && depth < MAX_NESTING && !(isBaseBodyKey(key) || isParamName(key, ctx.names)) ? safe(() => new URL(tail), undefined) : undefined;
  const kept = nested && (nested.username !== "" || nested.password !== "") ? withoutUserinfo(tail, nested, ctx, depth) : undefined;
  if (kept !== undefined) {
    segments[keyed] = `${segments[keyed].slice(0, eq + 1)}${kept}`;
    segments.length = keyed + 1;
  } else if (cut) {
    const own = rest[0].split(";")[0];
    // A tail that is a URL (/token= followed by a URL with userinfo) is one value: its first segment is only its scheme.
    const pieces = (): string[] => (isRootedUrl(percentDecode(tail)) ? [] : [percentDecode(own), own, percentDecode(rest[0]), rest[0]]);
    // What the cut removes is masked and captured whole (its pieces derived by the registry), and read with the
    // readings an uncut value gets: the keyed segment's matrix parameters (/token=A;sid=V2), every later keyed segment
    // (/password=A/access_token=V2), and the tail as a nested list or URL (/token=a&client_secret=V).
    if (ctx.capture) {
      redactMatrix(segments[keyed].slice(eq + 1 + own.length), ctx, depth);
      redactPiece(tail, ctx, depth);
      for (let j = keyed + 1; j < segments.length; j += 1) {
        redactSegments(segments[j], ctx, depth);
        redactParams(segments[j], ctx, depth);
      }
    }
    segments[keyed] = `${segments[keyed].slice(0, eq + 1)}${mask(ctx, key, () => [...pieces(), percentDecode(tail), tail])}`;
    segments.length = keyed + 1;
  } else {
    // A nested URL a pass already kept (;next=https://Host/x, its userinfo removed) has no cut on a later pass: its
    // host is still compared without case, as withoutUserinfo and urlIn compare one; the written port stays.
    // Any run of slashes after the scheme (https:/H, https:///H) gives the authority, as the URL reader takes it.
    for (let i = 0; i + 1 < segments.length; i += 1) {
      if (!endsWithScheme(segments[i])) continue;
      let h = i + 1;
      while (h < segments.length && segments[h] === "") h += 1;
      if (h >= segments.length) break;
      const port = /:\d*$/.exec(segments[h])?.[0] ?? "";
      const hostname = segments[h].slice(0, segments[h].length - port.length);
      // As written, decoded, and as the URL parser canonicalizes it (a fullwidth or percent-encoded host).
      const canonical = safe(() => new URL(`http://${percentDecode(hostname)}/`).hostname, "");
      const known = hostname.length >= MIN_VALUE_LENGTH - 1 && !MARKERS.includes(hostname) && [hostname, percentDecode(hostname), canonical].some((name) => name !== "" && hostHasKnown(ctx.registry, name.toLowerCase()));
      if (known) segments[h] = `${mask(ctx, undefined, [hostname])}${port}`;
      i = h - 1;
    }
  }
  let path = segments.map((segment) => scrubPiece(redactMatrix(segment, ctx, depth), ctx, percentDecode)).join("/");
  const decoded = percentDecode(path);
  const scrubbed = ctx.registry.scrub(decoded);
  if (scrubbed !== decoded) path = scrubbed.split("/").map((piece) => encodePiece(piece, ctx)).join("/");
  return path;
}

/** Whether text ends in a URL scheme and its colon (x;next=https:), read back from the end once (linear). */
function endsWithScheme(text: string): boolean {
  if (!text.endsWith(":")) return false;
  let k = text.length - 1;
  let letter = false;
  while (k > 0 && /[A-Za-z0-9+.-]/.test(text[k - 1])) {
    k -= 1;
    letter ||= /[A-Za-z]/.test(text[k]);
  }
  return letter;
}

/**
 * A nested URL's written text with only its userinfo removed (its pieces captured as urlIn's are), so the outer path
 * keeps the host's casing and an explicit port; its path is read as a path's segments. Undefined (the caller cuts and
 * masks the whole tail) when the written authority does not give the parser's host.
 */
function withoutUserinfo(tail: string, nested: URL, ctx: Context, depth: number): string | undefined {
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*/.exec(tail)?.[0].length ?? 0;
  let end = authority;
  while (end < tail.length && !"/\\?#".includes(tail[end])) end += 1;
  const at = tail.lastIndexOf("@", end - 1);
  const written = `${tail.slice(0, authority)}${tail.slice(at + 1)}`;
  if (at < authority || safe(() => new URL(written).host, undefined) !== nested.host) return undefined;
  const userinfo = tail.slice(authority, at);
  const colon = userinfo.indexOf(":");
  const [user, password] = colon < 0 ? [userinfo, ""] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
  // As written, decoded, and in the parser's spellings (test%2dfoo:bar is test%2dfoo%3Abar to it).
  const parsed = [nested.password, percentDecode(nested.password), nested.username, percentDecode(nested.username)];
  ctx.capture?.found(undefined, [percentDecode(password), password, percentDecode(user), user, ...percentDecode(password).split("=").slice(1), ...parsed]);
  // A known value in the parsed host (compared without case, as urlIn does) replaces the host; the written port stays.
  const host = tail.slice(at + 1, end);
  const known = nested.hostname.length >= MIN_VALUE_LENGTH - 1 && [nested.hostname, percentDecode(nested.hostname)].some((name) => hostHasKnown(ctx.registry, name));
  const kept = known ? `${mask(ctx, undefined, [nested.hostname])}${/:\d*$/.exec(host)?.[0] ?? ""}` : host;
  return `${tail.slice(0, authority)}${kept}${redactSegments(tail.slice(end), ctx, depth + 1)}`;
}

/**
 * Where a path is cut, as [segment, key start, =]: a keyed segment (/x/token=V), or a credential-keyed matrix value
 * that is only a scheme with a segment after it, which starts a URL spanning segments (/a;access_token=https: then
 * // and a URL's userinfo, host and path).
 */
function keyedCut(segments: string[], ctx: Context): [number, number, number] | undefined {
  const credential = (key: string): boolean => key !== "" && (isBaseBodyKey(key) || isParamName(key, ctx.names));
  // A value that is only a scheme (then any empty segments) or empty (then //), which the parser reads (a
  // scheme-relative one against a stand-in) as having userinfo, starts a URL spanning segments under any key: cut.
  const spansUserinfo = (value: string, i: number): boolean => {
    const scheme = urlText(percentDecode(value));
    if (scheme !== "" && !BARE_SCHEME.test(scheme)) return false;
    let next = i + 1;
    while (next < segments.length && segments[next] === "") next += 1;
    // Read as written (a %2F in the password) and decoded (a %40 for its @): either with userinfo cuts, and so does
    // an authority with a decoded @ that does not parse as written (u%2FV%40o), failing closed.
    const joined = [value, ...segments.slice(i + 1, next + 1)].join("/");
    const urls = [joined, percentDecode(joined)].map((text) => safe(() => new URL(text, scheme === "" ? DUMMY_BASE : undefined), undefined));
    return next < segments.length && percentDecode(segments[next]).includes("@") && (urls[0] === undefined || urls.some((url) => url !== undefined && (url.username !== "" || url.password !== "")));
  };
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const head = segment.split(";")[0];
    const eq = head.indexOf("=");
    if (eq >= 0 && head.slice(eq + 1) !== REDACTED && ((eq > 0 && credential(percentDecode(head.slice(0, eq)))) || spansUserinfo(head.slice(eq + 1), i))) return [i, 0, eq];
    const start = segment.lastIndexOf(";") + 1;
    const last = segment.indexOf("=", start);
    if (start > 0 && last >= start && i + 1 < segments.length && (spansUserinfo(segment.slice(last + 1), i) || (BARE_SCHEME.test(percentDecode(segment.slice(last + 1))) && credential(percentDecode(segment.slice(start, last)))))) return [i, start, last];
  }
  return undefined;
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
    ctx.capture?.unparsed();
    return mask(ctx, undefined, [raw]);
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
      // The input's own marker is written back, not a new one over input.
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
    // A password holding = also gives the pieces a parameter-list reading of it would take as values.
    const pieces = percentDecode(url.password).split("=").slice(1);
    ctx.capture?.found(undefined, [percentDecode(url.password), url.password, percentDecode(url.username), url.username, ...pieces]);
    url.username = "";
    url.password = "";
    changed = true;
  }
  let opaque: string | undefined;
  if (!url.pathname.startsWith("/")) {
    // An opaque path (mailto:token=V?subject=x, urn:x:token=V): its key=value pairs are read as parameters; one that
    // is itself an absolute URL with slashes (custom: before an https URL with userinfo) gets the URL reading, depth-bounded.
    const rooted = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]/.test(urlText(percentDecode(url.pathname)));
    const path = rooted ? redactPiece(url.pathname, ctx, depth) : redactOpaquePath(url.pathname, ctx, depth);
    if (scrubPiece(path, ctx, percentDecode) !== path) return url.protocol + mask(ctx, undefined, [url.pathname]);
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
  for (const [part, delimiter] of [["search", "?"], ["hash", "#"]] as const) {
    const raw = url[part].slice(1);
    const redacted = redactComponent(raw, ctx, depth);
    if (redacted !== raw) {
      // The setter drops one leading delimiter: it is given back, so a component that starts with ? or #
      // (cb??access_token=V, x=1##access_token=V) keeps it.
      url[part] = delimiter + redacted;
      changed = true;
    }
  }
  const href = opaque === undefined ? url.href : `${url.protocol}${opaque}${suffixOf(url)}`;
  // The host as the parser decodes it (https://%74oken.example.test is token.example.test): a known value in it
  // replaces the whole host, which has no syntax for a marker.
  if (url.hostname.length >= MIN_VALUE_LENGTH - 1 && [url.hostname, percentDecode(url.hostname)].some((host) => hostHasKnown(ctx.registry, host))) {
    return ctx.registry.scrub(`${url.protocol}//${mask(ctx, undefined, [url.hostname])}${url.port ? `:${url.port}` : ""}${url.pathname}${suffixOf(url)}`);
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
 * A reference in work and output linear in it: a relative one is read against the base's scheme and kept relative
 * (as the base runner emitted Location); without a base it is read on its own and fails closed.
 */
function refIn(ref: string, ctx: Context, short: string | undefined): string {
  return short === undefined ? urlIn(ref, ctx, undefined) : redactRef(ref, ctx, 0, short);
}

/**
 * A reference read exactly as the parser resolves it against base (a nested one, which has none, against a stand-in
 * of its own special scheme too, so https:/token=V is a path): an absolute one is redacted whole; a relative one is
 * emitted as its own text with only the masked spans replaced (relativeIn), so it resolves to the original target.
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
  const rootScheme = schemeOf(root);
  if (!isRelativeRef(ref, rootScheme)) return urlIn(ref, ctx, root, depth);
  // The stand-in only classifies the reference: with capture, its resolved reading is recorded too (dot segments
  // removed). The output is the reference's own text (as the parser reads it) with the masked spans replaced, which
  // covers everything the resolved reading holds; it is never rebuilt from the stand-in.
  if (ctx.capture) urlIn(ref, ctx, root, depth);
  const text = urlText(ref);
  const rest = scheme === undefined ? text : text.slice(scheme.length);
  const out = relativeIn(rest, ctx, depth, rootScheme !== undefined && SPECIAL_SCHEMES.has(rootScheme));
  return out === undefined ? ref : (scheme ?? "") + out;
}

/**
 * A relative reference's text (after its scheme, if it names the base's) with only the masked spans replaced: the
 * path's keyed segments, matrix values and known values (redactSegments, which keeps . and .. segments as written),
 * and the query and fragment parameters. Undefined when nothing in it changes.
 */
function relativeIn(rest: string, ctx: Context, depth: number, special: boolean): string | undefined {
  const end = rest.search(/[?#]/);
  const written = end < 0 ? rest : rest.slice(0, end);
  // The parser reads a backslash as a slash in a special scheme's path.
  const path = special ? written.replace(/\\/g, "/") : written;
  let out = path === "" ? "" : redactSegments(path, ctx, depth);
  // A cut a later .. removes (/token=V/../../safe) would change the target: the dot-resolved path is emitted instead.
  if (out !== path && DOT_SEGMENT.test(path)) out = redactSegments(resolveDots(path), ctx, depth);
  // A first segment with a colon would read as a scheme: ./ keeps it a path.
  if (out !== path && /^[^/?#]*:/.test(out)) out = `./${out}`;
  let tail = end < 0 ? "" : rest.slice(end);
  let redactedTail = "";
  while (tail !== "") {
    // The query runs to the first #; the fragment to the end.
    const mark = tail[0];
    const stop = mark === "?" ? tail.indexOf("#") : -1;
    const raw = stop < 0 ? tail.slice(1) : tail.slice(1, stop);
    redactedTail += mark + redactComponent(raw, ctx, depth);
    tail = stop < 0 ? "" : tail.slice(stop);
  }
  const emitted = ctx.registry.scrub(out + redactedTail);
  return emitted === path + rest.slice(written.length) ? undefined : emitted;
}

/**
 * A path's . and .. segments resolved as the parser resolves them, relative or not: a .. with nothing before it stays
 * in a relative path (it climbs the base) and is dropped at an absolute root; the result resolves to the same target.
 */
function resolveDots(path: string): string {
  const absolute = path.startsWith("/");
  const parts = path.split("/");
  const out: string[] = [];
  parts.forEach((segment, i) => {
    const dots = /^(?:\.|%2e){1,2}$/i.test(segment) ? percentDecode(segment) : undefined;
    if (dots === undefined) return void out.push(segment);
    if (dots === "..") {
      if (out.length > (absolute ? 1 : 0) && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    }
    if (i === parts.length - 1) out.push("");
  });
  const resolved = out.join("/");
  // A leading empty segment stays a segment (not root-relative, not an authority): ./ or /. keeps the parser's target.
  if (resolved.startsWith(absolute ? "//" : "/")) return absolute ? `/.${resolved}` : `./${resolved}`;
  // A relative result that starts with a space or control character the parser would strip (or is empty) starts with ./, so it stays in the path.
  return absolute || !/^[\x00-\x20]|^$/.test(resolved) ? resolved : `./${resolved}`;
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
  // Every cookie value redactCookie replaces, under its cookie's name (Set-Cookie attributes under their field's cookie).
  // A Set-Cookie field redacted whole is not a cookie: its masked text is registered with no gate (derived pieces only).
  const cookieCapture = ctx.capture && ((cookie: string, value: string, whole?: boolean): void => (whole ? ctx.capture!.found(undefined, [value]) : ctx.capture!.found(cookie, [value], "cookie")));
  for (const [name, value] of asHeaders(headers)) {
    const lower = name.toLowerCase();
    const redacted = safe(() => {
      if (lower === "cookie" || lower === "set-cookie") return ctx.registry.scrub(redactCookie(value, lower === "set-cookie", cookieCapture));
      // A credential header is masked whole, so its whole value is what the capture derives pieces from.
      if (isParamName(name, ctx.names)) return mask(ctx, name, [value]);
      if (URL_HEADERS.has(lower)) return refIn(value, ctx, parsed);
      return redactTextIn(value, ctx);
    }, undefined);
    if (redacted === undefined) ctx.capture?.unparsed();
    const key = ctx.registry.scrub(name);
    const previous = Object.hasOwn(result, key) ? result[key] : undefined;
    const shown = redacted ?? WITHHELD;
    setMember(result, key, previous === undefined ? shown : `${previous}${lower === "set-cookie" ? "\n" : ", "}${shown}`);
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
 * With a capture, a masked member's value is reported under its credential name, and a masked container is still
 * walked (into a discarded copy, past the depth cap too) so each leaf in it is reported under that name.
 */
/** @internal Shared with report-redaction.ts. */
export function walkJson(root: unknown, ctx: Context): unknown {
  const leaf = (value: unknown, key?: string): unknown => {
    if (key !== undefined) ctx.capture?.found(key, [value], "nested");
    if (typeof value === "string") return redactTextIn(value, ctx);
    if ((typeof value === "number" || typeof value === "bigint") && ctx.registry.has(value)) return mask(ctx, undefined, [value]);
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    return typeof value === "bigint" ? String(value) : value;
  };
  if (root === null || typeof root !== "object") return leaf(root);
  const output: unknown = Array.isArray(root) ? [] : {};
  const seen = new Set<object>([root]);
  /**
   * The owners each object was walked under (capture only), apart from seen, which de-duplicates the output: a weak
   * owner (an unconfigured code) never stops a later, stronger one (client_secret) from walking it. Bounded in total
   * by the node cap.
   */
  const ownedBy = new Map<object, Set<string>>();
  let ownedCount = 0;
  // Owners are told apart by capture policy only (a strong name admits every leaf, a code only in an exchange, any
  // other when opaque), so each object is walked at most a few times for capture, however many owners alias it.
  // Classified once per owner string (descendants inherit the same string).
  const policies = new Map<string, string>();
  const policy = (owner: string): string => {
    let found = policies.get(owner);
    if (found === undefined) policies.set(owner, (found = isStrongName(owner, ctx.names) ? "strong" : normalize(owner).endsWith("code") ? "code" : "weak"));
    return found;
  };
  const owns = (value: object, owner: string): boolean => ownedBy.get(value)?.has(policy(owner)) ?? false;
  const own = (value: object, owner: string): void => {
    const owners = ownedBy.get(value) ?? new Set<string>();
    ownedBy.set(value, owners.add(policy(owner)));
    ownedCount += 1;
  };
  const pending: Array<{ source: object; target: unknown; depth: number; key?: string }> = [{ source: root, target: output, depth: 1 }];
  while (pending.length > 0) {
    const { source, target, depth, key: inherited } = pending.pop()!;
    const isArray = Array.isArray(source);
    const named = isArray ? undefined : credentialNameOf(source as Record<string, unknown>, ctx.names);
    const container = isArray ? isCredentialPair(source as unknown[], ctx.names) : named !== undefined;
    const entries: Array<[string | number, unknown]> = isArray ? [...(source as unknown[]).entries()] : Object.entries(source);
    for (const [key, value] of entries) {
      let next: unknown;
      const credential = isArray ? container && key === 1 : isCredentialMember(key as string, container, ctx.names);
      // The name a value is reported under: its member's own credential name, a name/value object's or pair's name, or an enclosing masked member's.
      const owner = credential ? (isArray ? ((source as unknown[])[0] as string) : isParamName(key as string, ctx.names, true) ? (key as string) : named) : inherited;
      const object = value !== null && typeof value === "object";
      if (credential && (!object || !ctx.capture)) {
        // A configured name (X-Credential-Count) is a credential before the count rule, as collectable reads it.
        next = isCount(String(key), value) && !ctx.names.has(String(key).trim().toLowerCase()) ? value : mask(ctx, owner, [value], "member");
      } else if (object) {
        if (seen.has(value)) {
          next = REPEATED;
          // A shared object first reached outside a credential is walked again (once, under the same node cap) for capture under one.
          if (ctx.capture && owner !== undefined && !owns(value, owner)) {
            if (ownedCount >= MAX_JSON_NODES) ctx.capture.unparsed();
            else {
              own(value, owner);
              pending.push({ source: value, target: Array.isArray(value) ? [] : {}, depth: depth + 1, key: owner });
            }
          }
        } else if (seen.size >= MAX_JSON_NODES) {
          ctx.capture?.unparsed();
          next = TOO_LARGE;
        } else {
          const deep = !credential && depth >= MAX_JSON_DEPTH;
          next = credential ? mask(ctx, undefined, []) : deep ? TOO_DEEP : Array.isArray(value) ? [] : {};
          if ((!credential && !deep) || ctx.capture) {
            seen.add(value);
            if (ctx.capture && owner !== undefined) own(value, owner);
            pending.push({ source: value, target: credential || deep ? (Array.isArray(value) ? [] : {}) : next, depth: depth + 1, key: owner });
          }
        }
      } else {
        next = leaf(value, owner);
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

/** @internal Shared with report-redaction.ts. */
export function redactBodyIn(body: string, ctx: Context, contentType: string | undefined): string {
  const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
  if (parsed) return JSON.stringify(walkJson(parsed.value, ctx), null, 2) ?? mask(ctx, undefined, [body]);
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
  const masked = (value: string, ranges: Array<[number, number]>): string =>
    applyEdits(value, mergeSpans(ranges).map(([start, end]) => [start, end, mask(ctx, undefined, () => [value.slice(start, end)], "text")]));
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
    const redacted = masked(replacement, plain(replacement, query < 0 ? replacement.length : query));
    // The URL's structure says where its values end: the part of a range that started inside the token and runs past it is dropped.
    while (k < spans.length && spans[k][0] < end) k += 1;
    edits.push([start, end, redacted]);
  }
  for (; k < spans.length; k += 1) kept.push(spans[k]);
  const marked = mergeSpans(kept).map(([start, end]): [number, number, string] => [start, end, mask(ctx, undefined, () => [text.slice(start, end)], "text")]);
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
      if (item !== value) ctx.capture?.found(key, [item, percentDecode(item)]);
    }
    return `${key}=${mask(ctx, key, () => [value, percentDecode(value)])}`;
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
      edits.push([i, termAt, text.slice(i, authority) + mask(ctx, undefined, () => [text.slice(authority, termAt)])]);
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
