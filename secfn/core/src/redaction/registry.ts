/**
 * The known-value registry of one redaction context: secrets the caller already knows and values the rules capture
 * while cleaning. Each value is recorded with the spellings it takes when serialized into text (see `spellingsOf`), so an echo of it is hidden wherever it appears. Started from ApiFn's
 * `createCredentialRegistry` (`apifn/core/src/redact.ts`). The registry never returns a value it holds.
 */

import { buildAutomaton, occurrencesOf, spansOf, type Automaton } from "./matcher.js";
import type { Span } from "./render.js";
import { valueStart, type Finding } from "./rules/keys.js";
import type { Work } from "./work.js";

/** Default minimum length for a value learned from text. */
export const MIN_VALUE_LENGTH = 4;
/** Maximum length for a value stored in the registry (64 KiB). */
export const MAX_VALUE_LENGTH = 65_536;
/**
 * Most characters of spellings one registry holds (its automaton has about one node per character). Past it a clean
 * fails closed rather than build an automaton that does not fit in memory.
 */
export const MAX_REGISTRY_CHARS = 2_097_152;
/** Learned values shorter than this (and digit-only ones) match only as whole words, so `abcd` never hides part of `abcdef`. */
const WHOLE_WORD_BELOW = 8;

export class RegistryFullError extends Error {
  constructor() {
    super("redaction registry is full");
    this.name = "RegistryFullError";
  }
}

/**
 * Checks that every credential captured by an HTTP rule fits in the registry. Fails closed if one exceeds the limit.
 */
export function registrable(found: Finding[]): Finding[] {
  for (const { span, capture, decoded = "" } of found) {
    if (capture && Math.max(span[1] - span[0], decoded.length) > MAX_VALUE_LENGTH) throw new RegistryFullError();
  }
  return found;
}

/**
 * What the text rules found in a header or form value, as `registrable`. An unquoted run may hold text glued after its
 * credential, so only its start counts; the credentials glued into it are findings of their own.
 */
export function registrableIn(text: string, found: Finding[], work: Work): Finding[] {
  registrable(found.filter(({ runs }) => !runs));
  for (const { span, runs, decoded } of found) {
    if (!runs || Math.max(span[1] - span[0], decoded?.length ?? 0) <= MAX_VALUE_LENGTH) continue;
    work.step(span[1] - span[0] + (decoded?.length ?? 0));
    for (const value of [text.slice(span[0], span[1]), decoded ?? ""]) if (valueStart(value).length > MAX_VALUE_LENGTH) throw new RegistryFullError();
  }
  return found;
}

function encodeComponent(text: string): string | undefined {
  try {
    return encodeURIComponent(text);
  } catch {
    // A lone surrogate has no percent-encoded spelling.
    return undefined;
  }
}

/** Most JSON string layers a value is recorded under (a value in JSON in a JSON string in a log line). */
const JSON_LAYERS = 3;
// Characters some JSON encoders write as `\uXXXX` (.NET's default encoder, Go's HTML-safe encoding).
const HTML_SAFE = /\\"|[<>&'+]/g;
const hex4 = (char: string): string => char.charCodeAt(0).toString(16).padStart(4, "0");
const lowerPercent = (text: string): string => text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());

/** One JSON string layer: the text JSON-escaped, without its quotes. */
const jsonLayer = (text: string): string => JSON.stringify(text).slice(1, -1);
/** One layer written by an HTML-safe encoder: `<`, `>`, `&`, `'`, `+` and `"` as `\uXXXX` (upper or lower hex). */
const htmlSafeLayer = (upper: boolean) => (text: string): string =>
  jsonLayer(text).replace(HTML_SAFE, (match) => {
    const code = hex4(match === '\\"' ? '"' : match);
    return `\\u${upper ? code.toUpperCase() : code}`;
  });
/** One layer written by Go's `encoding/json`: `<`, `>`, `&`, U+2028 and U+2029 as lowercase `\u` escapes, nothing else. */
const goLayer = (text: string): string => jsonLayer(text).replace(/[<>&\u2028\u2029]/g, (char) => `\\u${hex4(char)}`);
/** One layer that also writes every non-ASCII character as `\uXXXX` (Python's `json.dumps`; the HTML-safe encoders). */
const asciiOnlyLayer = (upper: boolean) => (text: string): string =>
  (upper ? htmlSafeLayer(true)(text) : jsonLayer(text)).replace(/[\u0080-\uffff]/g, (char) => `\\u${upper ? hex4(char).toUpperCase() : hex4(char)}`);
