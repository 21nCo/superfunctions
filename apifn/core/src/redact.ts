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
/** Most slots one walkJson reads: a container's shape is read once and reserved before its admitted slots are read; one past the budget is withheld (capture incomplete). */
const MAX_JSON_MEMBERS = 1_000_000;
export const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;
/** Shortest value the registry collects; shorter ones are redacted only by key. */
const MIN_VALUE_LENGTH = 4;
/** Longest value the registry collects (64 KiB). */
const MAX_VALUE_LENGTH = 65_536;
/** A count's spellings the registry would match: as written, trimmed (" 123 "), and the integer it denotes. */
const countSpellings = (value: unknown): string[] => ((text) => [String(value), text, ...(/^\d+$/.test(text) ? numberForms(text) : [])])(String(value).trim());

import { redactCookie } from "./redact-cookie.js";
import { buildAutomaton, spansOf, type Automaton } from "./redact-automaton.js";
import { urlTokens } from "./redact-scan.js";
import { readHeaderMap } from "./header-map.js";
import { splitParams, urlText, schemeOf, BARE_SCHEME, SPECIAL_SCHEMES, isRelativeRef, derivePieces, dropScan, keyedCuts, shortPieces, safe, nestedKind, isRootedUrl, suffixOf,
  isFormBody, schemeStart, respelledNumbers, finalUrl, headerValue, setMember, memberName, slotBudget, entriesOf, type Shape, numberForms, basicPasswords, baseOf, STAND_IN_HOST, STAND_IN_BASE as DUMMY_BASE } from "./redact-syntax.js";
