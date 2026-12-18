/**
 * The known-value registry of one redaction context: secrets the caller already knows and values the rules capture
 * while cleaning. Each value is recorded with the spellings it takes when serialized into text (see `spellingsOf`), so an echo of it is hidden wherever it appears. Started from ApiFn's
 * `createCredentialRegistry` (`apifn/core/src/redact.ts`). The registry never returns a value it holds.
 */

import { buildAutomaton, spansOf, type Automaton } from "./matcher.js";
import type { Span } from "./render.js";
import type { Work } from "./work.js";

/** Shortest value learned from text; shorter ones are hidden only where a rule finds them. */
export const MIN_VALUE_LENGTH = 4;
/** Longest value recorded (64 KiB); a longer learned value is hidden only where a rule finds it. */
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

/**
 * The spellings a value takes in text: as written; JSON-escaped (up to three layers, and with the HTML-safe `\u0022`
 * escapes); percent-encoded, form-encoded (`+` for a space, and the stricter `URLSearchParams` form), each also with
 * lowercase hex.
 */
export function spellingsOf(text: string): string[] {
  const forms = [text];
  for (let layer = 0, current = text; layer < JSON_LAYERS; layer += 1) {
    const escaped = JSON.stringify(current).slice(1, -1);
    if (escaped === current) break;
    forms.push((current = escaped));
  }
  const json = JSON.stringify(text).slice(1, -1);
  const htmlSafe = (upper: boolean) =>
    json.replace(HTML_SAFE, (match) => {
      const code = hex4(match === '\\"' ? '"' : match);
      return `\\u${upper ? code.toUpperCase() : code}`;
    });
  // Python's `json.dumps` writes every non-ASCII character as `\uXXXX`; the HTML-safe encoders do too.
  const asciiOnly = (upper: boolean) =>
    (upper ? htmlSafe(true) : json).replace(/[\u0080-\uffff]/g, (char) => `\\u${upper ? hex4(char).toUpperCase() : hex4(char)}`);
  // PHP's `json_encode` also escapes `/` as `\/` by default.
  const slashes = (form: string) => form.replace(/\//g, "\\/");
  forms.push(htmlSafe(true), htmlSafe(false), asciiOnly(false), asciiOnly(true), slashes(json), slashes(asciiOnly(false)));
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
  private chars = 0;

  get size(): number {
    return this.values.size;
  }

  /**
   * Records a value and its spellings. A value the caller supplies (`exact`) is matched anywhere at any length; a value
   * learned from text is recorded only at four or more characters, and a short or digit-only one matches whole words
   * only. Returns whether the value was recorded.
   */
  add(value: string, work: Work, exact = false): boolean {
    if (value.length === 0 || value.length > MAX_VALUE_LENGTH || (!exact && value.length < MIN_VALUE_LENGTH)) return false;
    const forms = spellingsOf(value);
    let added = 0;
    for (const form of forms) {
      work.step(form.length);
      if (!this.values.has(form)) added += form.length;
    }
    // Checked before anything is recorded, so a rejected value leaves the registry as it was.
    if (this.chars + added > MAX_REGISTRY_CHARS) throw new RegistryFullError();
    this.chars += added;
    for (const form of forms) {
      const bounded = !exact && (form.length < WHOLE_WORD_BELOW || /^\d+$/.test(form));
      // A spelling first seen whole-word-only and later as one that matches anywhere is upgraded.
      if (!this.values.has(form) || (this.values.get(form) && !bounded)) {
        this.values.set(form, bounded);
        this.fresh.set(form, bounded);
      }
    }
    return true;
  }

  /** The spans of every known value in text. */
  spans(text: string, work: Work): Span[] {
    this.settle();
    const spans: Span[] = [];
    // Appended one by one: a text can hold more spans than a call takes arguments.
    for (const level of this.levels) for (const span of spansOf(text, level.automaton, work)) spans.push(span);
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
    this.levels = [];
    this.chars = 0;
  }
}