/** One layer that also escapes `/` as `\/` (PHP's `json_encode` default), on top of a plain or ASCII-only layer. */
const slashesLayer = (layer: (text: string) => string) => (text: string): string => layer(text).replace(/\//g, "\\/");
/** Longest value recorded under every encoder at every layer; a longer one gets the deeper layers of plain JSON only. */
const MAX_LAYERED_LENGTH = 4_096;
/** Each encoder a value may be serialized with; a value serialized again goes through the same one. */
const ENCODERS: readonly ((text: string) => string)[] = [
  jsonLayer, htmlSafeLayer(true), htmlSafeLayer(false), asciiOnlyLayer(false), asciiOnlyLayer(true), slashesLayer(jsonLayer),
  slashesLayer(asciiOnlyLayer(false)), goLayer,
];
/**
 * The encoders recorded past the first layer: plain JSON, Go's `encoding/json` and .NET's default encoder (HTML-safe and
 * non-ASCII, uppercase hex). The others are recorded one layer deep, which keeps a value's spellings near what fits the
 * registry.
 */
const LAYERED = new Set([jsonLayer, goLayer, ENCODERS[4]]);

/**
 * The spellings a value takes in text: as written; JSON-escaped by each encoder above (plain, HTML-safe with
 * `\u0022`-style escapes, ASCII-only, escaped slashes, Go's), plain JSON and the Go and .NET encoders up to three layers deep
 * (a value in JSON in a JSON string in a log line; past 4,096 characters only plain JSON goes past the first layer); percent-encoded, form-encoded (`+` for a space, and the stricter `URLSearchParams` form), each also with
 * lowercase hex.
 */
export function spellingsOf(text: string): string[] {
  const forms = [text];
  // Past the first layer, an escape-heavy encoder's spellings grow fast (`<` is six characters in one layer, seven in
  // the next): only plain JSON goes deeper for a long value, so a value at the length limit still fits the registry.
  const deep = text.length <= MAX_LAYERED_LENGTH;
  for (const encode of ENCODERS) {
    const layers = encode === jsonLayer || (deep && LAYERED.has(encode)) ? JSON_LAYERS : 1;
    for (let layer = 0, current = text; layer < layers; layer += 1) {
      const escaped = encode(current);
      if (escaped === current) break;
      forms.push((current = escaped));
    }
  }
  const encoded = encodeComponent(text);
  if (encoded !== undefined) {
    const form = new URLSearchParams([["", text]]).toString().slice(1);
    for (const spelling of [encoded, encoded.replace(/%20/g, "+"), form]) forms.push(spelling, lowerPercent(spelling));
  }
  return [...new Set(forms)];
}

/**
 * The value a written capture stands for, with up to three JSON escaping layers removed (`ab\/cd`, `\u0041bc`), so a
 * later echo written plainly is hidden too. Only layers that parse are removed.
 */
export function unescapedForms(written: string): string[] {
  const forms: string[] = [];
  let current = written;
  for (let layer = 0; layer < JSON_LAYERS && current.includes("\\"); layer += 1) {
    try {
      const parsed: unknown = JSON.parse(`"${current}"`);
      if (typeof parsed !== "string" || parsed === current) break;
      forms.push((current = parsed));
    } catch {
      break;
    }
  }
  return forms;
}

/** Most characters of a long apostrophe value's spellings built into an automaton: four of the longest value. */
const MAX_LONG_SPELLINGS = 4 * MAX_VALUE_LENGTH;

interface Level {
  values: Map<string, boolean>;
  chars: number;
  automaton: Automaton;
}

/**
 * The values are kept in levels of growing size, each with its own automaton (a logarithmic method): new values form
 * a small level, merged into the one below only when it grows as large. Each character is rebuilt at most once per
 * level, so learning values one clean at a time costs about n log n in total rather than n squared. Builds are bounded
 * by the registry's size cap, not by the work limit of the clean that happens to trigger one, so a merge never makes a
 * short clean fail closed.
 */
export class Registry {
  private readonly values = new Map<string, boolean>();
  private fresh = new Map<string, boolean>();
  private levels: Level[] = [];
  /** Spellings of long values, each looked for on its own: building them into an automaton would take too long. */
  private readonly apart = new Set<string>();
  /** Values registered for whole-value matching. */
  private readonly whole = new Set<string>();
  private chars = 0;

  get size(): number {
    return this.values.size;
  }

  /**
   * Records a value and its spellings. A value the caller supplies (`exact`) is matched anywhere at any length; a value
   * learned from text is recorded only at `min` or more characters (four, unless a rule is certain of a shorter one),
   * and a short or digit-only one matches whole words only. Of a `long` one, the spellings past `MAX_LONG_SPELLINGS` are kept apart from the automatons. Returns whether the value was recorded.
   */
  add(value: string, work: Work, exact = false, long = false, min = exact ? 1 : MIN_VALUE_LENGTH): boolean {
    if (value.length < Math.max(1, min) || value.length > MAX_VALUE_LENGTH) return false;
    const forms = spellingsOf(value);
    let left = long ? MAX_LONG_SPELLINGS : Infinity;
    const apart = new Set<string>();
    let added = 0;
    for (const form of forms) {
      work.step(form.length);
      if (form.length > left) apart.add(form);
      else left -= form.length;
      if (!this.values.has(form) && !this.apart.has(form)) added += form.length;
    }
    // Checked before anything is recorded, so a rejected value leaves the registry as it was.
    if (this.chars + added > MAX_REGISTRY_CHARS) throw new RegistryFullError();
    this.chars += added;
    for (const form of forms) {
      if (apart.has(form)) {
        if (!this.values.has(form)) this.apart.add(form);
        continue;
      }
      const bounded = !exact && (form.length < WHOLE_WORD_BELOW || /^\d+$/.test(form));
      // A spelling first seen whole-word-only and later as one that matches anywhere is upgraded.
      if (!this.values.has(form) || (this.values.get(form) && !bounded)) {
        this.values.set(form, bounded);
        this.fresh.set(form, bounded);
        this.apart.delete(form);
      }
    }
    return true;
  }

  /** Registers a short credential for whole-value matching. */
  addWhole(value: string): void {
    if (value === "" || value.length >= MIN_VALUE_LENGTH || this.whole.has(value)) return;
    if (this.chars + value.length > MAX_REGISTRY_CHARS) throw new RegistryFullError();
    this.chars += value.length;
    this.whole.add(value);
  }

  /** Whether the registry has any whole-value entries. */
  get hasWhole(): boolean {
    return this.whole.size > 0;
  }

  /** Whether the whole value of a header or form field is a credential recorded with `addWhole`. */
  isWhole(value: string): boolean {
    return this.whole.has(value);
  }

  /** The spans of every known value in text. */
  spans(text: string, work: Work): Span[] {
    this.settle();
    const spans: Span[] = [];
    // Appended one by one: a text can hold more spans than a call takes arguments.
    for (const level of this.levels) for (const span of spansOf(text, level.automaton, work)) spans.push(span);
    for (const form of this.apart) for (const span of occurrencesOf(text, form, work)) spans.push(span);
    return spans;
  }

  /** Builds the automaton levels for values added since the last build. */
  settle(): void {
    if (this.fresh.size === 0) return;
    const values = this.fresh;
    let chars = 0;
    for (const form of values.keys()) chars += form.length;
    this.fresh = new Map();
    // Merge down while the new level is at least as large as the one below it.
    while (this.levels.length > 0 && this.levels[this.levels.length - 1].chars <= chars) {
      const below = this.levels.pop()!;
      for (const [form, bounded] of below.values) if (!values.has(form)) values.set(form, bounded);
      chars += below.chars;
    }
    this.levels.push({ values, chars, automaton: buildAutomaton(values) });
  }

  clear(): void {
    this.values.clear();
    this.fresh.clear();
    this.apart.clear();
    this.whole.clear();
    this.levels = [];
    this.chars = 0;
  }
}