export { finalUrl, headerValue } from "./redact-syntax.js";
import { MARKERS, REPEATED, TOO_DEEP, TOO_LARGE, WITHHELD, View, applyEdits, applySpans, blankMarkers, keywordSpans, mergeSpans, outsideTagLabels, partitionSpans, partsOf, withoutMarkers, type UrlRange } from "./redact-text.js";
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
  /** A masked auth token's label, which remains visible in text output. */
  auth?(scheme: string, token: string): void;
  /** The value after a recognized text credential key and separator. */
  explicit?(key: string, value: string): void;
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
  capture?: Capture; /** The text pass's own edits over exactly this text, in its coordinates (redactBodyIn's both readings). */ edits?: { text: string; out: Array<[number, number, string]> };
  captureEmittedTextOnly?: true;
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
   * The values in log-structured automata: a value added since the last scan waits in pending, and a scan merges it
   * with each newer level at most twice its merged size, so every level is more than twice the next newer one: a scan
   * runs O(log n) automata and each value is rebuilt O(log n) times, whatever the batch sizes and interleaving.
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
    this.spaced ||= text.includes(" ");
    // A bare scheme (https:) is URL syntax: scrubbing it would remove every URL's scheme, so it is never a value.
    if (BARE_SCHEME.test(text)) return;
    const encoded = safe(() => encodeURIComponent(text), text);
    // A host-like value outside ASCII is also spelled as the parser serializes it in a host (Punycode, xn--).
    const host = /[^\x00-\x7f]/.test(text) && !/[\s/\\?#@:%[\]]/.test(text) ? safe(() => new URL(`https://${text}/`).hostname, "") : "";
    for (const form of [text, JSON.stringify(text).slice(1, -1), encoded, encoded.replace(/%20/g, "+"), ...(host.includes("xn--") ? [host] : [])]) {
      const bounded = text.length < MIN_VALUE_LENGTH || form.length < 8 || /^\d+$/.test(form) || typeof value !== "string";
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

  get incomplete(): boolean { return this.incompleteSeen; }

  private retainExact(value: string): void {
    if (value === "" || MARKERS.includes(value)) return;
    this.add(value, 1);
    this.incompleteSeen ||= !this.has(value);
  }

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
  collecting(oauth?: ExchangeScope, exchange = false): Context & { capture: Capture } {
    const named = (piece: string, name?: string): boolean => name === undefined || !isParamName(name, this.names) || collectableParam(name, piece, this.names);
    const opaque = (piece: string, name?: string): boolean => isOpaqueValue(piece) && named(piece, name);
    return {
      names: this.names,
      registry: (EMPTY ??= new Registry()),
      capture: {
        auth: (scheme, token) => {
          if (token.length > MAX_VALUE_LENGTH) { this.incompleteSeen = true; return; }
          const passwords = scheme.toLowerCase() === "basic" ? basicPasswords(token) : [];
          // A punctuated prose word can pass the scanner's mask rule without carrying an auth token.
          if (passwords.length || !/^[a-z]+(?:-[a-z]+)*\.?$|^[A-Z]+(?:-[A-Z]+)*\.?$/.test(token)) this.retainExact(token);
          for (const password of passwords) this.retainExact(password);
        },
        explicit: (key, raw) => {
          if (!isStrongName(key, this.names)) return;
          const value = raw.trim();
          const unquoted = /^"([^"\r\n]*)"$|^'([^'\r\n]*)'$/.exec(value);
          this.retainExact(percentDecode(unquoted ? (unquoted[1] ?? unquoted[2]) : value));
        },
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
    // Per collection: one a caller's getter starts inside another keeps the outer one's state, restored after it.
    const outer = this.incompleteSeen;
    this.incompleteSeen = false;
    try {
      work();
    } catch {
      this.incompleteSeen = true;
    }
    const incomplete = this.incompleteSeen;
    this.incompleteSeen = outer;
    if (incomplete) {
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
      redactHeaderMap(headers, this.collecting(), url, this); // no url: an unknown base, both scheme readings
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
      redactHeaderMap(headers, this.collecting(), finalUrl(url, redirects), this);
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
    else if (body !== null && typeof body === "object") {
      // The walk delays its error until all admitted neighbors are read. Still settle captures waiting on the grant.
      try { walkJson(body, this.collecting(oauth)); } catch { this.incompleteSeen = true; }
    }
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
      while (this.levels.length > 0 && this.levels[this.levels.length - 1].values.size <= 2 * values.size) {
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
    if (this.values.size === 0 || host.length === 0) return false;
    const lower = host.toLowerCase();
    return this.automata().some((level) => {
      // Spellings that fold together (1E-10 as text, 1e-10 as a number) stay unbounded if any of them is.
      level.lower ??= buildAutomaton([...level.values].reduce((folded, [value, bounded]) => folded.set(value.toLowerCase(), (folded.get(value.toLowerCase()) ?? true) && bounded), new Map<string, boolean>()));
      return spansOf(lower, level.lower).length > 0;
    });
  }

  /**
   * The merged [start, end) ranges of known values in text and in its percent-decoded views (any escape, either hex case;
   * form-decoded too when a value holds a space), mapped back to where they are written: every carrier, whatever its shape.
   */
  spans(text: string): Array<[number, number]> {
    if (this.values.size === 0 || text.length === 0) return [];
    const found = [...this.matches(text)];
    for (const form of [...(/%[0-9a-f]{2}/i.test(text) ? [false] : []), ...(this.spaced && text.includes("+") ? [true] : [])]) {
      const view = View.of(text).decode(form);
      if (view.text !== text) for (const [start, end] of this.matches(view.text)) found.push(view.span(start, end));
    }
    return withoutMarkers(text, mergeSpans(found));
  }

  /** Whether a known value holds a space (its form-encoded echo spells it +). */
  private spaced = false;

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
/** Most nested readings of path candidates per top-level reference; past it, each further candidate's range is masked (fail closed). */
const MAX_READINGS = 64;
/**
 * A collecting context for the list reading of a value the URL reading parsed whole: it records values only, and a
 * piece of it that does not parse on its own (the scheme and user before an = in the password) does not make the source incomplete.
 */
const recordOnly = (ctx: Context): Context => (ctx.capture ? { ...ctx, capture: { found: ctx.capture.found, unparsed: () => undefined } } : ctx);
const isDot = (segment: string): boolean => /^(?:\.|%2e){1,2}$/i.test(segment);

/**
 * One top-level reference's mask ledger. Readers append edits in its written offsets (a marker, or "" for userinfo) and
 * never return text for another reader to parse; every view a reader derives (decoded, joined, a backslash read as a
 * slash, dot segments resolved) has its known values matched here and mapped back. Candidates are read once each
 * (read, by written offset) within one bound (budget); host: the reference's own known host (a placeholder when serialized);
 * paths and marks: the written path ranges and the reference's own ? and #, which a mask keeps (and a path's dot segments), so a target keeps its segments.
 */
interface Ledger { ctx: Context; edits: Edit[]; read: Set<number>; budget: { left: number }; host?: Edit; paths: Array<[number, number, boolean]>; marks: number[] }
/** [start, end, marker or "", masked whole: a cut tail, one value however many segments it covers]. */
type Edit = [number, number, string, boolean?];

const ledgerOf = (ctx: Context): Ledger => ({ ctx, edits: [], read: new Set(), budget: { left: MAX_READINGS }, paths: [], marks: [] });
/** Masks [start, end) of a view where it is written; text: the marker mask() returned (and reported; quiet: nothing to report), or "" for userinfo. */
const put = (l: Ledger, view: View, start: number, end: number, text: string, whole = false): void => void (end > start && l.edits.push([...view.span(start, end), text, whole]));
const quiet = (ctx: Context): string => mask({ ...ctx, capture: undefined }, undefined, []);
/** Known values in a view, masked where they are written (the registry already holds them: nothing is captured). */
function known(l: Ledger, view: View): View {
  for (const [start, end] of knownSpans(l.ctx.registry, view.text)) put(l, view, start, end, quiet(l.ctx));
  return view;
}
const knownSpans = (registry: CredentialRegistry, text: string): Array<[number, number]> =>
  registry instanceof Registry ? registry.spans(text) : registry.scrub(text) === text ? [] : [[0, text.length]];
/** A view percent- or form-decoded, its known values matched (a nested value decodes again: next=https%3A%2F%2Fh%2Fx%3Ftoken%3Dtest%252Dvalue). */
const decodedIn = (l: Ledger, view: View, form = false): View => ((out) => (out === view ? view : known(l, out)))(view.decode(form));

/**
 * A parameter value (or a part without =): a URL or parameter list nested in it (up to MAX_NESTING levels), read in place;
 * known values are the ledger's, so a known value never hides the syntax the structured pass needs.
 */
function redactPiece(view: View, l: Ledger, depth: number): void {
  const { ctx } = l;
  const written = view.text;
  if (written === "" || written === REDACTED) return;
  const decoded = decodedIn(l, view, true);
  const kind = nestedKind(decoded.text);
  if (kind) {
    if (depth >= MAX_NESTING) {
      // Past the cap the value is masked whole; what it nests is not read, so derived diagnostics are withheld.
      ctx.capture?.unparsed();
      return put(l, view, 0, written.length, mask(ctx, undefined, [decoded.text, written]));
    }
    if (kind === "params") redactParams(decoded, l, depth + 1);
    else redactRef(decoded, l, depth + 1);
    // The union: the list reading of the value too; the URL reading read the whole value (and marks what it cannot read).
    if (kind === "both") redactParams(decoded, { ...l, ctx: recordOnly(ctx) }, depth + 1, true);
  }
}

/**
 * Redacts parameters split on & only, keys decoded as URLSearchParams decodes them (a malformed escape stays
 * literal). A part without =, a part that is an absolute or scheme-relative URL (unless split: a URL reading read it)
 * and every other key's value go through redactPiece (next=/cb?code=V, a fragment URL with userinfo).
 */
function redactParams(raw: View, l: Ledger, depth = 0, split = false): void {
  const { ctx } = l;
  for (const piece of partsOf(raw, "&")) {
    const part = piece.text;
    const eq = part.indexOf("=");
    if (eq < 0 || (!split && isRootedUrl(formDecode(part)))) {
      redactPiece(piece, l, depth);
      continue;
    }
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    // A key is a piece too: a URL with userinfo in it (a fragment URL before ?code=1) loses the userinfo whatever the value.
    const name = formDecode(key);
    ctx.capture?.leaf?.(formDecode(value));
    redactPiece(piece.slice(0, eq), l, depth);
    // A key the base runner's body rule masked (passcode, totp) is masked in every position, URLs included.
    const credential = value !== "" && value !== REDACTED && (isParamName(name, ctx.names) || isBaseBodyKey(name));
    // A URL or list nested in a credential's value (access_token=/cb?client_secret=V): its own leaves are recorded too.
    if (!credential || ctx.capture) redactPiece(piece.slice(eq + 1), l, depth);
    if (credential) put(l, piece, eq + 1, part.length, mask(ctx, name, () => [formDecode(value), value]));
  }
}

/**
 * A key=value part of a path (a matrix parameter or an opaque path's part): a credential-named or base body key
 * (;passcode=V) loses its value, and any other value gets a query value's nested readings (a URL or list in it,
 * depth-bounded); with capture, a credential value's nested values are recorded too.
 */
function redactPathParam(view: View, l: Ledger, depth: number, decode: (text: string) => string): void {
  const { ctx } = l;
  const part = view.text;
  const eq = part.indexOf("=");
  const value = part.slice(eq + 1);
  if (value === "" || value === REDACTED) return;
  const key = eq > 0 ? decode(part.slice(0, eq)) : "";
  // A part with no key or an empty key that holds an absolute URL (;<encoded URL>, ;=<encoded URL>) gets a value's
  // nested readings; other keyless text (an opaque path's \\user@host, which its parser reads as a path) stays.
  if (eq <= 0 && !schemeOf(formDecode(value))) return;
  const credential = eq > 0 && (isParamName(key, ctx.names) || isBaseBodyKey(key));
  if (!credential || ctx.capture) redactPiece(view.slice(eq + 1), l, depth);
  if (credential) put(l, view, eq + 1, part.length, mask(ctx, key, () => [decode(value), value]));
}

/** Path matrix parameters (/x;jsessionid=V), each read as a path key=value part. */
function redactMatrix(segment: View, l: Ledger, depth: number): void {
  if (!segment.text.includes(";") && !segment.text.includes("=")) return;
  partsOf(segment, ";").forEach((part, k) => (k > 0 || part.text.includes("=")) && redactPathParam(part, l, depth, percentDecode));
}

/**
 * The parts of an opaque path (mailto:token=V&x=1), each read as a path key=value part and masked to the next &;
 * with capture, the parts split on ; too are recorded (urn:x:token=V;client_secret=V2), so each value is captured on its own.
 */
function redactOpaquePath(path: View, l: Ledger, depth: number): void {
  if (l.ctx.capture) for (const part of partsOf(path, "&;")) redactPathParam(part, { ...l, ctx: recordOnly(l.ctx) }, depth, formDecode);
  for (const part of partsOf(path, "&")) redactPathParam(part, l, depth, formDecode);
}

/**
 * A hierarchical path's segments redacted: a keyed segment (/x/token=V, as the base's token= rule withheld it) loses
 * its value and the rest of the path up to a dot segment (each segment masked on its own), since the value may contain a slash; matrix parameters are split first, so
 * app;jsessionid=V;version=2 is matrix, not a keyed segment. Every keyed head or matrix value that starts a URL spanning
 * segments (next=https:, ;a=%2F then //u:V@h) is read once, whatever any other one's reading found. Then each segment's
 * matrix parameters, a segment that holds a reference (x%3Faccess_token%3DV), and a known host after a scheme.
 */
function redactSegments(pathname: View, l: Ledger, depth: number): void {
  const { ctx } = l;
  const views = partsOf(pathname, "/");
  const segments = views.map((segment) => segment.text);
  const offsets = segments.map(((at) => (segment: string) => (at += segment.length + 1) - segment.length - 1)(0));
  const [cut, seen, tails, authority] = [new Set<number>(), new Set<string>(), new Set<number>(), [] as number[]];
  // From each segment, the first that is not only slashes (a nested URL's authority), or the last: one pass from the end.
  for (let k = segments.length - 1; k >= 0; k -= 1) authority[k] = k + 1 < segments.length && /^[\\/]*$/.test(percentDecode(segments[k])) ? authority[k + 1] : k;
  let cutTo = -1;
  for (const [keyed, start, eq, userinfo] of keyedCuts(segments, ctx.names)) {
    const key = percentDecode(segments[keyed].slice(start, eq));
    const at = offsets[keyed] + eq + 1;
    const close = segments[keyed].indexOf(";", eq + 1);
    const own = segments[keyed].slice(eq + 1, close < 0 ? undefined : close);
    const credential = key !== "" && (isBaseBodyKey(key) || isParamName(key, ctx.names));
    // A URL under a key that names no credential: its scheme and authority, the value (its segment's later matrix parameters
    // are the outer path's) and the segments after it through the first that is not only slashes; its path is this one's.
    if (!credential && seen.has(`${keyed}:${own}`)) continue;
    seen.add(`${keyed}:${own}`);
    const h = credential ? keyed : authority[keyed + 1];
    const [tailAt, tailEnd] = [offsets[keyed] + segments[keyed].length, h < segments.length ? offsets[h] + segments[h].length : pathname.text.length];
    // Each is read once, and its bound is decided before any view work: past it, the value and the tail it shares with
    // its segment's other values (once) are masked, failing closed, so work stays linear in the path.
    if (!credential) {
      if (l.read.has(pathname.at(at))) continue;
      l.read.add(pathname.at(at));
      if (depth >= MAX_NESTING || --l.budget.left < 0) {
        ctx.capture?.unparsed();
        if (!tails.has(tailAt)) void (tails.add(tailAt), put(l, pathname, tailAt, tailEnd, quiet(ctx)));
        put(l, pathname, at, at + own.length, quiet(ctx));
        continue;
      }
    }
    const head = credential ? pathname : View.join([pathname.slice(at, at + own.length), pathname.slice(tailAt, tailEnd)]);
    const text = credential ? head : decodedIn(l, head).clean();
    const nested = !credential && /^[\\/]{2}/.test(text.text) ? View.join([View.stub("https:", text.at(0)), text]) : text;
    // One the parser reads with userinfo only once decoded (or only as written: u%2FV%40o) is cut whole, the value may hold a slash.
    const parsed = credential || !userinfo ? undefined : safe(() => new URL(nested.text), undefined);
    if (credential || (userinfo && !parsed?.username && !parsed?.password)) {
      if (start === 0) cut.add(keyed);
      // A cut inside an earlier one's tail records its own value only (its tail is the earlier cut's, decoded once); the tail ends at a dot segment.
      if (at < cutTo) {
        mask(ctx, key, () => [percentDecode(own), own]);
        continue;
      }
      const pieces = [percentDecode(own), own, percentDecode(segments[keyed].slice(eq + 1)), segments[keyed].slice(eq + 1)];
      let end = keyed + 1;
      while (end < segments.length && !isDot(segments[end])) end += 1;
      const tail = pathname.slice(at, (cutTo = end < segments.length ? offsets[end] - 1 : pathname.text.length));
      // What the cut removes is masked and captured whole (its pieces derived by the registry), and read with the
      // readings an uncut value gets: the keyed segment's matrix parameters (/token=A;sid=V2), every later keyed segment
      // (/password=A/access_token=V2), and the tail as a nested list or URL (/token=a&client_secret=V).
      if (ctx.capture) {
        redactMatrix(views[keyed].slice(eq + 1 + own.length), l, depth);
        redactPiece(tail, l, depth);
        for (let j = keyed + 1; j < end; j += 1) redactParams(views[j], l, depth);
      }
      // A tail that is a URL (/token= followed by a URL with userinfo) is one value: its first segment is only its scheme.
      put(l, pathname, at, offsets[keyed] + segments[keyed].length, mask(ctx, key, () => [...(isRootedUrl(percentDecode(tail.text)) ? [] : pieces), percentDecode(tail.text), tail.text]));
      for (let j = keyed + 1; j < end; j += 1) put(l, views[j], 0, segments[j].length, mask(ctx, key, []));
    } else redactRef(nested, l, depth + 1, undefined, true);
  }
  // A cut keyed head is not a matrix parameter too (token=https: would record its scheme).
  views.forEach((segment, i) => void (redactMatrix(cut.has(i) ? segment.slice(segments[i].split(";")[0].length) : segment, l, depth), segmentRef(segment, l, depth)));
  // A nested URL's host (x/https://Host/y) is still compared without case, decoded; the written port stays.
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const scheme = schemeStart(segments[i]);
    if (scheme < 0) continue;
    let h = i + 1;
    while (h < segments.length && segments[h] === "") h += 1;
    if (h >= segments.length) break;
    const canonical = safe(() => new URL([segments[i].slice(scheme), ...segments.slice(i + 1, h + 1)].join("/")).hostname, "");
    // A known host before a ; is masked alone (H;m=1: the parser's host, but the outer path's matrix parameter); userinfo is not the host.
    const from = segments[h].lastIndexOf("@") + 1;
    const hostname = [segments[h].slice(from).split(";")[0], segments[h].slice(from).replace(/:\d*$/, "")].find((name) => name.length >= MIN_VALUE_LENGTH - 1 && !MARKERS.includes(name) && [name, percentDecode(name), canonical].some((item) => hostHasKnown(ctx.registry, item.toLowerCase())));
    if (canonical !== "" && hostname !== undefined) put(l, views[h], from, from + hostname.replace(/:\d*$/, "").length, mask(ctx, undefined, [hostname]));
    i = h - 1;
  }
}

/** A segment whose decoded text holds a query or fragment with a parameter (x%3Faccess_token%3DV), or is an encoded URL with an authority, is read as that reference too. */
function segmentRef(segment: View, l: Ledger, depth: number): void {
  const decoded = decodedIn(l, segment);
  const mark = decoded.text.search(/[?#]/);
  const relative = decoded !== segment && /^[\\/]{2}/.test(urlText(decoded.text));
  // An authority as the parser reads one: any scheme then //, or a special scheme then any run of / and \ (https:H, https:/H), written or encoded.
  const authority = relative || /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]{2}|^(?:https?|wss?|ftp):(?![\\/]*$)/i.test(urlText(decoded.text));
  if ((mark < 0 || !decoded.text.includes("=", mark)) && !authority) return;
  if (depth >= MAX_NESTING) {
    l.ctx.capture?.unparsed();
    return put(l, segment, 0, segment.text.length, mask(l.ctx, undefined, [decoded.text, segment.text]));
  }
  redactRef(relative ? View.join([View.stub("https:", decoded.at(0)), decoded.clean()]) : decoded, l, depth + 1);
}

/**
 * A query or fragment: read as a URL when it is one (absolute or scheme-relative, = in its password) and as a
 * parameter list (the union of both readings), so an = in its userinfo never decides the URL reading. Any other
 * component is a parameter list.
 */
function redactComponent(view: View, l: Ledger, depth: number): void {
  const { ctx } = l;
  const raw = view.text;
  const kind = nestedKind(raw);
  if (kind !== "url" && kind !== "both") return redactParams(view, l, depth);
  if (depth >= MAX_NESTING) {
    ctx.capture?.unparsed();
    return put(l, view, 0, raw.length, mask(ctx, undefined, [raw]));
  }
  redactRef(view, l, depth + 1);
  redactParams(view, { ...l, ctx: recordOnly(ctx) }, depth, true);
}

/** Whether a host holds a known value; this module's registry compares without case, as hosts are. */
function hostHasKnown(registry: CredentialRegistry, host: string): boolean {
  return registry instanceof Registry ? registry.inHost(host) : registry.scrub(host) !== host;
}
/** A host name known as written, decoded or width-folded (each view the host check reads), so its mask ends where that name ends. */
const knownHost = (registry: CredentialRegistry, name: string): boolean =>
  name.length >= MIN_VALUE_LENGTH - 1 && [name, percentDecode(name), percentDecode(name).normalize("NFKC")].some((host) => hostHasKnown(registry, host));

/**
 * A reference read as the parser resolves it against base (one with none, a special scheme without slashes, both on its
 * own, for its userinfo and host, and against its scheme, as a path: https:u:p@host, https:/token=V).
 */
function redactRef(view: View, l: Ledger, depth: number, base?: string, path = false): void {
  const ref = view.clean();
  // A nested reference's decoded view is a view too (readTop matched the top-level one's).
  if (depth > 0) decodedIn(l, ref);
  const scheme = schemeOf(ref.text);
  const special = scheme !== undefined && SPECIAL_SCHEMES.has(scheme);
  // Without a base, https:u:p@host and https:/token=V are read both ways (on their own: userinfo and host; against
  // their scheme: a path), into one ledger.
  if (base === undefined && special && !/^[\\/]{2}/.test(ref.text.slice(scheme.length))) readUrl(ref, l, depth, undefined, path);
  const root = base ?? (special ? `${scheme}//${STAND_IN_HOST}/` : DUMMY_BASE);
  readUrl(ref, l, depth, root, path);
}

/**
 * A reference's parts where the WHATWG parser splits them, read in place: userinfo removed (its pieces captured), a known
 * host masked, the path's segments (or an opaque path's parts), the query and the fragment. One the parser rejects fails
 * closed: after its scheme and slashes (or its first delimiter) when it is the reference read, on its authority when it is
 * a URL spanning a path's segments (path: the outer reading reads those segments).
 */
function readUrl(v: View, l: Ledger, depth: number, base: string | undefined, path = false): void {
  const { ctx } = l;
  const t = v.text;
  if (MARKERS.includes(t)) return;
  const baseScheme = base === undefined ? undefined : schemeOf(base);
  const relative = base !== undefined && isRelativeRef(t, baseScheme);
  const own = schemeOf(t);
  const kind = (relative ? baseScheme : own) ?? baseScheme;
  const special = kind !== undefined && SPECIAL_SCHEMES.has(kind);
  let i = own !== undefined && (relative || own === kind) ? own.length : 0;
  let auth: [number, number] | undefined;
  // A special scheme's authority follows any run of / and \ (none: https:h; a scheme-relative one: two or more), another's //;
  // a file host follows exactly two (file:///x has an empty one: readme@h is its path) and holds no userinfo. A URL spanning a
  // path's segments has its authority after any run of two or more / and \, whatever its scheme (demo:%5C/u:V@h fails closed).
  const slashes = /^[\\/]*/.exec(t.slice(i))![0].length;
  const file = kind === "file:";
  if (!relative && !file && ((special && own !== undefined) || ((special || path) && slashes >= 2))) auth = [i + slashes, 0];
  else if (!relative && (t.startsWith("//", i) || (file && slashes >= 2))) auth = [i + 2, 0];
  if (auth) {
    for (i = auth[0]; i < t.length && !(special ? "/\\?#" : "/?#").includes(t[i]); i += 1);
    auth[1] = i;
  }
  const query = t.indexOf("?", i);
  const hash = t.indexOf("#", i);
  const pathEnd = [query, hash].filter((k) => k >= 0).reduce((a, b) => Math.min(a, b), t.length);
  const at = auth && !file ? t.lastIndexOf("@", auth[1] - 1) : -1;
  const hostStart = auth ? Math.max(at + 1, auth[0]) : 0;
  const hostEnd = auth ? auth[1] - (/:\d*$/.exec(t.slice(hostStart, auth[1]))?.[0].length ?? 0) : 0;
  // A host this module already replaced (https://[REDACTED]:8443/x) is parsed as a placeholder; it is not masked again.
  const marked = auth !== undefined && t.slice(hostStart, hostEnd) === REDACTED;
  const url = safe(() => new URL(marked ? t.slice(0, hostStart) + STAND_IN_HOST + t.slice(hostEnd) : t, base), undefined);
  if (auth && at >= auth[0]) {
    // Userinfo the parser could not read (a host like [bad) is still userinfo: its pieces are captured.
    // A password holding = also gives the pieces a parameter-list reading of it would take as values.
    const userinfo = t.slice(auth[0], at);
    const colon = userinfo.indexOf(":");
    const [user, password] = colon < 0 ? [userinfo, ""] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
    const parsed = url ? [url.password, percentDecode(url.password), url.username, percentDecode(url.username)] : [];
    ctx.capture?.found(undefined, [percentDecode(password), password, percentDecode(user), user, ...percentDecode(password).split("=").slice(1), ...parsed]);
    put(l, v, auth[0], at + 1, "");
  }
  if (!url) {
    ctx.capture?.unparsed();
    // A URL spanning a path's segments (the outer reading reads its path) loses its userinfo (above) and a known host as written
    // (KNOWN:00443;m=1, a port the parser rejects, keeps its port and the outer matrix parameter).
    const name = t.slice(hostStart, hostEnd).replace(/[:;].*$/, "");
    if (path && auth) return put(l, v, hostStart, knownHost(ctx.registry, name) ? hostStart + name.length : hostStart, quiet(ctx));
    const prefix = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*|^[\\/]{2}/.exec(t)?.[0].length ?? t.search(/[:@?#\;=]/);
    return void (prefix >= 0 && put(l, v, prefix, t.length, quiet(ctx)));
  }
  // The host as the parser decodes it (https://%74oken.example.test is token.example.test): a known value in it
  // replaces the whole host; as written, decoded and width-folded too (the parser's Punycode would hide a registered label).
  const written = t.slice(hostStart, hostEnd);
  const hosts = [url.hostname, percentDecode(url.hostname), written, percentDecode(written), percentDecode(written).normalize("NFKC")];
  // So does a known value crossing the userinfo's @ into the host (u:V@h, V@h registered): the userinfo removal wins over its marker.
  const crosses = auth !== undefined && at >= auth[0] && knownSpans(ctx.registry, t.slice(auth[0], hostEnd)).some(([start, end]) => start <= at - auth[0] && end > at + 1 - auth[0]);
  if (auth && !marked && url.hostname.length >= MIN_VALUE_LENGTH - 1 && (crosses || hosts.some((host) => host.length >= MIN_VALUE_LENGTH - 1 && hostHasKnown(ctx.registry, host)))) {
    // In a path, a ; after a known host (https:/H;m=1, which the parser reads as the host, written or encoded) starts the outer path's matrix parameter: it stays.
    const semi = path ? written.indexOf(";") : -1;
    const end = semi > 0 && knownHost(ctx.registry, written.slice(0, semi)) ? hostStart + semi : hostEnd;
    if (depth === 0) l.host = [...v.span(hostStart, end), mask(ctx, undefined, [url.hostname])];
    else put(l, v, hostStart, end, mask(ctx, undefined, [url.hostname]));
  }
  const pathView = v.slice(i, pathEnd);
  if (relative || url.pathname.startsWith("/")) {
    // A special scheme's path splits on a backslash too; its dot segments resolved are a view of their own (known values).
    const segments = special ? pathView.as(pathView.text.replace(/\\/g, "/")) : pathView;
    if (depth === 0 && pathView.text !== "") l.paths.push([...pathView.span(0, pathView.text.length), special]);
    if (depth === 0) l.marks.push(...[query, hash].filter((k) => k >= 0).map((k) => v.at(k)));
    if (segments !== pathView && segments.text !== pathView.text) known(l, segments);
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(segments.text)) decodedIn(l, known(l, resolved(segments)));
    redactSegments(segments, l, depth);
  } else {
    // An opaque path (mailto:token=V?subject=x, urn:x:token=V): its key=value pairs are read as parameters; one that
    // is itself an absolute URL with slashes (custom: before an https URL with userinfo) gets the URL reading, depth-bounded.
    const rooted = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]/.test(urlText(percentDecode(pathView.text)));
    if (rooted) redactPiece(pathView, l, depth);
    else redactOpaquePath(pathView, l, depth);
  }
  if (query >= 0 && (hash < 0 || query < hash)) redactComponent(v.slice(query + 1, hash > query ? hash : t.length), l, depth);
  if (hash >= 0) redactComponent(v.slice(hash + 1), l, depth);
}

/** A path's dot segments resolved as the parser resolves them, each kept segment mapped to where it is written. */
function resolved(path: View): View {
  const out: View[] = [];
  const parts = partsOf(path, "/");
  parts.forEach((segment, k) => {
    if (!isDot(segment.text)) return void out.push(segment);
    if (percentDecode(segment.text) === ".." && out.length > 1) out.pop();
    if (k === parts.length - 1) out.push(segment.slice(0, 0));
  });
  return View.join(out.flatMap((segment, k) => (k === 0 ? [segment] : [View.stub("/", segment.at(0)), segment])));
}

/** A top-level reference read into one ledger: known values on the written text and its views (cleaned, decoded), then the readers. */
function readTop(ref: string, ctx: Context, read: (view: View, l: Ledger) => void): Ledger {
  const l = ledgerOf(ctx);
  const view = View.of(ref);
  for (const v of new Set([view, view.clean()])) { known(l, v); decodedIn(l, v); decodedIn(l, v, true); }
  read(view, l);
  return l;
}

/**
 * The ledger merged once (sorted, swept) and written over the reference: each merged span replaced by a marker (or removed:
 * userinfo); in a path, a span keeps the separators and dot segments it covers, so a target keeps its segments.
 */
function emit(ref: string, l: Ledger, extra: Edit[] = []): string {
  const inPath = new Uint8Array(ref.length);
  for (const [start, end, special] of l.paths) inPath.fill(special ? 2 : 1, start, end);
  for (const k of l.marks) inPath[k] = 3;
  const sep = (k: number): boolean => inPath[k] === 3 || (inPath[k] > 0 && (ref[k] === "/" || (inPath[k] === 2 && ref[k] === "\\")));
  const edits: Edit[] = [];
  for (const [start, end, text, whole] of [...extra, ...l.edits]) {
    if (text === "" || whole) {
      edits.push([start, end, text]);
      continue;
    }
    for (let from = start, k = start; k <= end; k += 1) {
      if (k < end && !sep(k)) continue;
      // A whole dot segment stays (its separators or the path's edges on both sides).
      const whole = (from === start ? from === 0 || !inPath[from - 1] || sep(from - 1) : true) && (k === end ? k === ref.length || !inPath[k] || sep(k) : true);
      if (k > from && !(inPath[from] && whole && isDot(ref.slice(from, k).replace(/[\t\n\r]/g, "")))) edits.push([from, k, text]);
      from = k + 1;
    }
  }
  edits.sort((a, b) => a[0] - b[0]);
  // A userinfo removal wins over a marker it overlaps: the marker keeps only its parts outside it, so the reference still parses.
  const cuts = mergeSpans(edits.filter((edit) => edit[2] === "").map(([start, end]): [number, number] => [start, end]));
  const pieces: Edit[] = cuts.map(([start, end]) => [start, end, ""]);
  for (let c = 0, e = 0; e < edits.length; e += 1) {
    const [start, end, text] = edits[e];
    while (c < cuts.length && cuts[c][1] <= start) c += 1;
    let from = start;
    for (let d = c; text !== "" && d < cuts.length && cuts[d][0] < end; from = Math.max(from, cuts[d++][1])) if (cuts[d][0] > from) pieces.push([from, cuts[d][0], text]);
    if (text !== "" && from < end) pieces.push([from, end, text]);
  }
  pieces.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number, string]> = [];
  for (const [start, end, text] of pieces) {
    const last = merged[merged.length - 1];
    if (last && (start < last[1] || (start === last[1] && text !== "" && last[2] !== ""))) [last[1], last[2]] = [Math.max(last[1], end), last[2] || text];
    else merged.push([start, end, text]);
  }
  return applyEdits(ref, merged);
}

/**
 * An absolute reference's output: as written when nothing is masked, else the masked text serialized (dot segments and
 * escapes normalized only on text already masked), a known host as a marker (a host has no syntax for one). Known values
 * the serialization itself spells (a view that cannot be mapped) are masked in it; masked text that no longer parses is emitted as written.
 */
function serialize(ref: string, l: Ledger, base: string | undefined): string {
  if (l.edits.length === 0 && !l.host) return ref;
  const host = l.host;
  const url = safe(() => new URL(emit(ref, l, host ? [[host[0], host[1], STAND_IN_HOST, true]] : []), base), undefined);
  if (!url) return emit(ref, l, host ? [host] : []);
  const out = host ? `${url.protocol}//${host[2]}${url.port ? `:${url.port}` : ""}${url.pathname}${suffixOf(url)}` : url.href;
  return l.ctx.registry.scrub(out);
}

/** @internal Shared with report-redaction.ts. Userinfo, credential parameters and known values (as written or decoded) in any component. */
export function urlIn(ref: string, ctx: Context, base: string | undefined): string {
  // A marker this module emits passes through every later pass unchanged.
  if (MARKERS.includes(ref)) return ref;
  // A base an earlier pass masked (https://[REDACTED]/x) resolves nothing but its scheme: a reference is read against
  // a stand-in of that scheme (a relative one was sanitized against the raw base in that pass and stays relative).
  if (base !== undefined && !safe(() => new URL(base), undefined)) {
    const scheme = schemeOf(base);
    return refIn(ref, ctx, scheme !== undefined && SPECIAL_SCHEMES.has(scheme) ? `${scheme}//${STAND_IN_HOST}/` : DUMMY_BASE);
  }
  return serialize(ref, readTop(ref, ctx, (view, l) => readUrl(view.clean(), l, 0, base)), base);
}

/**
 * A reference in work and output linear in it: a relative one is read against the base's scheme and kept relative
 * (as the base runner emitted Location); without a base it is read on its own and fails closed.
 * The output is the reference's own text with the masked spans replaced, so it resolves to the original target.
 */
function refIn(ref: string, ctx: Context, short: string | undefined): string {
  if (short === undefined && !ctx.capture) return urlIn(ref, ctx, undefined);
  const scheme = schemeOf(ref);
  const special = scheme !== undefined && SPECIAL_SCHEMES.has(scheme);
  const root = short ?? (special ? `${scheme}//${STAND_IN_HOST}/` : DUMMY_BASE);
  const rootScheme = schemeOf(root);
  const l = readTop(ref, ctx, (view, l) => redactRef(view, l, 0, short));
  if (!isRelativeRef(ref, rootScheme)) return serialize(ref, l, root);
  const out = emit(ref, l);
  // A first segment with a colon would read as a scheme: ./ keeps it a path.
  return scheme === undefined && schemeOf(out) !== undefined ? `./${out}` : out;
}

/**
 * Removes userinfo and credential query and fragment parameters from a URL,
 * resolved against base by the WHATWG parser. A URL with nothing to redact is
 * returned as written; otherwise the serialized absolute URL is returned.
 */
export function redactUrl(ref: string, options: RedactionOptions & { base?: string } = {}): string {
  return urlIn(ref, contextOf(options), options.base);
}

/**
 * @internal Shared with report-redaction.ts. Redacts each header field on its own; repeated fields (a pair list, Set-Cookie) are joined only for display, after
 * redaction (Set-Cookie with a line break, as the fetch client joins it, others with a comma). Names are own data
 * properties, so __proto__ or toString stays a header.
 */
export function redactHeaderMap(headers: unknown, ctx: Context, base: string | undefined, joinedRegistry = ctx.registry): Record<string, string> {
  const result: Record<string, string> = {};
  const fields = new Map<string, string[]>();
  const parsed = baseOf(base);
  // Every cookie value redactCookie replaces, under its cookie's name (Set-Cookie attributes under their field's cookie).
  // A Set-Cookie field redacted whole is not a cookie: its masked text is registered with no gate (derived pieces only).
  const cookieCapture = ctx.capture && ((cookie: string, value: string, whole?: boolean): void => (whole ? ctx.capture!.found(undefined, [value]) : ctx.capture!.found(cookie, [value], "cookie")));
  for (const [name, value] of ((read) => (read.complete || ctx.capture?.unparsed(), read.headers))(readHeaderMap(headers))) {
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
    const shown = redacted ?? WITHHELD;
    const previous = fields.get(key);
    if (previous) previous.push(lower === "set-cookie" ? "\n" : ", ", shown);
    else fields.set(key, [shown]);
  }
  for (const [key, parts] of fields) setMember(result, key, parts.length === 1 ? parts[0] : joinedRegistry.scrub(parts.join("")));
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
  const budget = slotBudget(MAX_JSON_MEMBERS, () => ctx.capture?.unparsed());
  const unreadable: object[] = [];
  const value = walkJsonSlots(root, ctx, budget, { unreadable });
  if (!unreadable.length || value === null || typeof value !== "object") return value;

  // Recover credential echoes from withheld subtrees without running their getters a second time.
  const local = new Registry([...ctx.names]);
  let limited = false;
  walkJsonSlots(unreadable, { ...ctx, capture: local.collecting().capture, captureEmittedTextOnly: true }, budget, {
    onLimit: () => { limited = true; },
  });
  if (limited) return WITHHELD;
  return walkJsonSlots(value, { ...ctx, registry: local }, slotBudget(MAX_JSON_MEMBERS, () => undefined));
}

function walkJsonSlots(
  root: unknown, ctx: Context, budget: ReturnType<typeof slotBudget>,
  recovery?: { unreadable?: object[]; onLimit?: () => void },
): unknown {
  const leaf = (value: unknown, key?: string): unknown => {
    ctx.capture?.leaf?.(value);
    if (key !== undefined) ctx.capture?.found(key, [value], "nested");
    if (typeof value === "string") return redactTextIn(value, ctx);
    if ((typeof value === "number" || typeof value === "bigint") && ctx.registry.has(value)) return mask(ctx, undefined, [value]);
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    return typeof value === "bigint" ? String(value) : value;
  };
  if (root === null || typeof root !== "object") return leaf(root);
  const used = { names: new Set<string>(), n: 1 };
  const limit = (): void => { recovery?.onLimit?.(); ctx.capture?.unparsed(); };
  const admit = (value: object, shape = budget(value)): Shape | undefined => {
    if (shape === undefined) limit();
    else if (shape.drift) ctx.capture?.unparsed();
    return shape;
  };
  const rootShape = admit(root);
  if (rootShape === undefined || (rootShape.drift && !ctx.capture)) return TOO_LARGE;
  let output: unknown = Array.isArray(root) ? [] : {};
  const replace = new Map<Shape, (marker: string) => void>([[rootShape, (marker) => { output = marker; }]]);
  let failure: { error: unknown } | undefined;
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
  const pending: Array<{ source: object; target: unknown; depth: number; shape: Shape; key?: string }> = [{ source: root, target: output, depth: 1, shape: rootShape }];
  // Queues a capture-only read under owner when the node cap and slot budget admit it. Two keys masked alike are both kept (memberName).
  const walkAs = (value: object, owner: string, depth: number): void => {
    if (owns(value, owner)) return;
    const shape = ownedCount < MAX_JSON_NODES ? admit(value) : void limit();
    if (shape === undefined) return;
    own(value, owner);
    pending.push({ source: value, target: Array.isArray(value) ? [] : {}, depth, shape, key: owner });
  };
  while (pending.length > 0) {
    const [{ source, target, depth, shape, key: inherited }] = [pending.pop()!, (used.names = new Set<string>())];
    const isArray = Array.isArray(source);
    const aliases: string[] = [];
    const entries = entriesOf(source, shape, (error) => { failure ??= { error }; ctx.capture?.unparsed(); });
    const keys = new Set(isArray ? [] : shape.map(([key]) => key as string));
    if (!ctx.capture && shape.unreadable) {
      recovery?.unreadable?.push(source);
      replace.get(shape)?.(WITHHELD);
    }
    const slots: unknown[] = isArray ? entries.map(([, value]) => value) : [];
    const named = isArray ? undefined : credentialNameOf(entries as Array<[string, unknown]>, ctx.names, aliases);
    const container = isArray ? isCredentialPair(slots, ctx.names) : named !== undefined;
    for (const [key, value] of entries) {
      let next: unknown;
      let emittedShape: Shape | undefined;
      const credential = isArray ? container && key === 1 : isCredentialMember(key as string, container, ctx.names);
      // The name a value is reported under: its member's own credential name, a name/value object's or pair's name, or an enclosing masked member's.
      const owner = credential ? (isArray ? (slots[0] as string) : isParamName(key as string, ctx.names, true) ? (key as string) : named) : inherited;
      const object = value !== null && typeof value === "object";
      // A masked container's owner covers every leaf whatever weaker name a descendant carries ({"access_token":{"code":V}}): reported under both.
      const outer = ctx.capture && credential && inherited !== undefined && policy(inherited) !== policy(owner!) ? inherited : undefined;
      if (outer !== undefined && !object) ctx.capture!.found(outer, [value], "nested");
      if (outer !== undefined && object && !owns(value, outer)) walkAs(value, outer, depth + 1);
      if (credential && (!object || !ctx.capture)) {
        // A configured name (X-Credential-Count) is a credential before the count rule, as collectable reads it.
        next = isCount(String(key), value) && policy(String(key)) !== "configured" && !countSpellings(value).some((form) => ctx.registry.has(form)) ? value : mask(ctx, owner, [value], "member");
        // A pair is captured under each of its aliases ({"name":"state","param":"code"} in a code exchange), whatever their order.
        if (owner === named && !isArray) aliases.forEach((alias) => alias !== owner && next !== value && ctx.capture?.found(alias, [value], "member"));
      } else if (object) {
        if (seen.has(value)) {
          next = REPEATED;
          // A shared object first reached outside a credential is walked again (once, under the same node cap) for capture under one.
          if (ctx.capture && owner !== undefined && !owns(value, owner)) walkAs(value, owner, depth + 1);
        } else {
          const deep = !credential && depth >= MAX_JSON_DEPTH;
          const read = (!credential && !deep) || ctx.capture;
          const shape = seen.size >= MAX_JSON_NODES ? void limit() : read ? admit(value) : [];
          next = shape === undefined || shape.drift ? TOO_LARGE : credential ? mask(ctx, undefined, []) : deep ? TOO_DEEP : Array.isArray(value) ? [] : {};
          if (read && shape !== undefined && (!shape.drift || ctx.capture)) {
            seen.add(value);
            if (!ctx.capture && next && typeof next === "object") emittedShape = shape;
            if (ctx.capture && owner !== undefined) own(value, owner);
            pending.push({ source: value, target: credential || deep || shape.drift ? (Array.isArray(value) ? [] : {}) : next, depth: depth + 1, shape, key: owner });
          }
        }
      } else {
        next = leaf(value, owner);
      }
      // Each alias of a pair owns an object or array value as the first does ({"name":"state","param":"code","value":{...}}).
      for (const alias of object && ctx.capture && owner === named && !isArray ? aliases : []) if (alias !== owner && !owns(value as object, alias)) walkAs(value as object, alias, depth + 1);
      if (isArray) {
        (target as unknown[])[key as number] = next;
        if (emittedShape) replace.set(emittedShape, (marker) => { (target as unknown[])[key as number] = marker; });
      } else if (next !== undefined) {
        const name = memberName(key as string, (text) => ctx.registry.scrub(text), keys, used);
        setMember(target as Record<string, unknown>, name, next);
        if (emittedShape) replace.set(emittedShape, (marker) => setMember(target as Record<string, unknown>, name, marker));
      }
    }
  }
  if (!recovery?.onLimit) {
    budget.recheck((shape) => ctx.capture ? ctx.capture.unparsed() : replace.get(shape)?.(shape.unreadable ? WITHHELD : TOO_LARGE));
    if (failure && ctx.capture) throw failure.error;
  }
  if (rootShape.drift) return TOO_LARGE;
  return output;
}

export function redactJsonValue(value: unknown, options: RedactionOptions = {}): unknown {
  return walkJson(value, contextOf(options));
}

/** A text-pass edit over a form body as the input it masks, field by field (split at &, its replacement too): a field written back unchanged but for letter case and percent-encoding, or as a URL with the same href (serialization: a host's case, a default port, an escaped query character), stays (so a URL edit never takes a safe field with it), a changed one is masked after a "name=" written the same, else whole; a different split is masked whole. Nothing is copied from the replacement. */ const fieldSpans = (body: string, [start, end, text]: [number, number, string]): Array<[number, number]> => { const [input, output, spans] = [body.slice(start, end).split("&"), text.split("&"), [] as Array<[number, number]>]; if (input.length !== output.length) return [[start, end]]; for (let k = 0, at = start, name = 0; k < input.length; at += input[k].length + 1, k += 1) if (((norm: (t: string) => string) => norm(input[k]) !== norm(output[k]))((t) => safe(() => decodeURIComponent(t), t).toLowerCase()) && ((href) => href === undefined || href !== safe(() => new URL(output[k]).href, undefined))(safe(() => new URL(input[k]).href, undefined))) spans.push([(name = input[k].indexOf("=") + 1) > 0 && output[k].startsWith(input[k].slice(0, name)) ? at + name : at, at + input[k].length]); return spans; };

/** @internal Shared with report-redaction.ts. */
export function redactBodyIn(body: string, ctx: Context, contentType: string | undefined): string {
  const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
  if (parsed) {
    // Members the parser drops are on the wire: each is walked as a kept one, and what that masks ({"name":"access_token","value":V,"name":"x"})
    // is masked as a JSON value wherever the output holds it, its keys renamed as walkJson's (memberName); a value the registry cannot hold (abc, https:), or a scan past its bound, withholds the body.
    const [scan, local] = [dropScan(body, ctx.names), new Registry()];
    const derived = new Registry([...ctx.names]);
    let refused = scan.incomplete;
    const capture = derived.collecting().capture;
    const dropped: Capture = { ...capture, found: (key, values, kind) => {
      for (const value of values) {
        local.add(value);
        refused ||= !local.has(value);
      }
      capture.found(key, values, kind);
    }, unparsed: () => { refused = true; } };
    for (const member of scan.dropped) walkJson(member, { ...ctx, capture: dropped, captureEmittedTextOnly: true });
    const [used, named] = [{ names: new Set<string>(), n: 1 }, (value: object, keys = new Set(Object.keys(value))): object => ((used.names = new Set()), Object.fromEntries([...keys].map((key) => [memberName(key, (text) => ctx.registry.scrub(derived.scrub(local.scrub(text))), keys, used), (value as Record<string, unknown>)[key]])))];
    const scrubbed = (_key: string, value: unknown): unknown =>
      typeof value === "string" ? scrubDerived(local.scrub(value), derived) : local.has(value) || derived.has(value) ? mask(ctx, undefined, [value]) : value && typeof value === "object" && !Array.isArray(value) ? named(value) : value;
    let value = refused ? undefined : walkJson(parsed.value, ctx.capture ? ctx : { ...ctx, capture, captureEmittedTextOnly: true });
    if (value !== undefined) {
      // Compare numbers on the wire after capture. Parsing can round an integer or discard trailing decimal zeros.
      for (const [key, written] of scan.numbers) capture.found(key, [JSON.parse(written) as unknown, written], "member");
      if (derived.incomplete) return mask(ctx, undefined, [body]);
      const numbers = body.replace(/"(?:[^"\\]|\\.)*"?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) =>
        !token.startsWith('"') && numberForms(token).some((form) => ctx.registry.has(form) || local.has(form) || derived.has(form))
          ? JSON.stringify(mask(ctx, undefined, [token])) : token);
      if (numbers !== body) value = walkJson(JSON.parse(numbers), ctx);
    }
    const out = JSON.stringify(value, value !== undefined && (!ctx.capture || scan.dropped.length > 0) ? scrubbed : undefined, 2);
    return out ?? mask(ctx, undefined, [body]);
  }
  const form = isFormBody(body, contentType);
  if (form === false) return redactTextLocally(body, ctx);
  const local = new Registry([...ctx.names]);
  const whole = new Registry();
  const capture = local.collecting().capture;
  const forward: Capture = {
    auth: (scheme, token) => { capture.auth?.(scheme, token); ctx.capture?.auth?.(scheme, token); },
    explicit: (key, value) => { capture.explicit?.(key, value); ctx.capture?.explicit?.(key, value); },
    found: (key, values, kind) => { capture.found(key, values, kind); ctx.capture?.found(key, values, kind); },
    unparsed: () => ctx.capture?.unparsed(),
    leaf: ctx.capture?.leaf,
  };
  const own = { text: body, out: [] as Array<[number, number, string]> };
  let refused = false;
  let spans: UrlRange[] = [];
  if (form === "both") {
    redactTextIn(body, { ...ctx, edits: own, capture: {
      ...forward,
      found: (key, values, kind) => {
        for (const value of values) if (typeof value === "string" && value !== "") {
          whole.add(value);
          refused ||= !whole.has(value);
        }
        forward.found(key, values, kind === "text" ? "param" : kind);
      },
      unparsed: () => { refused = true; ctx.capture?.unparsed(); },
    } });
    spans = [...own.out.flatMap((edit) => fieldSpans(body, edit)),
      ...outsideTagLabels(body, mergeSpans([...whole.spans(body), ...local.spans(body)])), ...knownSpans(ctx.registry, body)];
  }
  const out = form ? emit(body, readTop(body, { ...ctx, capture: forward }, (view, l) => redactParams(view, l)),
    mergeSpans(spans).map(([start, end]): Edit => [start, end, quiet(ctx), true])) : undefined;
  if (out !== undefined && !refused && !local.incomplete) return scrubDerived(scrubDerived(ctx.registry.scrub(out), whole), local);
  ctx.capture?.unparsed();
  return mask(ctx, undefined, [body]);
}

export function redactBody(body: string | undefined, options: RedactionOptions & { contentType?: string } = {}): string | undefined {
  return body === undefined ? undefined : redactBodyIn(body, contextOf(options), options.contentType);
}

// ---------------------------------------------------------------------------
// Layer 2: unstructured text
// ---------------------------------------------------------------------------

export function redactText(text: string, options: RedactionOptions = {}): string {
  return redactTextLocally(text, contextOf(options));
}

/** Keep derived echoes local to this text, including ones preceding the span that supplied them. */
function redactTextLocally(text: string, ctx: Context): string {
  if (ctx.capture) return redactTextIn(text, ctx);
  const local = new Registry([...ctx.names]);
  const out = redactTextIn(text, { ...ctx, capture: local.collecting().capture, captureEmittedTextOnly: true });
  return local.incomplete ? WITHHELD : scrubDerived(out, local);
}

function scrubDerived(text: string, registry: Registry): string {
  if (registry.has(text)) return registry.scrub(text);
  return applySpans(text, outsideTagLabels(text, registry.spans(text)));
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
    mergeSpans([...(own?.spans(value) ?? []), ...keywordSpans(value, ctx.names, urls, elements, ctx.capture).filter(([start]) => start < before)]);
  // A token its reading leaves as written, with no query, fragment or userinfo, stays plain text (an attribute's URL).
  const tokens = urlTokenEdits(text, ctx).filter(([start, end, replacement]) => replacement !== text.slice(start, end) || /[@?#]/.test(replacement));
  const known = own?.spans(text) ?? [];
  const [elements, closeTags]: [UrlRange[], number[]] = [[], []];
  const spans = plain(text, text.length, tokens.map(([start, end]) => [start, end]), elements);
  const [kept, pieces]: Array<Array<[number, number]>> = [[], []];
  const edits: Array<[number, number, string]> = [];
  let k = 0;
  let r = 0;
  let covered = 0;
  let e = 0;
  for (const [start, end, replacement, captured] of tokens) {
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
    // The local registry can only learn from the structured reading if it did not run across XML markup.
    captured?.();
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
  const sorted = [...marked, ...edits].sort((a, b) => a[0] - b[0]); if (depth === 0 && ctx.edits?.text === text) ctx.edits.out = sorted; const output = applyEdits(text, sorted);
  return ctx.registry.scrub(baseKeywordRule(output, ctx.captureEmittedTextOnly ? { ...ctx, capture: undefined } : ctx));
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
function urlTokenEdits(text: string, ctx: Context): Array<[number, number, string, (() => void)?]> {
  return urlTokens(text).map(({ start, end, schemeLess, cut, relative }) => {
    const capture = ctx.capture;
    const parts: Array<Parameters<Capture["found"]>> | undefined = capture && ctx.captureEmittedTextOnly ? [] : undefined;
    const observed = parts ? { ...ctx, capture: { found: (...args: Parameters<Capture["found"]>) => void parts.push(args), unparsed: () => undefined } } : ctx;
    const replay = parts && capture ? () => parts.forEach((args) => capture.found(...args)) : undefined;
    if (cut !== undefined) return [start, end, text.slice(start, cut) + mask(observed, undefined, () => [text.slice(cut, end)]), replay];
    const token = text.slice(start, end);
    // A token with no query, fragment or userinfo that does not parse (prose: https: alone) records what it holds but never makes the text unread.
    const own = /[@?#]/.test(token) ? observed : recordOnly(observed);
    if (relative) return [start, end, refIn(token, own, DUMMY_BASE), replay];
    const replacement = urlIn(token, own, schemeLess ? DUMMY_BASE : undefined);
    return [start, end, schemeLess && replacement !== token && replacement.startsWith("https:") ? replacement.slice("https:".length) : replacement, replay];
  });
}
