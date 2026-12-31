/**
 * The credential values a registry knows and where a text holds them: each value's spellings, matched by
 * log-structured automata (moved from redact.ts with no behavior change). What becomes a value is the registry's.
 */
import { buildAutomaton, spansOf, type Automaton } from "./redact-automaton.js";
import { BARE_SCHEME, safe } from "./redact-syntax.js";
import { View, applySpans, mergeSpans, outsideTagLabels, withoutMarkers, type UrlRange } from "./redact-text.js";

/** Shortest value the registry collects; shorter ones are redacted only by key. */
export const MIN_VALUE_LENGTH = 4;
/** Longest value the registry collects (64 KiB). */
export const MAX_VALUE_LENGTH = 65_536;
const canonicalSigma = (text: string): string => text.toLowerCase().replaceAll("ς", "σ");

export class KnownValues {
  protected readonly values = new Map<string, boolean>();
  private readonly incidentalLabels = new Set<string>();
  private independentMatches?: Automaton;
  /** The longest registered spelling (an encoded form may be up to 9 times its value's length). */
  private longest = 0;
  /**
   * The values in log-structured automata: a value added since the last scan waits in pending, and a scan merges it
   * with each newer level at most twice its merged size, so every level is more than twice the next newer one: a scan
   * runs O(log n) automata and each value is rebuilt O(log n) times, whatever the batch sizes and interleaving.
   */
  private levels: Array<{ values: Map<string, boolean>; automaton: Automaton; lower?: Automaton; address?: Automaton }> = [];
  private pending = new Map<string, boolean>();

  has(value: unknown): boolean {
    return (typeof value === "string" || typeof value === "number" || typeof value === "bigint") && this.values.has(String(value));
  }

  /** Records the value as written and its JSON-escaped, percent-encoded and form-encoded (+ for space) spellings. */
  add(value: unknown, floor = MIN_VALUE_LENGTH, incidentalLabel = false): void {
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
      if (!incidentalLabel) {
        if (this.incidentalLabels.delete(form)) this.independentMatches = undefined;
      }
      else if (!this.values.has(form)) this.incidentalLabels.add(form);
      const bounded = form.length < 8 || /^\d+$/.test(form) || typeof value !== "string";
      // A spelling first seen bounded (a number) and later as text that needs every match is upgraded; the pending
      // level matches it unbounded, and the union over levels makes the older bounded entry moot.
      if (!this.values.has(form) || (this.values.get(form) && !bounded)) {
        if (!this.incidentalLabels.has(form)) this.independentMatches = undefined;
        this.values.set(form, bounded);
        this.pending.set(form, bounded);
        this.longest = Math.max(this.longest, form.length);
      }
    }
  }

  get empty(): boolean { return this.values.size === 0; }

  scrub(text: string): string {
    return applySpans(text, this.spans(text));
  }

  /** scrub, also without regard to ASCII capitals (the URL parser writes a host in small letters). */
  scrubAnyCase(text: string): string {
    const lower = text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
    const folded = this.automata().flatMap((level) => this.spans(lower, this.folded(level)));
    return applySpans(text, withoutMarkers(text, mergeSpans([...this.spans(text), ...folded])));
  }

  /** The automata over every registered value, with pending values built into a level first. */
  private automata(): typeof this.levels {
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
  inHost(host: string, address = false): boolean {
    if (this.values.size === 0 || host.length === 0) return false;
    const lower = host.toLowerCase();
    if (address) return this.automata().some((level) => spansOf(canonicalSigma(lower), level.address ??= this.folded({ values: level.values }, canonicalSigma)).length > 0);
    return this.automata().some((level) => spansOf(lower, this.folded(level)).length > 0);
  }

  /** A level's values in small letters. Spellings that fold together (1E-10 as text, 1e-10 as a number) stay unbounded if any of them is. */
  private folded(level: { values: Map<string, boolean>; lower?: Automaton }, normalize = (text: string) => text.toLowerCase()): Automaton {
    return (level.lower ??= buildAutomaton([...level.values].reduce((folded, [value, bounded]) => folded.set(normalize(value), (folded.get(normalize(value)) ?? true) && bounded), new Map<string, boolean>())));
  }

  /** Keep the path part of a registered match when a separate match masks its host. */
  private hostPathSpans(text: string, found: readonly UrlRange[]): UrlRange[] {
    if (!text.includes("://")) return [];
    const spans: UrlRange[] = [];
    const addresses = [...text.matchAll(/(?<![a-z\d+.-])(https?|wss?|ftp):\/\/([^/\\?#\s<>"']+)(?=\/)/gi)];
    let first = 0;
    for (const [i, match] of addresses.entries()) {
      const [lead, scheme, authority] = match;
      const pathAt = match.index + lead.length;
      const hostAt = pathAt - authority.length + authority.lastIndexOf("@") + 1;
      const written = text.slice(hostAt, pathAt);
      const url = safe(() => new URL(`${scheme}://${authority}/`), undefined);
      if (!url?.hostname || url.port || url.hostname === written) continue;
      while (first < found.length && found[first][1] <= hostAt) first += 1;
      if (!(found[first]?.[0] < pathAt) && !this.inHost(url.hostname)) continue;
      // A nested address starts its own scan. Only map the part after the host back to the written path.
      const path = text.slice(pathAt, addresses[i + 1]?.index).split(/[?#\s<>"']/u, 1)[0];
      for (const host of new Set([url.hostname, written.replace(/:\d*$/, "")])) {
        for (const [start, end] of this.matches(host + path)) {
          if (start < host.length && (start === 0 || host[start - 1] === ".") && end > host.length + 1) {
            spans.push([pathAt + 1, pathAt + end - host.length]);
          }
        }
      }
    }
    return spans;
  }

  /**
   * The merged [start, end) ranges of known values in text and in its percent-decoded views (any escape, either hex case;
   * form-decoded too when a value holds a space), mapped back to where they are written: every carrier, whatever its shape.
   */
  spans(text: string, automaton?: Automaton): Array<[number, number]> {
    if (this.values.size === 0 || text.length === 0) return [];
    const matches = (written: string): UrlRange[] => {
      if (automaton) return spansOf(written, automaton);
      const found = this.matches(written);
      return [...found, ...this.hostPathSpans(written, found)];
    };
    const found = matches(text);
    for (const form of [...(/%[0-9a-f]{2}/i.test(text) ? [false] : []), ...(this.spaced && text.includes("+") ? [true] : [])]) {
      const view = View.of(text).decode(form);
      if (view.text !== text) for (const [start, end] of matches(view.text)) found.push(view.span(start, end));
    }
    return withoutMarkers(text, mergeSpans(found));
  }

  /** names: the configured credential names. */
  derivedSpans(text: string, names: ReadonlySet<string>): UrlRange[] {
    const spans = this.spans(text);
    if (!spans.length || !this.incidentalLabels.size || !text.includes("<")) return spans;
    // Only incidental captures give way to markup. Restore independent matches even when they overlap a label.
    this.independentMatches ??= buildAutomaton(new Map([...this.values].filter(([value]) => !this.incidentalLabels.has(value))));
    return mergeSpans([...outsideTagLabels(text, spans, names), ...this.spans(text, this.independentMatches)]);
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
