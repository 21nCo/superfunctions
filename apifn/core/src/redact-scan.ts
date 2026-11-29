/**
 * The Layer 2 scanning helpers of the ApiFn redaction engine (API-41): key tokens and separators, quote masks,
 * bracket balance, line bounds, multipart part ends and URL token trimming. Split from redact.ts, which owns the
 * passes. Every function is linear (bounded lookahead, a shared work budget).
 */

import { isWordCode } from "./redact-automaton.js";

/** How far back an opener or a multipart boundary is looked for. */
export const SCAN_BACK_LIMIT = 16_384;

export function isKeyCode(c: number): boolean {
  return isWordCode(c) || c === 45 || c === 46 || c === 43 || c === 33 || c === 35 || c === 36 || c === 37 || c === 42 || c === 94 || c === 96 || c === 124 || c === 126;
}

export const isLineBreak = (c: number): boolean => c === 10 || c === 13;
const OPENERS = "([{<";
const CLOSERS = ")]}>";

/** Length of a backslash run (at most 64, so callers stay linear) plus u+4 hex at i (an escaped character), or 0. */
export function escapeLength(text: string, i: number): number {
  let j = i;
  while (text.charCodeAt(j) === 92 && j - i < 64) j += 1;
  return j > i && /^u[0-9a-fA-F]{4}/.test(text.slice(j, j + 5)) ? j - i + 5 : 0;
}

export const escapedChar = (text: string, i: number, length: number): string =>
  String.fromCharCode(Number.parseInt(text.slice(i + length - 4, i + length), 16));

/** End of the key token starting at i: key characters, \uXXXX escapes of them and [segment] groups. */
export function tokenEnd(text: string, i: number): number {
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

/**
 * End of the separator after a key (closing quotes and space, then : = => %3D %3A, or > of a tag), or -1. A non-empty
 * element start tag sets out.element (when a quote makes its end ambiguous, the value starts after the first >), and
 * the caller masks through the element's content (fail closed).
 */
export function separatorEnd(text: string, start: number, end: number, out?: { element?: boolean }): number {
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
    // The tag ends at the first > outside a quoted attribute value (attr="a>b"); /> closes an empty element. When a
    // quote spans a > (a quoted attr="a>b", a stray apostrophe, a quote left open in the bound) the end is ambiguous:
    // the value starts after the first > and runs through the element's content (out.element).
    let quote = "";
    let first = -1;
    for (let j = end; j < Math.min(text.length, end + 256); j += 1) {
      if (text[j] === ">" && first < 0) first = j;
      if (quote !== "") quote = text[j] === quote ? "" : quote;
      else if (text[j] === '"' || text[j] === "'") quote = text[j];
      else if (text[j] === ">" && j === first) {
        if (text[j - 1] === "/") return -1;
        // A non-empty element: its content may span lines, so the caller masks through its own closing tag.
        if (out) out.element = true;
        return j + 1;
      }
      // A quoted attribute holding > then /> with no markup between (hint="a>b"/>) is an empty element.
      else if (text[j] === ">") {
        if (text[j - 1] === "/" && !text.slice(first, j).includes("<")) return -1;
        break;
      }
    }
    // Ambiguous: a / before the first > may sit inside the quote (hint="a/>b"), so it does not make the tag empty.
    if (first >= 0) {
      if (out) out.element = true;
      return first + 1;
    }
  }
  return -1;
}

export function lineStartOf(text: string, i: number): number {
  let j = i;
  while (j > 0 && !isLineBreak(text.charCodeAt(j - 1))) j -= 1;
  return j;
}

export function lineEndOf(text: string, i: number): number {
  let j = i;
  while (j < text.length && !isLineBreak(text.charCodeAt(j))) j += 1;
  return j;
}

/** Marks characters inside quoted strings; strings end at a line break and an apostrophe between letters is not a quote. */
export function quoteMask(text: string): Uint8Array {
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

export class Budget {
  constructor(public left: number) {}
  spend(): boolean {
    this.left -= 1;
    return this.left >= 0;
  }
}

/** The innermost unclosed opener before from, or -1 (none within the scan limit, or a mismatched pair). */
export function openerBefore(text: string, from: number, mask: Uint8Array | null, budget: Budget): number {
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
export function closerAfter(text: string, o: number, mask: Uint8Array | null, budget: Budget): number {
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
export function balancedEnd(text: string, start: number, end: number, mask: Uint8Array): number {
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

/** "--" and a boundary of at most 70 characters (RFC 2046). */
const MAX_BOUNDARY_LINE = 72;

/**
 * A name that ends its line names the lines that follow (a multipart part header): they are redacted up to the
 * part's own boundary line, found as the nearest earlier line starting with "--", or to the end of the text.
 */

export function partEnd(text: string, lineStart: number, lineEnd: number): number {
  let boundary: string | undefined;
  for (let end = lineStart - 1, scanned = 0; end > 0 && scanned < SCAN_BACK_LIMIT && boundary === undefined; ) {
    while (end > 0 && isLineBreak(text.charCodeAt(end - 1))) end -= 1;
    const start = lineStartOf(text, end);
    const line = text.slice(start, end);
    if (/^--\S+$/.test(line)) boundary = line;
    scanned += end - start + 1;
    end = start;
  }
  // RFC 2046 caps a boundary at 70 characters: past that the part runs to the end (no costly verification per match).
  if (boundary === undefined || boundary.length > MAX_BOUNDARY_LINE) return text.length;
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
    // A boundary line starts a line: the search resumes on the next line, so no candidate is verified twice.
    const next = lineEndOf(text, start);
    if (next >= text.length) return text.length;
    from = next + 1;
  }
  return text.length;
}

/** Length of an escaped quote (\\u0022 or \\u0027, any backslash run) ending at i, or 0. */
export function escapedQuoteBefore(text: string, i: number): number {
  const from = Math.max(0, i - 12);
  const match = /\\+u00(?:22|27)$/i.exec(text.slice(from, i));
  return match ? match[0].length : 0;
}

const BRACKETS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Drops trailing punctuation from a URL token; a closing bracket stays when the token opened more than it closed before it. */
export function trimUrlToken(token: string): string {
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
