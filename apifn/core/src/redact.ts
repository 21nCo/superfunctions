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

const MAX_JSON_DEPTH = 200;
/** Most objects and arrays walkJson copies; each object is visited once, so shared references and cycles stay linear. */
const MAX_JSON_NODES = 100_000;
export const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;
/** Shortest value the registry collects; shorter ones are redacted only by key. */
const MIN_VALUE_LENGTH = 4;
/** Longest value the registry collects (64 KiB). */
const MAX_VALUE_LENGTH = 65_536;

import { redactCookie } from "./redact-cookie.js";
import { buildAutomaton, spansOf, type Automaton } from "./redact-automaton.js";
import { urlTokens } from "./redact-scan.js";
import { readHeaderMap } from "./header-map.js";
import { splitParams, urlText, schemeOf, BARE_SCHEME, failClosedUrl, DOT_SEGMENT, SPECIAL_SCHEMES, rawPath, isRelativeRef, derivePieces, dropScan, keyedCut, shortPieces,
  safe, nestedKind, isRootedUrl, suffixOf, isFormBody, resolveDots, schemeStart, respelledNumbers, writtenHost, urlLead, spanningHostAt, finalUrl, headerValue,
  setMember, numberForms, baseOf, STAND_IN_HOST, STAND_IN_BASE as DUMMY_BASE } from "./redact-syntax.js";
export { finalUrl, headerValue } from "./redact-syntax.js";
import { MARKERS, REPEATED, TOO_DEEP, TOO_LARGE, WITHHELD, applyEdits, applySpans, blankMarkers, maskDecoded, decodedSpans, keywordSpans, mergeSpans, unitePieces, partitionSpans, withoutMarkers, type UrlRange } from "./redact-text.js";
import {
  REDACTED,
  isCodeGrant, capturePolicy, collectableBy, isLeafShaped, URL_HEADERS, isBaseBodyKey, collectable, collectableParam, formDecode, isCount,
  isOpaqueValue, isCredentialCookie, isParamName, isStrongName, percentDecode, credentialNameOf, isCredentialPair, isCredentialMember } from "./redact-keys.js";

/** @internal Shared with report-redaction.ts. */
export { safe };

