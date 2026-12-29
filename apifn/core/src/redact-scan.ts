/**
 * The Layer 2 scanning helpers of the ApiFn redaction engine (API-41): key tokens and separators, quote masks,
 * bracket balance, line bounds, multipart part ends, an XML element's own close, and URL tokens and their trimming.
 * Split from redact.ts, which owns the passes. Every function is linear (bounded lookahead, a shared work budget).
 */

import { isWordCode } from "./redact-automaton.js";
import { REDACTED } from "./redact-keys.js";
import { MARKERS } from "./redact-syntax.js";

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
  // An element named by the key (<password>, <ns:Password attr="x">), whatever whitespace follows the name: its content follows the start tag.
  // A namespace prefix is any run of XML name characters; one still running at the bound is not ruled out (fail closed: a tag).
  const nameChar = (c: string | undefined): boolean => c !== undefined && /[^\s<>"'=/:;,&]/.test(c);
  let k = start - 2;
  while (k >= 0 && k > start - 64 && nameChar(text[k])) k -= 1;
  const tag = text[start - 1] === "<" || (text[start - 1] === ":" && (text[k] === "<" || (k === start - 64 && nameChar(text[k]))));
  // A command-line flag (--password value) or a tab-separated pair (token<TAB>value).
  if (!tag && (text[end] === "\t" || (text[start] === "-" && text[end] === " " && /[^\s-]/.test(text[end + 1] ?? "")))) return end + 1;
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
  if (tag) {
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
    // No > in the window while the text goes on: the start tag is not read here, so the value starts at the name and
    // the caller reads the tag with the element (fail closed, as elementClose does).
    if (first >= 0 || end + 256 < text.length) {
      if (out) out.element = true;
      return first >= 0 ? first + 1 : end;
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

const isNameChar = (c: string): boolean => /[\p{L}\p{M}\p{N}\p{Cs}_.:\u00B7-]/u.test(c);
export const XML_ATTRIBUTE = /[\t\r\n ]+([^\s<>=/'"]+)(?:[\t\r\n ]*=[\t\r\n ]*(?:"([^"]*)"|'([^']*)'|((?:[^\s<>/'"]|\/(?!>))+)|(["'])))?/y;

/** Content an element's close is never read inside: a comment, a CDATA section, a processing instruction. */
const LITERALS: ReadonlyArray<readonly [string, string]> = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<?", "?>"],
];

/** Attribute values in self-closing or empty elements with a credential local name. */
export function emptyElementAttributes(text: string, credential: (name: string) => boolean,
  confirmCut?: (name: string, start: number, end: number) => boolean, embedded = false): Array<[number, number, string?]> {
  const attribute = new RegExp(XML_ATTRIBUTE);
  const cut = /(?:([^\r\n<>]*>)|[^<]*?(?:=>?|:|%3[aAdD]))[\t ]*\[REDACTED\](?=[\r\n]|$)/y;
  const close = /[\t\r\n ]*(\/?>)/y;
  const endTag = /[\t\r\n ]*>/y;
  const ranges: Array<[number, number, string?]> = [];
  for (let open = text.indexOf("<"); open >= 0; open = text.indexOf("<", open + 1)) {
    const literal = LITERALS.find(([start]) => text.startsWith(start, open));
    if (literal) {
      const end = text.indexOf(literal[1], open + literal[0].length);
      if (end < 0) break;
      open = end + literal[1].length - 1;
      continue;
    }
    let at = open + 1;
    while (at < text.length && isNameChar(text[at])) at += 1;
    if (at === open + 1) continue;
    const name = text.slice(open + 1, at);
    const local = name.slice(name.lastIndexOf(":") + 1);
    const sensitive = credential(local);
    const nameEnd = at;
    const values: Array<[number, number, string]> = [];
    let dangling = false;
    let cutAt = -1;
    let unparsedCut = false;
    attribute.lastIndex = at;
    for (let match; (match = attribute.exec(text)); ) {
      at = attribute.lastIndex;
      const [, , double, single, bare, quote] = match;
      dangling = quote !== undefined;
      const value = double ?? single ?? bare;
      const end = at - (bare === undefined ? 1 : 0);
      if (!sensitive) {
        if (dangling) break;
        if (value?.includes("<")) values.push([end - value.length, end, local]);
        continue;
      }
      const source = dangling ? text : value ?? "";
      cut.lastIndex = dangling ? at : 0;
      const cutMatch = cutAt < 0 && bare === undefined ? cut.exec(source) : null;
      // A quoted value's boundary is followed by its quote, so it cannot end a cut.
      if (cutMatch && (cut.lastIndex < source.length || (dangling && !embedded))) {
        cutAt = dangling ? cut.lastIndex : end - source.length + cut.lastIndex;
        // A greater-than inside a quoted value is data. A marker after it cannot close the tag.
        unparsedCut = cutMatch[1] !== undefined && !cutMatch[1].endsWith("=>");
      }
      if (cutAt < 0 && bare?.endsWith(REDACTED) && ((!embedded && at === text.length) || isLineBreak(text.charCodeAt(at)))) {
        cutAt = at;
        unparsedCut = bare !== REDACTED;
      }
      if (dangling) break;
      if (value !== undefined) values.push([end - value.length, end, local]);
    }
    close.lastIndex = at;
    const end = !dangling ? close.exec(text) : null;
    if (!sensitive) {
      open = end ? close.lastIndex - 1 : nameEnd - 1;
      // Read XML in a quoted value inside that value's bounds. Each nesting level loses one kind of quote.
      if (end) for (const [start, stop] of values) {
        const confirm = confirmCut && ((name: string, from: number, to: number) => confirmCut(name, start + from, start + to));
        for (const [from, to, name] of emptyElementAttributes(text.slice(start, stop), credential, confirm, true)) {
          ranges.push([start + from, start + to, name]);
        }
      }
      continue;
    }
    const boundary = end ? close.lastIndex - 1 : cutAt >= 0 ? ~cutAt : tagEnd(text, dangling ? at - 1 : at);
    if (boundary === undefined || boundary < 0) {
      open = (boundary === undefined ? text.length : ~boundary) - 1;
      const maskedValue = text.startsWith(REDACTED, at) && (!embedded || (at + REDACTED.length === text.length
        && values.every(([from, to]) => MARKERS.includes(text.slice(from, to)))));
      const unfinished = cutAt < 0 && (values.length > 0 || (dangling && (!embedded || at < text.length))) && !maskedValue;
      if (unparsedCut || (unfinished && (embedded || !confirmCut))) ranges.push([nameEnd, open + 1]);
      else if (confirmCut) {
        for (const range of values) if (confirmCut(local, range[0], range[1])) ranges.push(range);
      }
      continue;
    }
    open = boundary;
    const closing = `</${name}`;
    endTag.lastIndex = open + 1 + closing.length;
    if (text[open - 1] !== "/" && !(text.startsWith(closing, open + 1) && endTag.test(text))) continue;
    if (end) for (const range of values) ranges.push(range);
    else if (!confirmCut) ranges.push([nameEnd, open]);
  }
  return ranges;
}

/** The index of > outside quoted values, the complement of the index of < outside quotes, or undefined at end of text. */
function tagEnd(window: string, j: number): number | undefined {
  let quote = "";
  for (let k = j; k < window.length; k += 1) {
    const c = window[k];
    if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return k;
    else if (c === "<") return ~k;
  }
  return undefined;
}

/**
 * Where an element's content ends, in a window that starts at the element's own start tag (<password ...>), read by
 * one tokenizer so the start tag, starts and closes come from the same reading: the start tag's quoted attribute
 * values are read whole (hint="a> </password>"), a comment, CDATA section or processing instruction is content, a
 * self-closing tag (<name/>, <name />) does not nest, and only a tag of the exact name (own) nests or closes it.
 * Returns the start tag's > and the index of the real close (or of the / of a start tag that closes itself). Undefined (fail
 * closed) when no close is found in the window, a quote, comment, CDATA section or instruction is left open, a
 * declaration (<!x) appears, or an own-name tag is not read whole (an attributed close, a broken start). Linear.
 */
export function elementClose(window: string, own: string): { tagEnd: number; close: number } | undefined {
  if (!window.startsWith(`<${own}`)) return undefined;
  const startEnd = tagEnd(window, own.length + 1);
  if (startEnd === undefined || startEnd < 0) return undefined;
  const attributes = window.slice(own.length + 1, startEnd);
  if (attributes !== "" && !/^[\s/]/.test(attributes)) return undefined;
  if (attributes.endsWith("/")) return { tagEnd: startEnd, close: startEnd - 1 };
  let depth = 0;
  let i = window.indexOf("<", startEnd + 1);
  while (i >= 0) {
    const [opener, literal] = LITERALS.find(([start]) => window.startsWith(start, i)) ?? ["", ""];
    if (literal !== "") {
      const end = window.indexOf(literal, i + opener.length);
      if (end < 0) return undefined;
      i = window.indexOf("<", end + literal.length);
      continue;
    }
    // Any other markup declaration (<!DOCTYPE, <!x) is not element content: the close cannot be established.
    if (window[i + 1] === "!") return undefined;
    const closing = window[i + 1] === "/";
    const nameStart = i + (closing ? 2 : 1);
    let j = nameStart;
    while (j < window.length && isNameChar(window[j])) j += 1;
    if (j === nameStart) {
      i = window.indexOf("<", i + 1);
      continue;
    }
    // The tag's attributes up to its > (a quoted value whole), stopping at a < outside quotes.
    const k = tagEnd(window, j);
    // A tag left open before the next < (<x broken </password>): the close cannot be established.
    if (k === undefined || k < 0) return undefined;
    const end = k;
    const mine = window.slice(nameStart, j) === own;
    const rest = window.slice(j, end);
    const whole = k >= 0 && (closing ? /^\s*$/.test(rest) : rest === "" || /^[\s/]/.test(rest));
    if (mine && !whole) return undefined;
    if (mine && closing) {
      if (depth === 0) return { tagEnd: startEnd, close: i };
      depth -= 1;
    } else if (mine && !rest.endsWith("/")) depth += 1;
    i = window.indexOf("<", end);
  }
  return undefined;
}

const isSchemeCode = (c: number): boolean => (isWordCode(c) && c !== 95) || c === 43 || c === 46 || c === 45;
const isTokenStop = (c: number): boolean => c === 32 || isLineBreak(c);

/**
 * A URL token found in free text: [start, end) of a token (from scheme: or a pair of slashes to a space or line
 * break; schemeLess for the latter; relative for a path), or, with cut set, an authority that runs to the end of the line
 * with the next line starting at @ (userinfo cut by a line break), whose [cut, end) the caller masks.
 */
export interface UrlToken {
  start: number;
  end: number;
  schemeLess: boolean;
  /** A root- or dot-relative path (/cb/x, ../x) after a boundary: read against a base and emitted relative. */
  relative?: boolean;
  cut?: number;
}

/** Pass 3's tokenizer: the URL tokens in text, in order, each read into a ledger as redactUrl reads it. Linear. */
export function urlTokens(text: string): UrlToken[] {
  const edits: UrlToken[] = [];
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
    } else if ((c === 46 || c === 47) && /[\s"'=(<,]/.test(text[i - 1] ?? " ") && /^\.{0,2}\/(?![\\/\s])/.test(text.slice(i, i + 4))) {
      let end = i;
      while (end < text.length && !isTokenStop(text.charCodeAt(end))) end += 1;
      edits.push({ start: i, end: i + trimUrlToken(text.slice(i, end)).length, schemeLess, relative: true });
      i = end;
      continue;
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
      edits.push({ start: i, end: termAt, schemeLess, cut: authority });
      i = termAt;
      continue;
    }
    // Every token, with or without a query, fragment or userinfo: its decoded and dot-resolved views hold known values too.
    if (token !== "") edits.push({ start: i, end: i + token.length, schemeLess });
    i = Math.max(end, i + 1);
  }
  return edits;
}
