/**
 * The known-value registry of one redaction context: secrets the caller already knows and values the rules capture
 * while cleaning. Each value is recorded with the spellings it takes when serialized into text (as written,
 * JSON-escaped, percent-encoded, form-encoded), so an echo of it is hidden wherever it appears. Started from ApiFn's
 * `createCredentialRegistry` (`apifn/core/src/redact.ts`). The registry never returns a value it holds.
 */

import { buildAutomaton, spansOf, type Automaton } from "./matcher.js";
import type { Span } from "./render.js";
import type { Work } from "./work.js";

/** Shortest value recorded; shorter ones are hidden only where a rule finds them. */
export const MIN_VALUE_LENGTH = 4;
/** Longest value recorded (64 KiB); a longer value is hidden only where a rule finds it. */
export const MAX_VALUE_LENGTH = 65_536;
/** Values shorter than this (and digit-only values) match only as whole words, so `abcd` never hides part of `abcdef`. */
const WHOLE_WORD_BELOW = 8;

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

/** The spellings a value takes in text: as written, JSON-escaped (up to three layers), percent- and form-encoded. */
export function spellingsOf(text: string): string[] {
  const encoded = encodeComponent(text);
  const forms = [text];
  for (let layer = 0, current = text; layer < JSON_LAYERS; layer += 1) {
    const escaped = JSON.stringify(current).slice(1, -1);
    if (escaped === current) break;
    forms.push((current = escaped));
  }
  if (encoded !== undefined) forms.push(encoded, encoded.replace(/%20/g, "+"));
  return [...new Set(forms)];
}

export class Registry {
  private readonly values = new Map<string, boolean>();
  private automaton: Automaton | undefined;
  private dirty = false;

  get size(): number {
    return this.values.size;
  }

  /** Records a value and its spellings; returns whether it was recordable. */
  add(value: string, work: Work): boolean {
    if (value.length < MIN_VALUE_LENGTH || value.length > MAX_VALUE_LENGTH) return false;
    for (const form of spellingsOf(value)) {
      work.step();
      const bounded = form.length < WHOLE_WORD_BELOW || /^\d+$/.test(form);
      // A spelling first seen whole-word-only and later as one that matches anywhere is upgraded.
      if (!this.values.has(form) || (this.values.get(form) && !bounded)) {
        this.values.set(form, bounded);
        this.dirty = true;
      }
    }
    return true;
  }

  /** The merged spans of every known value in text. */
  spans(text: string, work: Work): Span[] {
    if (this.values.size === 0) return [];
    if (this.dirty || !this.automaton) {
      // Rebuilt only after new values; its size is the values recorded, not the text being scanned.
      this.automaton = buildAutomaton(this.values);
      this.dirty = false;
    }
    return spansOf(text, this.automaton, work);
  }

  clear(): void {
    this.values.clear();
    this.automaton = undefined;
    this.dirty = false;
  }
}
