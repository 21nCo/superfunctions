/**
 * Escaped spellings: one decoded layer of the escapes a serializer writes for a key's letters (`password`,
 * `\x70assword`), plus the two case folds that turn a non-ASCII letter into an ASCII key letter (U+017F `ſ` to `s`,
 * U+212A Kelvin sign to `k`). From LogFn's escaped-character mapping (`next:logfn/.../default-redaction.ts`).
 *
 * Escapes of letters, digits, `_` and `-` are decoded (an escaped fold letter too, as its ASCII letter), a
 * once-escaped quote (`\u0022`) and an escaped slash (`\/`); an escaped line break or tab becomes a placeholder that
 * separates names. Backslash runs before quotes stay as written, so the escaping levels the value scanners count are
 * unchanged. The view maps each of its offsets back to the input, so every span found on it is a span of the input.
 */

import type { Work } from "../work.js";

export interface View {
  text: string;
  /**
   * The same text with each look-alike letter kept as its own character instead of the ASCII key letter it folds to
   * (offsets are equal); absent when nothing was folded. Names are read on `text`, values are remembered from this.
   */
  unfolded?: string;
  /** The input the view was decoded from. */
  source: string;
  /** Input offset of each view offset, plus the input length at the view's end; absent when nothing was decoded. */
  origin?: Int32Array;
}

const ESCAPE = /u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|([nrt])|(\/)/y;
const KEY_CHAR = /^[A-Za-z0-9_-]$/;
const FOLDS: Record<string, string> = { "\u017F": "s", "\u212A": "k" };
/** What an escaped line break or tab reads as: not a key character and not whitespace, so a value runs on through it. */
export const ESCAPED_SPACE = "\u0000";

/** The decoded view of text, or text itself when it holds no escape or fold. */
export function decodedView(text: string, work: Work): View {
  if (!/[\\\u017F\u212A]/.test(text)) return { text, source: text };
  const out: string[] = [];
  // The look-alike letters folded in `out`, by offset.
  const folded: [at: number, written: string][] = [];
  const origin: number[] = [];
  let i = 0;
  while (i < text.length) {
    work.step();
    const char = text[i];
    if (char !== "\\") {
      if (FOLDS[char]) folded.push([out.length, char]);
      out.push(FOLDS[char] ?? char);
      origin.push(i);
      i += 1;
      continue;
    }
    // A backslash run is read whole (linear). Before an escape letter the whole run is one escape at some JSON layer
    // (`\\u0070` in escaped JSON is still `p`); a quote is decoded only from a single backslash, so the escaping
    // levels the value scanners count stay as written.
    let run = 0;
    while (text[i + run] === "\\") run += 1;
    work.step(run);
    ESCAPE.lastIndex = i + run;
    const match = ESCAPE.exec(text);
    let decoded: string | undefined;
    let lookAlike: string | undefined;
    if (match?.[3]) decoded = ESCAPED_SPACE;
    // A JSON-escaped slash (`\/`, PHP's default) is read as `/` behind an odd backslash run, so a token holding one is
    // found whole; behind an even run the backslashes are literal.
    else if (match?.[4]) decoded = run % 2 === 1 ? "/" : undefined;
    else if (match) {
      // An escaped look-alike letter (`\u017F`, `\u212A`) is folded like a written one before it is tested.
      const written = String.fromCharCode(Number.parseInt(match[1] ?? match[2], 16));
      const letter = FOLDS[written] ?? written;
      if (KEY_CHAR.test(letter) || (run === 1 && (letter === '"' || letter === "'"))) decoded = letter;
      if (letter !== written) lookAlike = written;
    }
    if (match && decoded !== undefined) {
      if (lookAlike !== undefined) folded.push([out.length, lookAlike]);
      out.push(decoded);
      origin.push(i);
      i += run + match[0].length;
    } else {
      for (let k = 0; k < run; k += 1) {
        out.push("\\");
        origin.push(i + k);
      }
      i += run;
    }
  }
  origin.push(text.length);
  const view: View = { text: out.join(""), source: text, origin: Int32Array.from(origin) };
  if (folded.length > 0) {
    for (const [at, written] of folded) out[at] = written;
    view.unfolded = out.join("");
  }
  return view;
}

/** The decoded value of a view span, its look-alike letters as written. */
export function decodedValue(view: View, start: number, end: number): string {
  return (view.unfolded ?? view.text).slice(start, end);
}

/** Whether the view character at `index` was decoded from an escape (`\u0022`), not written as itself. */
export function isDecoded(view: View, index: number): boolean {
  return view.origin !== undefined && index + 1 < view.origin.length && view.origin[index + 1] - view.origin[index] > 1;
}

/** The input span of a view span. */
export function toInput(view: View, start: number, end: number): [number, number] {
  return view.origin ? [view.origin[start], view.origin[end]] : [start, end];
}