export { DEFAULT_REDACT_HEADERS, REDACTED, isSensitiveKey } from "./redact-keys.js";
export { WITHHELD } from "./redact-text.js";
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
  /** A value a body pass read (a JSON leaf, a form value): a code grant in it makes a request body a code exchange. */
  leaf?(value: unknown): void;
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
  /** The run's registry while a nested reading masks with an empty one (hostHasKnown); hostRead: a spanning reading's own host, which the caller masks in place. */
  hosts?: CredentialRegistry; hostRead?: boolean;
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
  private readonly names: Set<string>;

  constructor(redactHeaders: readonly string[] = []) {
    this.names = new Set(redactHeaders.map((name) => name.trim().toLowerCase()));
  }

  /** @internal A joined run's redactHeaders: added to the names, and every name classified before is classified again. */
  addNames = (headers: readonly string[]): void => void (headers.forEach((name) => this.names.add(name.trim().toLowerCase())), this.cookieNames.clear(), this.policies.clear());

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
    // A host-like value outside ASCII is also spelled as the parser serializes it in a host (Punycode, xn--).
    const host = /[^\x00-\x7f]/.test(text) && !/[\s/\\?#@:%[\]]/.test(text) ? safe(() => new URL(`https://${text}/`).hostname, "") : "";
    for (const form of [text, JSON.stringify(text).slice(1, -1), encoded, encoded.replace(/%20/g, "+"), ...(host.includes("xn--") ? [host] : [])]) {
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
    // A leaf inside a masked container: token-shaped text (any text under a strong or configured owner, or a code in a code exchange,
    // which the emitter masks whatever its shape), or a number or bigint (a secret's numeric part is masked there too).
    const strong = /^(?:strong|configured)/.test(this.policyOf(key)) || (exchange && this.policyOf(key).startsWith("code"));
    if (kind === "nested") return (typeof value === "string" ? strong || isLeafShaped(value) : typeof value === "number" || typeof value === "bigint") && collectableBy(this.policyOf(key), value, exchange);
    if (kind === "member") return collectableBy(this.policyOf(key), value, exchange);
    return (typeof value === "string" && collectableParam(key, value, this.names)) || (exchange && collectable(key, value, this.names, true));
  }

  private readonly cookieNames = new Map<string, boolean>();

  /** A member name's capture policy, classified once (every leaf of a masked container is reported under its owner's name). */
  private policyOf(key: string): string {
    if (!this.policies.has(key) && this.policies.size >= 10_000) this.policies.clear();
    return this.policies.get(key) ?? this.policies.set(key, capturePolicy(key, this.names)).get(key)!;
  }

  private readonly policies = new Map<string, string>();

  /**
   * A context whose emitter passes record what they mask (an empty registry scrubs nothing): every value mask()
   * reports passes the gate once, then each of its derived pieces (derivePieces) is registered; a value after name=
   * in URL syntax inside it passes the same gate under that name (?state=pending in a URL-valued header stays
   * unregistered). A Layer 2 keyword span (prose, fail-closed to the end of a line), and a parameter or header value
   * that fails the gate as a whole (auth: Bearer V under a weak name), keep only their generated-looking pieces. A
   * span over the value cap cannot be registered whole, so the source is incomplete. With a request body's scope, the
   * same pass decides the code exchange: any value it reads holding a code grant, whatever carries it.
   */
  private collecting(oauth?: ExchangeScope, exchange = false): Context {
    const named = (piece: string, name?: string): boolean => name === undefined || !isParamName(name, this.names) || collectableParam(name, piece, this.names);
    const opaque = (piece: string, name?: string): boolean => isOpaqueValue(piece) && named(piece, name);
    return {
      names: this.names,
      registry: (EMPTY ??= new Registry()),
      capture: {
        found: (key, values, kind = "param") => {
          // Refused only because no code grant was read yet: decided once the whole body was read (collectAnyBody).
          if (oauth && !(oauth.grant ||= isCodeGrant(values[0])) && !this.passes(key, values[0], kind, false) && this.passes(key, values[0], kind, true)) return void oauth.deferred.push(() => this.collecting(undefined, oauth.grant).capture!.found(key, values, kind));
          const passed = this.passes(key, values[0], kind, exchange || oauth?.grant === true);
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
        leaf: (value) => void (oauth && (oauth.grant ||= isCodeGrant(value))),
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
      redactHeaderMap(headers, this.collecting(), url); // no url: an unknown base, both scheme readings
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
        if (location !== undefined) (url === undefined ? refIn : urlIn)(location, this.collecting(), url); // no hop URL: an unknown base, both scheme readings
      }
      // A response's own URL (a hop a custom client reports through onReceived) holds values of its own, not only a base.
      const url = this.textOf(response.url);
      if (url !== undefined) this.collectUrl(url);
      redactHeaderMap(headers, this.collecting(), finalUrl(url, redirects));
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
    // A code is recorded whatever it looks like only from a code exchange: a request body any value of which is a code grant.
    const oauth: ExchangeScope | undefined = request ? { grant: false, deferred: [] } : undefined;
    if (typeof body === "function" || typeof body === "symbol") this.incompleteSeen = true;
    else if (body !== null && typeof body === "object") walkJson(body, this.collecting(oauth));
    const parsed = typeof body === "string" ? safe(() => ({ value: JSON.parse(body) as unknown }), undefined) : undefined;
    if (typeof body === "string" && parsed) {
      walkJson(parsed.value, this.collecting(oauth));
      // Members a parser drops (earlier duplicates in one object) are on the wire: each is walked as a kept member is,
      // and a dropped pair member pairs every value with a credential name ({"name":"access_token","value":V,"name":"x"});
      // a credential-named number is recorded as written too (123456e1). Past the body's length, provenance is incomplete.
      const scan = dropScan(body, this.names);
      // What the scan found is registered even when it stopped or skipped a member (incomplete).
      if (scan.incomplete) this.incompleteSeen = true;
      for (const member of scan.dropped) walkJson(member, this.collecting(oauth));
      for (const [key, written] of scan.numbers) mask(this.collecting(oauth), key, [JSON.parse(written) as unknown, written], "member");
    } else if (typeof body === "string") redactBodyIn(body, this.collecting(oauth), contentType);
    for (const settle of oauth?.deferred ?? []) settle();
    // A number recorded by value (a pair's {"name":"access_token","value":123456e1}, a leaf) is recorded as written too.
    if (typeof body === "string" && parsed) for (const [written, decoded] of respelledNumbers(body)) if (this.values.has(decoded)) this.add(written);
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

/** The empty registry the collecting passes run with, so they see every value as written. */
let EMPTY: Registry | undefined;

/** One request body's code exchange: whether a code grant was read, and the captures waiting on that decision. */
type ExchangeScope = { grant: boolean; deferred: Array<() => void> };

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
/** A nested reading's context: known values are masked in place by the outer pass, hosts are compared against the run's registry. */
const nestedCtx = (ctx: Context, hostRead?: boolean): Context => ({ ...ctx, registry: (EMPTY ??= new Registry()), hosts: ctx.hosts ?? ctx.registry, hostRead });
/** A piece percent-encoded with its markers kept; one that cannot be encoded (a lone surrogate) is masked. */
const encodePiece = (text: string, ctx: Context): string => safe(() => encodeURIComponent(text).split(ENCODED_REDACTED).join(REDACTED), undefined) ?? mask(ctx, undefined, [text]);

/** A nested reading's masks (as a recording capture saw them) mapped onto the written text, so separators, literals and escape
 * spellings stay; when a reading of that still changes anything (userinfo, a value too short to match), the fallback. */
function inPlace(written: string, ctx: Context, unchanged: (decoded: string, c: Context) => boolean, fallback: () => string): string {
  const out = masksOf(written, ctx, (c) => unchanged(percentDecode(written), c));
  return out !== written && unchanged(percentDecode(out), nestedCtx(ctx)) ? out : fallback();
}

/** The written text with what a structure-only reading masks (its capture's values) and extra (known values) united; with extra, only when a known
 * value holds a part of what the reading masks (test-prefix:?access_token=V), else (the order is safe) its output with known values masked. */
function masksOf(written: string, ctx: Context, read: (c: Context) => unknown, extra?: (text: string) => Array<[number, number]>, form = false): string {
  const local = new Registry();
  const out = read({ ...nestedCtx(ctx), capture: { found: (_key, values) => values.forEach((value) => local.add(value, 1)), unparsed: () => undefined } });
  const part = (text: string, s = local.spans(text)): boolean => s.length > 1 || (s.length === 1 && (s[0][0] > 0 || s[0][1] < text.length));
  if (extra && !mergeSpans(decodedSpans(written, extra, form)).some(([a, b]) => part((form ? formDecode : percentDecode)(written.slice(a, b))))) return scrubPiece(String(out), ctx, formDecode);
  return maskDecoded(written, (text) => mergeSpans([...local.spans(text), ...(extra?.(text) ?? [])]), form);
}

/** A whole reference's known values (test-prefix?token=V across its path and query, test-prefix&token=V in a keyed segment) united with what its structure
 * and names mask, before a component reading cuts them; read again on that result. Undefined when no known value holds a part of what the reading masks. */
function wholeRef(ref: string, ctx: Context, read: (text: string, c: Context) => string): string | undefined {
  // A reading's masks start and end at delimiters, so a known value of unreserved characters only is never cut inside.
  const known = mergeSpans(decodedSpans(ref, spansIn(ctx), false)).filter(([a, b]) => /[^\w.~-]/.test(percentDecode(ref.slice(a, b))));
  if (known.length === 0) return undefined;
  const local = new Registry();
  read(ref, { ...nestedCtx(ctx), capture: { found: (_key, values) => values.forEach((value) => local.add(value, 1)), unparsed: () => undefined } });
  const masked = mergeSpans(decodedSpans(ref, (text) => local.spans(text), false));
  // A known value the reading masks only a part of, or masks past (test-prefix?token=V then the rest of the query), as written offsets.
  if (!known.some(([a, b]) => masked.some(([c, d]) => c < b && a < d && !(c <= a && b <= d)))) return undefined;
  return read(maskDecoded(ref, (text) => mergeSpans([...local.spans(text), ...spansIn(ctx)(text)])), { ...ctx, capture: undefined });
}

/** Known values' ranges in text (a registry not this module's own: the whole text when it scrubs anything). */
const spansIn = (ctx: Context) => (text: string): Array<[number, number]> => (ctx.registry instanceof Registry ? ctx.registry.spans(text) : ctx.registry.scrub(text) === text ? [] : [[0, text.length]]);

/** A split component joined from its pieces' outputs, with the union rule (unitePieces); a piece masked whole goes through mask(). */
const unite = (text: string, ctx: Context, pieces: Array<[number, number, string]>, form: boolean): string => unitePieces(text, pieces, form, spansIn(ctx), (piece) => mask(ctx, undefined, [piece]));

/** A URL component piece with every known value masked: the union of its matches as written and decoded, mapped to written spans (the rest stays as written). */
function scrubPiece(written: string, ctx: Context, decode: (text: string) => string): string {
  return written.length < MIN_VALUE_LENGTH ? written : maskDecoded(written, spansIn(ctx), decode === formDecode);
}

/**
 * A parameter value (or a part without =): a URL or parameter list nested in it first (up to MAX_NESTING levels),
 * then known values in the result, so a known value never hides the syntax the structured pass needs.
 */
function redactPiece(written: string, ctx: Context, depth: number, united = false): string {
  if (written === "" || written === REDACTED) return written;
  const decoded = formDecode(written);
  const kind = nestedKind(decoded);
  if (kind && depth >= MAX_NESTING) {
    // Past the cap the value is masked whole; what it nests is not read, so derived diagnostics are withheld.
    ctx.capture?.unparsed();
    return mask(ctx, undefined, [decoded, written]);
  }
  const read = (c: Context): string => {
    let nested = kind === "params" ? redactParams(decoded, c, depth + 1) : redactRef(decoded, c, depth + 1);
    if (kind === "both") {
      // The union: the list reading of what the URL reading left, and (for the registry) of the value as written.
      // The URL reading read the whole value (and marks what it cannot read): the list readings only add values.
      if (c.capture) redactParams(decoded, recordOnly(c), depth + 1, true);
      nested = redactParams(nested, recordOnly(c), depth + 1, true);
    }
    return nested === decoded ? written : decoded === written ? nested : encodePiece(nested, c);
  };
  const out = kind ? read(ctx) : written;
  // A URL reading that cut a known value read on the whole value (test-prefix:V, a scheme and a path, its V masked first) gives way to the
  // union on the written value: what the structure and names mask and the original's known values; then the full reading of what that left.
  if (!united && kind && kind !== "params" && out !== written && decodedSpans(written, spansIn(ctx), true).length > 0) {
    const outer = masksOf(written, ctx, read, spansIn(ctx), true);
    if (outer !== written) return redactPiece(outer, { ...ctx, capture: undefined }, depth, true);
  }
  return scrubPiece(out, ctx, formDecode);
}

/**
 * Redacts parameters split on & only, keys decoded as URLSearchParams decodes them (a malformed escape stays
 * literal). A part without =, a part that is an absolute or scheme-relative URL (unless split: a URL reading read it)
 * and every other key's value go through redactPiece (next=/cb?code=V, a fragment URL with userinfo).
 */
function redactParams(raw: string, ctx: Context, depth = 0, split = false): string {
  const pieces: Array<[number, number, string]> = [];
  let at = 0;
  for (const part of raw.split("&")) {
    pieces.push(...((): Array<[number, number, string]> => {
      const eq = part.indexOf("=");
      if (eq < 0 || (!split && isRootedUrl(formDecode(part)))) return [[at, at + part.length, redactPiece(part, ctx, depth)]];
      const key = part.slice(0, eq);
      const value = part.slice(eq + 1);
      // A key is a piece too: a URL with userinfo in it (a fragment URL before ?code=1) loses the userinfo whatever the value.
      const name = formDecode(key);
      ctx.capture?.leaf?.(formDecode(value));
      // A key the base runner's body rule masked (passcode, totp) is masked in every position, URLs included.
      const credential = value !== "" && value !== REDACTED && (isParamName(name, ctx.names) || isBaseBodyKey(name));
      // A URL or list nested in a credential's value (access_token=/cb?client_secret=V): its own leaves are recorded too.
      if (credential && ctx.capture) redactPiece(value, ctx, depth);
      return [[at, at + eq, redactPiece(key, ctx, depth)], [at + eq + 1, at + part.length, credential ? mask(ctx, name, () => [formDecode(value), value]) : redactPiece(value, ctx, depth)]];
    })());
    at += part.length + 1;
  }
  return unite(raw, ctx, pieces, true);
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
    // A URL value read whole (;next=https:u:V@h) keeps its written separators: userinfo removed, a known host masked, its path's segments read.
    const read = redactPiece(value, ctx, depth);
    const url = read !== value && value === percentDecode(value) && depth < MAX_NESTING ? safe(() => new URL(value), undefined) : undefined;
    const kept = url?.host ? withoutUserinfo(value, url, ctx, depth) : undefined;
    const redacted = kept !== undefined && redactPiece(kept, nestedCtx(ctx), depth) === kept ? kept : read;
    return redacted === value ? part : unite(part, ctx, [...(eq > 0 ? [[0, eq, part.slice(0, eq)] as [number, number, string]] : []), [eq + 1, part.length, redacted]], decode === formDecode);
  }
  if (ctx.capture) redactPiece(value, ctx, depth);
  return unite(part, ctx, [[0, eq, part.slice(0, eq)], [eq + 1, part.length, mask(ctx, key, () => [decode(value), value])]], decode === formDecode);
}

/** Path matrix parameters (/x;jsessionid=V), each read as a path key=value part. */
function redactMatrix(segment: string, ctx: Context, depth: number): string {
  if (!segment.includes(";") && !segment.includes("=")) return segment;
  let at = 0;
  const pieces = segment.split(";").map((part, k): [number, number, string] => [at, (at += part.length + 1) - 1, k > 0 || part.includes("=") ? redactPathParam(part, ctx, depth, percentDecode) : part]);
  return unite(segment, ctx, pieces, false);
}

/**
 * The parts of an opaque path (mailto:token=V&x=1), each read as a path key=value part and masked to the next &;
 * with capture, the parts split on ; too are recorded (urn:x:token=V;client_secret=V2), so each value is captured on its own.
 */
function redactOpaquePath(path: string, ctx: Context, depth: number): string {
  if (ctx.capture) for (const part of path.split(/[&;]/)) redactPathParam(part, recordOnly(ctx), depth, formDecode);
  let at = 0;
  // The whole path's known values (test-prefix&token=V) are read before its & split, and united with the parts' readings.
  return unite(path, ctx, path.split("&").map((part): [number, number, string] => [at, (at += part.length + 1) - 1, redactPathParam(part, ctx, depth, formDecode)]), true);
}

/**
 * A hierarchical path's segments redacted: a keyed segment (/x/token=V, as the base's token= rule withheld it) loses
 * its value and the rest of the path, since the value may contain a slash; matrix parameters are split first, so
 * app;jsessionid=V;version=2 is matrix, not a keyed segment. Then known values in each segment and in the decoded
 * whole path (test/auth pass in /test/auth%20pass).
 */
function redactSegments(pathname: string, ctx: Context, depth = 0, skip = 0): string {
  const segments = pathname.split("/");
  const offsets = segments.map(((at) => (segment: string) => (at += segment.length + 1) - segment.length - 1)(0));
  let cut = keyedCut(segments, ctx.names, skip);
  const [keyed, start, eq, userinfo] = cut ?? [0, 0, 0, false];
  const rest = cut ? [segments[keyed].slice(eq + 1), ...segments.slice(keyed + 1)] : [];
  const tail = rest.join("/");
  const key = percentDecode(segments[keyed].slice(start, eq));
  // A URL under a key that names no credential (a ;next= value with userinfo) keeps its host, path and parts, its userinfo
  // and credentials redacted as a URL's are. The outer reader still reads the cut segment's own matrix parameters (next=https:;session=V/...): one it masks cuts the tail whole.
  // With capture, every segment after a cut is also read on its own (/password=A/access_token=V2, x%3Faccess_token%3DV/more).
  for (let j = keyed + 1; cut && ctx.capture && j < segments.length; j += 1) {
    redactSegments(segments[j], ctx, depth);
    redactParams(segments[j], ctx, depth);
  }
  const plain = cut !== undefined && depth < MAX_NESTING && !(isBaseBodyKey(key) || isParamName(key, ctx.names));
  // The nested URL is the value and the segments after it; matrix parameters after the value (;mode=1) are the outer path's.
  const matrix = cut ? rest[0].replace(/^[^;]*/, "") : "";
  const reading = [rest[0]?.slice(0, rest[0].length - matrix.length), ...rest.slice(1)].join("/");
  // An encoded scheme or slashes (https%3A then //u:V@h, %2F then /u:V@h, scheme-relative against a stand-in) are read decoded and written back as they were.
  const lead = /^(?:[A-Za-z][A-Za-z0-9+.-]*%3A|(?:%2F|%5C)+)/i.exec(reading)?.[0] ?? "";
  const text = percentDecode(lead) + reading.slice(lead.length);
  const nested = plain ? safe(() => new URL(text), undefined) ?? safe(() => new URL(text, DUMMY_BASE), undefined) : undefined;
  let kept = nested && (nested.username !== "" || nested.password !== "") ? withoutUserinfo(text, nested, ctx, depth) : undefined;
  kept &&= lead + kept.slice(lead.length - (reading.length - text.length));
  if (matrix !== "" && redactMatrix(matrix, ctx, depth) !== matrix) kept = undefined;
  else if (plain && (kept !== undefined || !userinfo)) {
    // The one nested-URL reading of a spanning value, decoded and by structure (known values are masked in place below; a scheme-relative one
    // under a stand-in scheme its output drops): its encoded output replaces the tail when it masks anything, and is final; else the path stays as written.
    const decoded = percentDecode(kept ?? reading);
    const text = urlText(decoded);
    const relative = /^[\\/]{2}/.test(text);
    const read = urlIn(relative ? `https:${text}` : decoded, nestedCtx(ctx, true), undefined, depth + 1).replace(relative ? /^https:/ : /^(?!)/, "");
    // Its host as urlIn compares one (without case, decoded, width-folded) whatever spells the slashes: masked in place, or cut whole when the reading changes more.
    const parsed = kept === undefined ? safe(() => new URL(relative ? `https:${text}` : text).hostname, "") : "";
    const host = parsed.length >= MIN_VALUE_LENGTH - 1 ? spanningHostAt(segments, keyed, eq + 1, rest[0].length - matrix.length, relative, (name) => !MARKERS.includes(name) && [parsed, percentDecode(parsed), name, percentDecode(name), percentDecode(name).normalize("NFKC")].some((item) => hostHasKnown(ctx, item))) : undefined;
    const unchanged = (value: string, c: Context): boolean => urlIn(/^[\\/]{2}/.test(urlText(value)) ? `https:${urlText(value)}` : value, c, undefined, depth + 1) === (/^[\\/]{2}/.test(urlText(value)) ? `https:${urlText(value)}` : value);
    // With outer matrix parameters (;next=https:;mode=1//h/x), masks are mapped onto the written tail, so each keeps its own segment.
    const flat = read !== (relative ? text : decoded) && matrix !== "" && kept === undefined && host === undefined ? inPlace(tail, ctx, (value, c) => unchanged(value.replace(/^([^;/]*);[^/]*/, "$1"), c), () => tail).split("/") : [];
    if (flat.length === rest.length && flat.join("/") !== tail) cut = void flat.forEach((part, j) => (segments[keyed + j] = j === 0 ? segments[keyed].slice(0, eq + 1) + part : part));
    // A known host is masked in place first; the path is then read again, so the reading's other masks are mapped as an unknown host's are.
    else if (read !== (relative ? text : decoded) && host !== undefined) return redactSegments(Object.assign([...segments], { [host[0]]: `${host[1]}${mask(ctx, undefined, [parsed])}${host[2]}` }).join("/"), ctx, depth, skip);
    else if (read !== (relative ? text : decoded)) kept = host === undefined ? inPlace(kept ?? reading, { ...ctx, hostRead: true }, unchanged, () => encodePiece(read, ctx)) : undefined;
    // A reading that changes nothing (custom:) never stops a later candidate (;other=%2F then //u:V@h); past 16 of them the cut stays (fail closed).
    else if (kept === undefined && host === undefined && skip < 16) return redactSegments(pathname, ctx, depth, skip + 1);
    else if (kept === undefined && host !== undefined) [cut, segments[host[0]]] = [undefined, `${host[1]}${mask(ctx, undefined, [parsed])}${host[2]}`];
  }
  if (kept !== undefined) {
    // With outer matrix parameters (;next=https:;mode=1//u:V@h/x), each of the kept URL's segments stays in its own segment.
    const parts = matrix !== "" ? kept.split("/") : [];
    const flat = parts.length === rest.length;
    segments[keyed] = `${redactMatrix(segments[keyed].slice(0, start), ctx, depth)}${segments[keyed].slice(start, eq + 1)}${flat ? parts[0] : kept}${matrix}`;
    if (flat) parts.forEach((part, j) => void (j > 0 && (segments[keyed + j] = part)));
    else segments.length = keyed + 1;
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
    }
    segments[keyed] = `${segments[keyed].slice(0, eq + 1)}${mask(ctx, key, () => [...pieces(), percentDecode(tail), tail])}`;
    segments.length = keyed + 1;
  } else {
    // A nested URL a pass already kept (;next=https://Host/x, its userinfo removed) has no cut on a later pass: its
    // host is still compared without case; the written port stays. Only a host the parser reads (https:/H) is one: x:/Name is a path.
    for (let i = 0; i + 1 < segments.length; i += 1) {
      const scheme = schemeStart(segments[i]);
      if (scheme < 0) continue;
      let h = i + 1;
      while (h < segments.length && segments[h] === "") h += 1;
      if (h >= segments.length) break;
      const parsed = safe(() => new URL([segments[i].slice(scheme), ...segments.slice(i + 1, h + 1)].join("/")).hostname, "");
      const port = /:\d*$/.exec(segments[h])?.[0] ?? "";
      const hostname = segments[h].slice(0, segments[h].length - port.length);
      // As written, decoded, and as the URL parser canonicalizes it (a fullwidth or percent-encoded host).
      const known = parsed !== "" && hostname.length >= MIN_VALUE_LENGTH - 1 && !MARKERS.includes(hostname) && [hostname, percentDecode(hostname), parsed].some((name) => hostHasKnown(ctx, name.toLowerCase()));
      if (known) segments[h] = `${mask(ctx, undefined, [hostname])}${port}`;
      i = h - 1;
    }
  }
  // Known values read as written and decoded across the segments (their union); a registry without spans masks the whole path.
  const pieces = segments.map((segment, i): [number, number, string] => [offsets[i], i + 1 < segments.length ? offsets[i + 1] - 1 : pathname.length, kept !== undefined && i === keyed ? segment : segmentRef(redactMatrix(segment, ctx, depth), ctx, depth)]);
  return maskDecoded(unite(pathname, ctx, pieces, false), spansIn(ctx));
}

/** A segment whose decoded text holds a query or fragment with a parameter (x%3Faccess_token%3DV), or is an encoded URL with an authority, is read as that reference too, whatever was decided before it. */
function segmentRef(segment: string, ctx: Context, depth: number): string {
  const decoded = percentDecode(segment);
  const mark = decoded.search(/[?#]/);
  const relative = decoded !== segment && /^[\\/]{2}/.test(urlText(decoded));
  // An authority as the parser reads one: any scheme then //, or a special scheme then any run of / and \ (https:H, https:/H), written or encoded.
  const authority = relative || /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]{2}|^(?:https?|wss?|ftp):(?![\\/]*$)/i.test(urlText(decoded));
  if ((mark < 0 || !decoded.includes("=", mark)) && !authority) return segment;
  if (depth >= MAX_NESTING) return (ctx.capture?.unparsed(), mask(ctx, undefined, [decoded, segment]));
  const reading = (text: string, c: Context): string => (relative ? urlIn(`https:${urlText(text)}`, c, undefined, depth + 1).replace(/^https:/, "") : redactRef(text, c, depth + 1));
  const read = reading(decoded, nestedCtx(ctx));
  return read === (relative ? urlText(decoded) : decoded) ? segment : inPlace(segment, ctx, (text, c) => reading(text, c) === (relative ? urlText(text) : text), () => encodePiece(read, ctx));
}

/**
 * A nested URL's written text with only its userinfo removed (its pieces captured as urlIn's are), so the outer path
 * keeps the host's casing and an explicit port; its path is read as a path's segments. Undefined (the caller cuts and
 * masks the whole tail) when the written authority does not give the parser's host.
 */
function withoutUserinfo(tail: string, nested: URL, ctx: Context, depth: number): string | undefined {
  const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?[\\/]*/.exec(tail)?.[0].length ?? 0;
  let end = authority;
  while (end < tail.length && !"/\\?#".includes(tail[end])) end += 1;
  const at = Math.max(tail.lastIndexOf("@", end - 1), authority - 1);
  const written = `${tail.slice(0, authority)}${tail.slice(at + 1)}`;
  // Without a written @, only a URL the parser gives no userinfo is kept (its known host masked, its path read).
  if ((at < authority && `${nested.username}${nested.password}` !== "") || safe(() => new URL(written, nested.href).host, undefined) !== nested.host) return undefined;
  const userinfo = tail.slice(authority, at);
  const colon = userinfo.indexOf(":");
  const [user, password] = colon < 0 ? [userinfo, ""] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
  // As written, decoded, and in the parser's spellings (test%2dfoo:bar is test%2dfoo%3Abar to it).
  const parsed = [nested.password, percentDecode(nested.password), nested.username, percentDecode(nested.username)];
  ctx.capture?.found(undefined, [percentDecode(password), password, percentDecode(user), user, ...percentDecode(password).split("=").slice(1), ...parsed]);
  // A known value in the parsed host (compared without case, as urlIn does) replaces the host; the written port stays.
  const host = tail.slice(at + 1, end);
  const own = host.replace(/:\d*$/, "");
  const known = nested.hostname.length >= MIN_VALUE_LENGTH - 1 && [nested.hostname, percentDecode(nested.hostname), own, percentDecode(own).normalize("NFKC")].some((name) => hostHasKnown(ctx, name));
  const kept = known ? `${mask(ctx, undefined, [nested.hostname])}${/:\d*$/.exec(host)?.[0] ?? ""}` : host;
  return `${tail.slice(0, authority)}${kept}${redactSegments(tail.slice(end), ctx, depth + 1)}`;
}

/**
 * A query or fragment: read as a URL first when it is one (absolute or scheme-relative, = in its password), then as a
 * parameter list of what that reading left (the union of both readings; with capture, of the original too), so an =
 * in its userinfo never splits it before the URL reading. Any other component is a parameter list.
 */
function redactComponent(raw: string, ctx: Context, depth: number, united = false): string {
  const kind = nestedKind(raw);
  if (kind !== "url" && kind !== "both") return redactParams(raw, ctx, depth);
  if (depth >= MAX_NESTING) {
    ctx.capture?.unparsed();
    return mask(ctx, undefined, [raw]);
  }
  if (ctx.capture) redactParams(raw, recordOnly(ctx), depth, true);
  const out = redactParams(redactRef(raw, ctx, depth + 1), recordOnly(ctx), depth, true);
  // As redactPiece: the whole component's known values (?test-prefix:V&r=1) are masked before a reading with the live registry cuts them.
  if (united || out === raw || decodedSpans(raw, spansIn(ctx), true).length === 0) return out;
  const outer = masksOf(raw, ctx, (c) => redactComponent(raw, c, depth, true), spansIn(ctx), true);
  return outer === raw ? out : redactComponent(outer, { ...ctx, capture: undefined }, depth, true);
}

/** Whether a host holds a known value (the run's, in a nested reading); this module's registry compares without case, as hosts are. */
function hostHasKnown(ctx: Context, host: string): boolean {
  const registry = ctx.hosts ?? ctx.registry;
  return registry instanceof Registry ? registry.inHost(host) : registry.scrub(host) !== host;
}

/** @internal Shared with report-redaction.ts. Userinfo, credential parameters and known values (as written or decoded) in any component. */
export function urlIn(ref: string, ctx: Context, base: string | undefined, depth = 0, united = depth > 0): string {
  // A marker this module emits passes through every later pass unchanged.
  if (MARKERS.includes(ref)) return ref;
  const whole = united ? undefined : wholeRef(ref, ctx, (text, c) => urlIn(text, c, base, depth, true));
  if (whole !== undefined) return whole;
  const hostRead = ctx.hostRead === true;
  ctx = hostRead ? { ...ctx, hostRead: undefined } : ctx;
  // A base an earlier pass masked (https://[REDACTED]/x) resolves nothing but its scheme: a reference is read against
  // a stand-in of that scheme (a relative one was sanitized against the raw base in that pass and stays relative).
  if (base !== undefined && !safe(() => new URL(base), undefined)) {
    const scheme = schemeOf(base);
    return redactRef(ref, ctx, depth, scheme !== undefined && SPECIAL_SCHEMES.has(scheme) ? `${scheme}//${STAND_IN_HOST}/` : undefined);
  }
  const url = safe(() => (base === undefined ? new URL(ref) : new URL(ref, base)), undefined);
  if (!url) {
    // A host this function already replaced (https://[REDACTED]:8443/x, https:/[REDACTED]/x): the rest of the URL is read with a placeholder host.
    const marked = /^([A-Za-z][A-Za-z0-9+.-]*:)([\\/]*)\[REDACTED\](?=[:/?#\\]|$)/.exec(ref);
    if (marked) {
      const placeholder = `${marked[1].toLowerCase()}//redaction.invalid`;
      const inner = urlIn(placeholder + ref.slice(marked[0].length), ctx, undefined, depth);
      // The input's own marker is written back, not a new one over input.
      if (inner.startsWith(placeholder)) return `${marked[1].toLowerCase()}${marked[2]}${REDACTED}${inner.slice(placeholder.length)}`;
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
  // The host as written too, decoded and width-folded: the parser's Punycode (xn--) form would expose a registered label.
  const written = url.hostname === "" ? "" : writtenHost(ref);
  const hosts = [url.hostname, percentDecode(url.hostname), written, percentDecode(written), percentDecode(written).normalize("NFKC")];
  if (!hostRead && url.hostname.length >= MIN_VALUE_LENGTH - 1 && hosts.some((host) => host.length >= MIN_VALUE_LENGTH - 1 && hostHasKnown(ctx, host))) {
    return ctx.registry.scrub(`${url.protocol}//${mask(ctx, undefined, [url.hostname])}${url.port ? `:${url.port}` : ""}${url.pathname}${suffixOf(url)}`);
  }
  return ctx.registry.scrub(changed ? href : ref);
}

/**
 * A reference in work and output linear in it: a relative one is read against the base's scheme and kept relative
 * (as the base runner emitted Location); without a base it is read on its own and fails closed.
 */
function refIn(ref: string, ctx: Context, short: string | undefined): string {
  return short === undefined ? (ctx.capture ? redactRef(ref, ctx, 0) : urlIn(ref, ctx, undefined)) : redactRef(ref, ctx, 0, short);
}

/**
 * A reference read exactly as the parser resolves it against base (a nested one, which has none, against a stand-in
 * of its own special scheme too, so https:/token=V is a path): an absolute one is redacted whole; a relative one is
 * emitted as its own text with only the masked spans replaced (relativeIn), so it resolves to the original target.
 */
function redactRef(ref: string, ctx: Context, depth: number, base?: string, united = depth > 0): string {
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
  const whole = united ? undefined : wholeRef(ref, ctx, (text, c) => redactRef(text, c, depth, base, true));
  if (whole !== undefined) return whole;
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
  // The parser reads a backslash as a slash in a special scheme's path. A known value only the written path holds (test-left\\test-right) is masked
  // on it first; a path the passes leave unchanged is emitted as written (..\\cb keeps its backslash).
  const normal = (text: string): string => (special ? text.replace(/\\/g, "/") : text);
  const known = (text: string): string => maskDecoded(text, spansIn(ctx));
  const pre = normal(written) !== written && normal(known(written)) !== known(normal(written)) ? known(written) : written;
  const path = normal(pre);
  let out = path === "" ? "" : redactSegments(path, ctx, depth);
  // A cut a later .. removes (/token=V/../../safe) would change the target: the dot-resolved path is emitted instead.
  if (out !== path && DOT_SEGMENT.test(path)) out = redactSegments(resolveDots(path), ctx, depth);
  // A first segment with a colon would read as a scheme: ./ keeps it a path.
  if (out !== path && /^[^/?#]*:/.test(out)) out = `./${out}`;
  if (out === path) out = pre;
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
  return emitted === rest ? undefined : emitted;
}

/**
 * Removes userinfo and credential query and fragment parameters from a URL,
 * resolved against base by the WHATWG parser. A URL with nothing to redact is
 * returned as written; otherwise the serialized absolute URL is returned.
 */
export function redactUrl(ref: string, options: RedactionOptions & { base?: string } = {}): string {
  return urlIn(ref, contextOf(options), options.base);
}

function asHeaders(headers: unknown): Array<[string, string]> {
  return readHeaderMap(headers).headers;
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

/**
 * Redacts a parsed JSON value: credential members, value members of credential name/value objects, and text
 * leaves. The output is plain data: functions (a toJSON hook) and symbols are dropped and a bigint becomes a string.
 * With a capture, a masked member's value is reported under its credential name, and a masked container is still
 * walked (into a discarded copy, past the depth cap too) so each leaf in it is reported under that name.
 */
/** @internal Shared with report-redaction.ts. */
export function walkJson(root: unknown, ctx: Context): unknown {
  const leaf = (value: unknown, key?: string): unknown => {
    ctx.capture?.leaf?.(value);
    if (key !== undefined) ctx.capture?.found(key, [value], "nested");
    if (typeof value === "string") return redactTextIn(value, ctx);
    if ((typeof value === "number" || typeof value === "bigint") && ctx.registry.has(value)) return mask(ctx, undefined, [value]);
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    return typeof value === "bigint" ? String(value) : value;
  };
  if (root === null || typeof root !== "object") return leaf(root);
  const output: unknown = Array.isArray(root) ? [] : {};
  const seen = new Set<object>([root]);
  // The owners each object was walked under (capture only), apart from seen, which de-duplicates the output: a weak owner
  // (an unconfigured code) never stops a later, stronger one (client_secret) from walking it. Bounded in total by the node cap.
  const ownedBy = new Map<object, Set<string>>();
  let ownedCount = 0;
  // Owners are told apart by the capture gate's policy (classified once per owner string), so each object is walked at most a few times.
  const policies = new Map<string, string>();
  const policy = (owner: string): string => policies.get(owner) ?? policies.set(owner, capturePolicy(owner, ctx.names)).get(owner)!;
  const owns = (value: object, owner: string): boolean => ownedBy.get(value)?.has(policy(owner)) ?? false;
  const own = (value: object, owner: string): void => void (ownedBy.set(value, (ownedBy.get(value) ?? new Set<string>()).add(policy(owner))), (ownedCount += 1));
  const pending: Array<{ source: object; target: unknown; depth: number; key?: string }> = [{ source: root, target: output, depth: 1 }];
  while (pending.length > 0) {
    const { source, target, depth, key: inherited } = pending.pop()!;
    const isArray = Array.isArray(source);
    const aliases: string[] = [];
    const named = isArray ? undefined : credentialNameOf(source as Record<string, unknown>, ctx.names, aliases);
    const container = isArray ? isCredentialPair(source as unknown[], ctx.names) : named !== undefined;
    const entries: Array<[string | number, unknown]> = isArray ? [...(source as unknown[]).entries()] : Object.entries(source);
    for (const [key, value] of entries) {
      let next: unknown;
      const credential = isArray ? container && key === 1 : isCredentialMember(key as string, container, ctx.names);
      // The name a value is reported under: its member's own credential name, a name/value object's or pair's name, or an enclosing masked member's.
      const owner = credential ? (isArray ? ((source as unknown[])[0] as string) : isParamName(key as string, ctx.names, true) ? (key as string) : named) : inherited;
      const object = value !== null && typeof value === "object";
      // A masked container's owner covers every leaf whatever weaker name a descendant carries ({"access_token":{"code":V}}): reported under both.
      const outer = ctx.capture && credential && inherited !== undefined && policy(inherited) !== policy(owner!) ? inherited : undefined;
      if (outer !== undefined && !object) ctx.capture!.found(outer, [value], "nested");
      if (outer !== undefined && object && !owns(value, outer)) void (ownedCount >= MAX_JSON_NODES ? ctx.capture!.unparsed() : (own(value, outer), pending.push({ source: value, target: Array.isArray(value) ? [] : {}, depth: depth + 1, key: outer })));
      if (credential && (!object || !ctx.capture)) {
        // A configured name (X-Credential-Count) is a credential before the count rule, as collectable reads it.
        next = isCount(String(key), value) && !ctx.names.has(String(key).trim().toLowerCase()) && !ctx.registry.has(value) ? value : mask(ctx, owner, [value], "member");
        // A pair is captured under each of its aliases ({"name":"state","param":"code"} in a code exchange), whatever their order.
        if (owner === named && !isArray) aliases.forEach((alias) => alias !== owner && next !== value && ctx.capture?.found(alias, [value], "member"));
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
      // Each alias of a pair owns an object or array value as the first does ({"name":"state","param":"code","value":{...}}).
      for (const alias of object && ctx.capture && owner === named && !isArray ? aliases : []) if (alias !== owner && !owns(value as object, alias)) void (ownedCount >= MAX_JSON_NODES ? ctx.capture!.unparsed() : (own(value as object, alias), pending.push({ source: value as object, target: Array.isArray(value) ? [] : {}, depth: depth + 1, key: alias })));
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
  let parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
  // A number is compared by its written spelling and the integer it denotes (a 21-digit one parses rounded), and a known one is masked as a JSON value.
  const numbers = parsed ? body.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => (token[0] !== '"' && numberForms(token).some((form) => ctx.registry.has(form)) ? JSON.stringify(mask(ctx, undefined, [token])) : token)) : body;
  if (numbers !== body) parsed = { value: JSON.parse(numbers) as unknown };
  if (parsed) {
    // Members the parser drops are on the wire: each is walked as a kept one, and what that masks ({"name":"access_token","value":V,"name":"x"})
    // is masked as a JSON value wherever the output holds it; a value the registry cannot hold (abc, https:), or a scan past its bound, withholds the body.
    const [scan, local] = [dropScan(body, ctx.names), new Registry()];
    let refused = scan.incomplete;
    const found = (values: readonly unknown[]): void => values.forEach((value) => void (local.add(value), (refused ||= !local.has(value))));
    for (const member of scan.dropped) walkJson(member, { ...ctx, capture: { found: (_key, values) => found(values), unparsed: () => void (refused = true) } });
    const scrubbed = (_key: string, value: unknown): unknown =>
      typeof value === "string" ? local.scrub(value) : local.has(value) ? mask(ctx, undefined, [value]) : value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [local.scrub(key), item])) : value;
    const out = refused ? undefined : JSON.stringify(walkJson(parsed.value, ctx), scan.dropped.length > 0 ? scrubbed : undefined, 2);
    return out ?? mask(ctx, undefined, [body]);
  }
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
export function redactTextIn(text: string, ctx: Context, depth = 0): string {
  if (text.length === 0) return text;
  // Every value the base rule masks is captured as the input has it, whichever pass masks it (token=[REDACTED]V too).
  if (ctx.capture) baseKeywordRule(text, ctx);
  const own = ctx.registry instanceof Registry ? ctx.registry : undefined;
  const masked = (value: string, ranges: Array<[number, number]>): string =>
    applyEdits(value, mergeSpans(ranges).map(([start, end]) => [start, end, mask(ctx, undefined, () => [value.slice(start, end)], "text")]));
  const plain = (value: string, before = value.length, urls: UrlRange[] = [], elements: UrlRange[] = []): Array<[number, number]> =>
    mergeSpans([...(own?.spans(value) ?? []), ...keywordSpans(value, ctx.names, urls, elements).filter(([start]) => start < before)]);
  const tokens = urlTokenEdits(text, ctx);
  const known = own?.spans(text) ?? [];
  const [elements, closeTags]: [UrlRange[], number[]] = [[], []];
  const spans = plain(text, text.length, tokens.map(([start, end]) => [start, end]), elements);
  const [kept, pieces]: Array<Array<[number, number]>> = [[], []];
  const edits: Array<[number, number, string]> = [];
  let k = 0;
  let r = 0;
  let covered = 0;
  let e = 0;
  for (const [start, end, replacement] of tokens) {
    while (k < spans.length && spans[k][1] <= start) kept.push(spans[k++]);
    // An element in the token takes precedence (its spans mask it). A token starting inside one is masked to its attribute's quote, the tag's > or the
    // close tag; one running into a start tag, to its < (fail closed). Its text between and after elements is standalone text (nested once, then masked).
    while (e < elements.length && elements[e][0] < start) e += 1;
    const inside = e > 0 && elements[e - 1][1] > start;
    if (inside || (e < elements.length && elements[e][0] < end)) {
      let from = start;
      if (inside) {
        const bound = Math.min(end, Math.max(start, (closeTags[e - 1] ??= Math.max(elements[e - 1][0], text.lastIndexOf("<", elements[e - 1][1] - 1)))));
        const stop = text.slice(start, bound).indexOf(text[start - 1] === '"' || text[start - 1] === "'" ? text[start - 1] : ">");
        kept.push([start, stop < 0 ? bound : start + stop]);
        from = Math.min(end, elements[e - 1][1]);
      }
      for (; from < end; e += 1) {
        const to = e < elements.length && elements[e][0] < end ? Math.max(from, text.lastIndexOf("<", elements[e][0])) : end;
        if (from === start || (depth > 0 && to > from)) kept.push([from, to]);
        else if (to > from) pieces.push([from, to]);
        if (to === end) break;
        from = Math.min(end, Math.max(to, elements[e][1]));
      }
      continue;
    }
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
  // A span inside a piece is masked in it before its standalone reading (the part of one crossing its edge, on each side).
  const [rest, local] = partitionSpans(mergeSpans(kept), pieces);
  pieces.forEach(([from, to], q) => edits.push([from, to, redactTextIn(masked(text.slice(from, to), local[q]), ctx, depth + 1)]));
  const marked = rest.map(([start, end]): [number, number, string] => [start, end, mask(ctx, undefined, () => [text.slice(start, end)], "text")]);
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

/** Pass 3: URL tokens (urlTokens) and their redacted forms. */
function urlTokenEdits(text: string, ctx: Context): Array<[number, number, string]> {
  return urlTokens(text).map(({ start, end, schemeLess, cut }): [number, number, string] => {
    if (cut !== undefined) return [start, end, text.slice(start, cut) + mask(ctx, undefined, () => [text.slice(cut, end)])];
    const token = text.slice(start, end);
    const replacement = urlIn(token, ctx, schemeLess ? DUMMY_BASE : undefined);
    return [start, end, schemeLess && replacement !== token && replacement.startsWith("https:") ? replacement.slice("https:".length) : replacement];
  });
}
