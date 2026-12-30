/**
 * Layer 2 text spans (moved from redact.ts with no behavior change): the keyword, name/value and multipart span
 * finder over free text, and the span and edit helpers the text passes share.
 */
import {
  Budget,
  balancedEnd,
  closerAfter,
  elementClose,
  escapeLength,
  escapedChar,
  escapedQuoteBefore,
  isKeyCode,
  isLineBreak,
  lineEndOf,
  lineStartOf,
  openerBefore,
  partEnd,
  quoteMask,
  separatorEnd,
  tokenEnd,
  XML_ATTRIBUTE,
} from "./redact-scan.js";
import {
  BARE_WORDS,
  REDACTED,
  NAME_KEYS,
  decodeEscapes,
  isBaseBodyKey,
  isTextKeyword,
  isTokenShaped,
  normalize,
  percentDecode,
} from "./redact-keys.js";
import { KNOWN_AUTH_SCHEMES, MARKERS, REPEATED, TOO_DEEP, TOO_LARGE, WITHHELD } from "./redact-syntax.js";
export { MARKERS, REPEATED, TOO_DEEP, TOO_LARGE, WITHHELD };

/** Sorted ranges with every report marker in text cut out of them, so scrubbing a sanitized text changes nothing. */
export function withoutMarkers(text: string, ranges: Array<[number, number]>): Array<[number, number]> {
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
export function markerRanges(text: string): Array<[number, number]> {
  const markers: Array<[number, number]> = [];
  for (let at = text.indexOf(REDACTED.slice(0, 9)); at >= 0; at = text.indexOf(REDACTED.slice(0, 9), at + 1)) {
    const marker = MARKERS.find((item) => text.startsWith(item, at));
    if (marker !== undefined) markers.push([at, at + marker.length]);
  }
  return markers;
}

/** text with each report marker blanked to a space: what a masked span derives pieces from (a marker's words never are). */
export function blankMarkers(text: string): string {
  return applyEdits(text, markerRanges(text).map(([start, end]): [number, number, string] => [start, end, " "]));
}

export function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [start, end] of spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

export function applyEdits(text: string, edits: Array<[number, number, string]>): string {
  let out = "";
  let last = 0;
  for (const [start, end, replacement] of edits) {
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

/** A URL token's [start, end). */
export type UrlRange = [number, number];
export type ElementRange = [start: number, end: number, close?: number];

/**
 * Pass 2 spans: (a) keys with separators, (b) credential names in value position, (d) private keys, (e)
 * Bearer/Basic. A key inside a URL token is left to the structured URL pass, so a key after the token on the same
 * line is still found. Line starts and ends are cached, so the scan stays linear.
 */
/** A report marker ([REDACTED], [REDACTED: reason]) followed by & whitespace or the end. */
const MASKED_VALUE = /^\[REDACTED(?:: [a-z ]{1,50})?\](?=[&\s]|$)/;

export function keywordSpans(
  text: string, names: ReadonlySet<string>, urls: readonly UrlRange[] = [], elements: ElementRange[] = [],
  capture?: { auth?(scheme: string, token: string): void; explicit?(key: string, value: string, confirmed: boolean): void },
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const credential = (key: string, from: number, to: number, confirmed: boolean): void => {
    spans.push([from, to]);
    capture?.explicit?.(decodeEscapes(key), text.slice(from, to), confirmed);
  };
  let url = 0;
  let startFrom = 0;
  let startAt = 0;
  const lineStart = (i: number): number => {
    if (i < startFrom) return lineStartOf(text, i);
    for (; startFrom < i; startFrom += 1) if (isLineBreak(text.charCodeAt(startFrom))) startAt = startFrom + 1;
    return startAt;
  };
  let endFrom = -1;
  let endAt = -1;
  const lineEnd = (i: number): number => {
    if (i < endFrom || i > endAt) [endFrom, endAt] = [i, lineEndOf(text, i)];
    return endAt;
  };
  let mask: Uint8Array | undefined;
  const getMask = (): Uint8Array => (mask ??= quoteMask(text));
  const budget = new Budget(8 * text.length + 100_000);
  let covered = 0;
  let nameValueAt = -1;
  const memo = new Map<string, boolean>();
  const cached = (token: string, work: () => boolean): boolean => {
    let hit = memo.get(token);
    if (hit === undefined) {
      hit = work();
      if (memo.size < 10_000) memo.set(token, hit);
    }
    return hit;
  };

  const container = (nameStart: number, nameEnd: number): void => {
    if (nameStart < covered) return;
    const lineStartAt = lineStart(nameStart);
    const candidates = [openerBefore(text, nameStart, getMask(), budget), openerBefore(text, nameStart, null, budget)];
    const opener = Math.min(...candidates.map((o) => (o < 0 ? lineStartAt : o)));
    let start: number;
    let end: number;
    if (candidates.includes(opener) && opener >= 0) {
      start = opener + 1;
      end = Math.max(closerAfter(text, opener, getMask(), budget), closerAfter(text, opener, null, budget));
    } else {
      start = lineStartAt;
      const lineEndAt = lineEnd(nameEnd);
      end = /^[\s"';,]*$/.test(text.slice(nameEnd, lineEndAt)) ? partEnd(text, lineStartAt, lineEndAt) : balancedEnd(text, lineStartAt, lineEndAt, getMask());
    }
    if (budget.left < 0) end = text.length;
    spans.push([start, nameStart], [nameEnd, end]);
    covered = Math.max(covered, end);
  };

  let i = 0;
  let keyCovered = 0;
  // A covered element's own start tag (after its name, before its value): a key in it is still read (<password client_secret="V">).
  let ownTag: [number, number] = [0, 0];
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      // A backslash run is stepped over whole (an escape of a non-key character, or \n \t \r after it), never per backslash.
      const escape = escapeLength(text, i);
      if (escape === 0 || !isKeyCode(escapedChar(text, i, escape).charCodeAt(0))) {
        let run = i;
        while (text.charCodeAt(run) === 92) run += 1;
        i = escape > 0 ? i + escape : /[ntr]/.test(text[run] ?? "") ? run + 1 : run;
        continue;
      }
    } else if (!isKeyCode(c)) {
      i += 1;
      continue;
    }
    const end = tokenEnd(text, i);
    // A word longer than 256 characters is read by its last 256 (the base masked xxxtoken=V whatever its length).
    const start = end - i > 256 ? end - 256 : i;
    const word = i;
    i = Math.max(end, i + 1);
    const token = text.slice(start, end);
    const equals = text[end] === "=";
    const keyword = cached(equals ? `${token}=` : token, () => isTextKeyword(token, names, equals));
    const nameKey = NAME_KEYS.has(normalize(decodeEscapes(token)));
    const tag: { element?: boolean } = {};
    // A namespace prefix of a credential element's start or end tag (<token:password ...>) is never a key: the tag is the local name's.
    const local = (keyword || nameKey) && text[end] === ":" && (text[word - 1] === "<" || text.slice(word - 2, word) === "</") ? text.slice(end + 1, tokenEnd(text, end + 1)).slice(-256) : "";
    const prefix = local !== "" && cached(local, () => isTextKeyword(local, names, false));
    const separator = (keyword || nameKey) && !prefix ? separatorEnd(text, start, end, tag) : -1;
    while (url < urls.length && urls[url][1] <= start) url += 1;
    // A key inside a URL token is the structured URL pass's (it owns the token's values; a key after the token is still found),
    // except an element's start tag, which takes precedence (<ns:password>a?b</ns:password>; the caller gives the token way).
    if (keyword && separator >= 0 && !tag.element && url < urls.length && urls[url][0] <= start) continue;
    if (keyword && separator >= 0 && (start >= keyCovered || (start >= ownTag[0] && start < ownTag[1]))) {
      let valueStart = separator;
      while (text[valueStart] === " " || text[valueStart] === "\t") valueStart += 1;
      // A key=value whose value is exactly a marker up to & whitespace or the end is already masked (the base rule's
      // test), so a sanitized text redacted again keeps what follows it.
      const marked = text[end] === "=" && valueStart === end + 1 ? MASKED_VALUE.exec(text.slice(valueStart, valueStart + 64)) : null;
      if (marked) {
        keyCovered = Math.max(keyCovered, valueStart + marked[0].length);
        continue;
      }
      // A value the base rule masked (key=V for its body keys) is masked exactly as far as the base masked it: to the
      // first & or whitespace, URL and prose delimiters included (x;token=AbC/dEf9==), so &page=2 or a word after it
      // stays. A value that opens a quote or bracket, or is an auth scheme before its credential, keeps the fail-closed extent.
      const baseEnd = text[end] === "=" && valueStart === end + 1 && isBaseBodyKey(token) ? baseValueEnd(text, valueStart) : -1;
      // A value that starts with a marker (token=[REDACTED]V, redacted before) is judged by what follows the marker.
      if (baseEnd > valueStart && (text.startsWith(REDACTED, valueStart) || !/["'{[(<\\]/.test(text.slice(valueStart, baseEnd))) && !(KNOWN_AUTH_SCHEMES.has(text.slice(valueStart, baseEnd).toLowerCase()) && /^[ \t]+\S/.test(text.slice(baseEnd, baseEnd + 2)))) {
        credential(token, valueStart, baseEnd, true);
        keyCovered = Math.max(keyCovered, baseEnd);
        continue;
      }
      let valueEnd = lineEnd(valueStart);
      // An element's extent is its tokenizer's (below): the rest of the line is never read for it, so adjacent elements stay linear.
      if (!tag.element && /^[\s"'{[(<\\]*$/.test(text.slice(valueStart, valueEnd))) {
        let next = valueEnd;
        while (next < text.length && /\s/.test(text[next])) next += 1;
        if (next < text.length) valueEnd = lineEndOf(text, next);
      }
      if (!tag.element) valueEnd = balancedEnd(text, valueStart, valueEnd, getMask());
      // A start tag (an ambiguous one included): from its first > through the element's own closing tag (</password>,
      // </ns:Password>) as one tokenizer reads the start tag and content, nested elements of its name counted, found
      // within 640 characters of the tag; else through the rest of the text (the element's content has no known end:
      // fail closed). Bounded work per tag, and the scan skips what it masked.
      let closeEnd = 0;
      if (tag.element) {
        ownTag = [end, valueStart];
        // The opening element's qualified name as written (<ns:Password>): only a tag of that exact name nests or closes it.
        let open = start - 1;
        while (open > 0 && text[open] !== "<" && start - open < 320) open -= 1;
        // The window starts at the own start tag, so its quoted attributes are read with the content (hint="a> </password>").
        const element = text[open] === "<" ? elementClose(text.slice(open, open + 640), text.slice(open + 1, end)) : undefined;
        valueEnd = element === undefined ? text.length : Math.max(valueStart, open + element.close);
        // Content the tokenizer placed in the element is its value: a keyword-like word in it never widens the mask.
        // Its own close tag is markup, never a key (a prefix past separatorEnd's bound would read as a start tag).
        if (element !== undefined) [covered, closeEnd] = [Math.max(covered, valueEnd), text.indexOf(">", valueEnd) + 1];
        elements.push([start, Math.max(valueEnd, closeEnd), element === undefined ? undefined : open + element.close]);
        if (element !== undefined && open + element.tagEnd >= valueStart) {
          // An ambiguous start tag (a quoted > in it): the attribute text after its first > is masked up to the last
          // quote, and the content after the tag's real >, so the output's start tag still reads whole (idempotent).
          // A start tag longer than separatorEnd's window keeps its attributes (the value started at the name).
          const tagEnd = open + element.tagEnd;
          const attributes = text.slice(valueStart, tagEnd + 1); // the tag's own window, never the text before it (linear)
          const quote = valueStart + Math.max(attributes.lastIndexOf('"'), attributes.lastIndexOf("'"));
          if (quote > valueStart && text[separator - 1] === ">") spans.push([valueStart, quote]);
          if (valueEnd > tagEnd + 1) credential(token, tagEnd + 1, valueEnd, true);
          keyCovered = Math.max(valueEnd, tagEnd, closeEnd);
          continue;
        }
      }
      if (valueEnd > valueStart) {
        // A field at the start of a line (or in explicit markup) is stronger evidence than a key word in prose.
        let lead = word - 1;
        if (text[lead] === '"' || text[lead] === "'") lead -= 1;
        while (text[lead] === " " || text[lead] === "\t") lead -= 1;
        credential(token, valueStart, valueEnd, equals || tag.element === true || lead < 0 || isLineBreak(text.charCodeAt(lead)));
      }
      // Keep scanning inside the value for credential names in value position, but not for more keys.
      keyCovered = Math.max(valueEnd, closeEnd);
      continue;
    }
    if (keyword && separator >= 0) continue;
    if (nameKey && separator >= 0) {
      nameValueAt = separator;
      continue;
    }
    if (!keyword || BARE_WORDS.has(normalize(decodeEscapes(token)))) continue;
    // A credential name as a whole quoted string, a whole element, or the value of a name/key member.
    let nameStart = start;
    let nameEnd = end;
    const quote = text[start - 1];
    let ahead = end;
    while (text[ahead] === "\\") ahead += 1;
    if ((quote === '"' || quote === "'") && text[ahead] === quote) {
      nameStart = start - 1;
      while (nameStart > 0 && text[nameStart - 1] === "\\") nameStart -= 1;
      nameEnd = ahead + 1;
    } else if (escapedQuoteBefore(text, start) > 0 && /^\\+u00(?:22|27)/i.test(text.slice(end, end + 12))) {
      nameStart = start - escapedQuoteBefore(text, start);
      nameEnd = end + /^\\+u00(?:22|27)/i.exec(text.slice(end, end + 12))![0].length;
    } else if (
      !(text[start - 1] === ">" && text[end] === "<") &&
      !(nameValueAt >= 0 && start - nameValueAt <= 8 && /^[\s"'\\]*$/.test(text.slice(nameValueAt, start)))
    ) {
      continue;
    }
    container(nameStart, nameEnd);
  }

  // A block runs to its END line, or to the end of the text; the search resumes after it, so each part is scanned once.
  const begin = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY)-----/g;
  for (let match = begin.exec(text); match; match = begin.exec(text)) {
    const from = match.index + match[0].length;
    const close = text.indexOf(`-----END ${match[1]}-----`, from);
    spans.push([from, close < 0 ? text.length : close]);
    if (close < 0) break;
    begin.lastIndex = close;
  }
  const label = /\b(Bearer|Basic)[ \t]+/gi;
  let [inUrl, element] = [0, 0];
  const authToken = /[A-Za-z0-9\-._~+/]+=*/y;
  for (let match = label.exec(text); match; match = label.exec(text)) {
    const start = authToken.lastIndex = label.lastIndex;
    const token = authToken.exec(text)?.[0];
    // The rejected token may itself be a label. Resume at its start unless it is masked.
    if (!token || !isTokenShaped(token)) continue;
    // A label in another spelling than Bearer or Basic steps back where a field name stands directly before its value (my/token=V).
    const usual = match[1] === "Bearer" || match[1] === "Basic";
    if (!usual && token.endsWith("=") && isBaseBodyKey(token.slice(0, token.indexOf("="))) && /[^&\s]/.test(text[authToken.lastIndex] ?? " ")) continue;
    // A token may end in the next label (prefix/Bearer): that label is read as well.
    label.lastIndex = authToken.lastIndex - (/\b(?:Bearer|Basic)$/i.exec(token)?.[0].length ?? 0);
    while (inUrl < urls.length && urls[inUrl][1] < authToken.lastIndex) inUrl += 1;
    const [from, to] = urls[inUrl] ?? [Infinity, 0];
    while (element < elements.length && elements[element][1] <= from) element += 1;
    // It also leaves text beside an element in a URL token to that text's own reading, which needs the field names in it.
    if (usual || from > match.index || element >= elements.length || elements[element][0] >= to) spans.push([start, authToken.lastIndex]);
    capture?.auth?.(match[1], token);
  }
  return spans;
}

/** Where the base rule's value ([^&\s]+) starting at start ends: the first & or whitespace, or the end of the text. */
function baseValueEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && text[i] !== "&" && !/\s/.test(text[i])) i += 1;
  return i;
}

export function applySpans(text: string, spans: Array<[number, number]>): string {
  return spans.length === 0 ? text : applyEdits(text, mergeSpans(spans).map(([start, end]) => [start, end, REDACTED]));
}

const TAG_LABEL = /<\/?[\p{L}_][\p{L}\p{N}_.:-]{0,318}(?=[\s/>])/u;
/** A comment, CDATA section or processing instruction, or else a tag's name (as TAG_LABEL, or of any length). */
const LABEL = /<!--|<!\[CDATA\[|<\?|<(\/?)([\p{L}_][\p{L}\p{N}_.:-]{0,318})(?=[\s/>])/gu;
const FULL_LABEL = /<!--|<!\[CDATA\[|<\?|<(\/?)([\p{L}_:][\p{L}\p{M}\p{N}_.:\u00B7-]*)(?=[\s/>])/gu;
export const firstTagStart = (text: string): number => text.search(TAG_LABEL);

function* markupLabels(text: string, pairedClosers: boolean, fullAttributes = false, names: ReadonlySet<string> = new Set()): Generator<[string, number, number]> {
  const [open, unclosed] = [new Set<string>(), new Set<string>()];
  // Where the last comment, CDATA section or processing instruction ends, and the last quoted attribute value.
  let [sectionEnd, quotedEnd] = [0, 0];
  const tags = new RegExp(fullAttributes ? FULL_LABEL : LABEL);
  const attribute = fullAttributes && new RegExp(XML_ATTRIBUTE);
  for (let match; (match = tags.exec(text)); ) {
    const [label, closing, name] = match;
    if (name === undefined) {
      // A name collected from a value counts wherever it stands; a copy inside these sections is text, not a name.
      // With full attributes a comment or CDATA section is skipped wherever it opens, also in a processing instruction.
      if (!pairedClosers || ((!fullAttributes || label === "<?") && match.index < Math.max(sectionEnd, quotedEnd))) continue;
      const closer = label === "<!--" ? "-->" : label === "<?" ? "?>" : "]]>";
      const end = unclosed.has(closer) ? -1 : text.indexOf(closer, tags.lastIndex);
      if (fullAttributes && closer !== "?>") {
        if (end < 0) break;
        tags.lastIndex = end + closer.length;
      } else if (end < 0) unclosed.add(closer); // An opener that nothing closes starts no section.
      else sectionEnd = end + closer.length;
      continue;
    }
    // The tags of a credential element are read in a section too, so their names stay.
    const literal = match.index < sectionEnd && !isTextKeyword(name.slice(name.lastIndexOf(":") + 1), names);
    // The full attributes of a literal opener are still read past: a quoted value holds no tags.
    if (literal && (closing || !attribute)) continue;
    if (closing && pairedClosers && !open.has(name)) continue;
    const end = match.index! + label.length;
    if (!literal) yield [name, match.index!, end];
    if (closing) continue;
    if (pairedClosers && !literal) open.add(name);
    if (attribute) {
      attribute.lastIndex = end;
      for (let part; (part = attribute.exec(text)); ) {
        const start = part.index + part[0].search(/\S/);
        if (!literal && part[0].includes("=")) yield [part[1], start, start + part[1].length];
        tags.lastIndex = attribute.lastIndex;
      }
      continue;
    }
    // Read quoted values whole, so a greater-than sign in an attribute does not end the markup.
    const attributes = text.slice(end, end + 640);
    for (const part of attributes.matchAll(/"(?:[^"]*)"|'(?:[^']*)'|\s+([\p{L}_][\p{L}\p{N}_.:-]*)(?=\s*=)|[<>"']/gu)) {
      if (part[0].length === 1) break;
      if (/["']/.test(part[0][0])) quotedEnd = end + part.index! + part[0].length;
      if (part[1]) {
        const start = end + part.index! + part[0].length - part[1].length;
        yield [part[1], start, start + part[1].length];
      }
    }
  }
}

export function tagLabelNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const [name, start] of markupLabels(text, false)) {
    names.add(name);
    if (text.startsWith("</", start)) names.add(`/${name}`);
  }
  return names;
}

/** The parts of a match that fall outside tag and attribute labels. */
export function outsideTagLabels(text: string, spans: UrlRange[], names: ReadonlySet<string>, fullAttributes = false): UrlRange[] {
  const tags = Array.from(markupLabels(text, true, fullAttributes, names), ([, start, end]): UrlRange => [start, end]);
  return partitionSpans(spans, mergeSpans(tags))[0];
}

/** A run of escaped bytes split as the WHATWG UTF-8 decoder reads it: one character's bytes, or one maximal invalid subpart (one U+FFFD). */
function utf8Units(bytes: number[]): number[] {
  const lengths: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i];
    const need = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
    let n = 1;
    for (; n <= need && i + n < bytes.length; n += 1) {
      const [low, high] = n > 1 ? [0x80, 0xbf] : lead === 0xe0 ? [0xa0, 0xbf] : lead === 0xed ? [0x80, 0x9f] : lead === 0xf0 ? [0x90, 0xbf] : lead === 0xf4 ? [0x80, 0x8f] : [0x80, 0xbf];
      if (bytes[i + n] < low || bytes[i + n] > high) break;
    }
    lengths.push(n);
    i += n;
  }
  return lengths;
}

/**
 * A text a reader parses, each character mapped to the written range it came from (one unit of a percent-decoding: a
 * UTF-8 sequence of escapes, or a malformed one's maximal subpart), so what a reader masks in it is masked in the written
 * text, whatever the view: decoded, joined from pieces, or with the characters the URL parser removes left out.
 */
export class View {
  constructor(readonly text: string, readonly from: Int32Array, readonly to: Int32Array) {}

  static of(text: string): View {
    const from = new Int32Array(text.length).map((_, i) => i);
    return new View(text, from, from.map((i) => i + 1));
  }

  /** A text no written character holds (https: before a scheme-relative reading), at written position at. */
  static stub(text: string, at: number): View {
    const at_ = new Int32Array(text.length).fill(at);
    return new View(text, at_, at_);
  }

  static join(views: View[]): View {
    const [from, to] = [new Int32Array(views.reduce((n, view) => n + view.text.length, 0)), new Int32Array(views.reduce((n, view) => n + view.text.length, 0))];
    let at = 0;
    for (const view of views) {
      from.set(view.from, at);
      to.set(view.to, at);
      at += view.text.length;
    }
    return new View(views.map((view) => view.text).join(""), from, to);
  }

  slice(start: number, end = this.text.length): View {
    return new View(this.text.slice(start, end), this.from.subarray(start, end), this.to.subarray(start, end));
  }

  /** The written range of [start, end), end > start. */
  span(start: number, end: number): [number, number] {
    return [this.from[start], this.to[end - 1]];
  }

  /** Where character i starts in the written text (past the end: where the last one ends). */
  at(i: number): number {
    return i < this.text.length ? this.from[i] : (this.to[this.text.length - 1] ?? 0);
  }

  /** The same characters with a same-length rewrite (a backslash read as a slash). */
  as(text: string): View {
    return new View(text, this.from, this.to);
  }

  /** The text as the URL parser reads it (urlText): tabs and newlines left out, leading and trailing C0 controls and spaces cut. */
  clean(): View {
    const keep = /[\t\n\r]/.test(this.text) ? Array.from({ length: this.text.length }, (_, i) => i).filter((i) => !"\t\n\r".includes(this.text[i])) : undefined;
    const view = keep ? new View(keep.map((i) => this.text[i]).join(""), Int32Array.from(keep, (i) => this.from[i]), Int32Array.from(keep, (i) => this.to[i])) : this;
    let [start, end] = [0, view.text.length];
    while (start < end && view.text.charCodeAt(start) <= 32) start += 1;
    while (end > start && view.text.charCodeAt(end - 1) <= 32) end -= 1;
    return start === 0 && end === view.text.length ? view : view.slice(start, end);
  }

  /** Percent-decoded exactly as percentDecode (form: formDecode, + is a space); the same view when nothing decodes. */
  decode(form = false): View {
    const text = this.text;
    if (!text.includes("%") && !(form && text.includes("+"))) return this;
    // A decoded view is never longer than the text (each escape, or a UTF-8 sequence of them, is at least one character).
    const [codes, from, to] = [new Uint16Array(text.length), new Int32Array(text.length), new Int32Array(text.length)];
    let n = 0;
    const put = (code: number, start: number, end: number): void => void ((codes[n] = code), (from[n] = this.from[start]), (to[n++] = this.to[end - 1]));
    const hex = (i: number): number => ((c) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : -256))(text.charCodeAt(i) | 32);
    const byteAt = (i: number): number => (text.charCodeAt(i) === 37 ? Math.max(-1, hex(i + 1) * 16 + hex(i + 2)) : -1);
    for (let i = 0; i < text.length; ) {
      const byte = byteAt(i);
      if (byte < 0) put(form && text[i] === "+" ? 32 : text.charCodeAt(i), i, i + 1), (i += 1);
      else if (byte < 0x80) put(byte, i, i + 3), (i += 3);
      else {
        // A run of escapes outside ASCII decodes per UTF-8 character (or maximal invalid subpart), as percentDecode does.
        const bytes: number[] = [];
        for (let k = i; byteAt(k) >= 0x80 || (k > i && byteAt(k) >= 0); k += 3) bytes.push(byteAt(k));
        for (const units of utf8Units(bytes)) {
          for (const char of percentDecode(text.slice(i, i + 3 * units))) for (let k = 0; k < char.length; k += 1) put(char.charCodeAt(k), i, i + 3 * units);
          i += 3 * units;
        }
      }
    }
    let out = "";
    for (let k = 0; k < n; k += 8192) out += String.fromCharCode(...codes.subarray(k, Math.min(n, k + 8192)));
    return new View(out, from.slice(0, n), to.slice(0, n));
  }
}

/** The parts of a view between separator characters, in order (an empty part included). */
export function partsOf(view: View, separators: string): View[] {
  const out: View[] = [];
  for (let [start, i] = [0, 0]; i <= view.text.length; i += 1) {
    if (i < view.text.length && !separators.includes(view.text[i])) continue;
    out.push(view.slice(start, i));
    start = i + 1;
  }
  return out;
}

/** Sorted disjoint spans split by sorted disjoint pieces: the parts outside every piece, and each piece's parts in its own offsets (one sweep). */
export function partitionSpans(spans: Array<[number, number]>, pieces: Array<[number, number]>): [Array<[number, number]>, Array<Array<[number, number]>>] {
  const [rest, local]: [Array<[number, number]>, Array<Array<[number, number]>>] = [[], pieces.map(() => [])];
  let p = 0;
  for (let [a, b] of spans) {
    while (p < pieces.length && pieces[p][1] <= a) p += 1;
    for (let q = p; a < b; q += 1) {
      if (q >= pieces.length || pieces[q][0] >= b) {
        rest.push([a, b]);
        break;
      }
      if (a < pieces[q][0]) rest.push([a, pieces[q][0]]);
      local[q].push([Math.max(a, pieces[q][0]) - pieces[q][0], Math.min(b, pieces[q][1]) - pieces[q][0]]);
      a = pieces[q][1];
    }
  }
  return [rest, local];
}
