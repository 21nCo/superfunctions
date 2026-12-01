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
import { KNOWN_AUTH_SCHEMES } from "./redact-syntax.js";

export const WITHHELD = "[REDACTED: withheld because it could not be sanitized]";
export const TOO_DEEP = "[REDACTED: nesting too deep]";
export const REPEATED = "[REDACTED: repeated reference]";
export const TOO_LARGE = "[REDACTED: too many values]";
/** Report markers: a value inside one is never registered, so scrubbing a sanitized text again changes nothing. */
export const MARKERS = [REDACTED, WITHHELD, TOO_DEEP, REPEATED, TOO_LARGE];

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

/**
 * Pass 2 spans: (a) keys with separators, (b) credential names in value position, (d) private keys, (e)
 * Bearer/Basic. A key inside a URL token is left to the structured URL pass, so a key after the token on the same
 * line is still found. Line starts and ends are cached, so the scan stays linear.
 */
/** A report marker ([REDACTED], [REDACTED: reason]) followed by & whitespace or the end. */
const MASKED_VALUE = /^\[REDACTED(?:: [a-z ]{1,50})?\](?=[&\s]|$)/;

export function keywordSpans(text: string, names: ReadonlySet<string>, urls: readonly UrlRange[] = [], elements: UrlRange[] = []): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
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
    if (keyword && separator >= 0 && start >= keyCovered) {
      let valueStart = separator;
      while (text[valueStart] === " " || text[valueStart] === "\t") valueStart += 1;
      // A key=value whose value is exactly a marker up to & whitespace or the end is already masked (the base rule's
      // test), so a sanitized text redacted again keeps what follows it.
      const marked = text[end] === "=" && valueStart === end + 1 ? MASKED_VALUE.exec(text.slice(valueStart, valueStart + 64)) : null;
      if (marked) {
        keyCovered = valueStart + marked[0].length;
        continue;
      }
      // A value the base rule masked (key=V for its body keys) is masked exactly as far as the base masked it: to the
      // first & or whitespace, URL and prose delimiters included (x;token=AbC/dEf9==), so &page=2 or a word after it
      // stays. A value that opens a quote or bracket, or is an auth scheme before its credential, keeps the fail-closed extent.
      const baseEnd = text[end] === "=" && valueStart === end + 1 && isBaseBodyKey(token) ? baseValueEnd(text, valueStart) : -1;
      // A value that starts with a marker (token=[REDACTED]V, redacted before) is judged by what follows the marker.
      if (baseEnd > valueStart && (text.startsWith(REDACTED, valueStart) || !/["'{[(<\\]/.test(text.slice(valueStart, baseEnd))) && !(KNOWN_AUTH_SCHEMES.has(text.slice(valueStart, baseEnd).toLowerCase()) && /^[ \t]+\S/.test(text.slice(baseEnd, baseEnd + 2)))) {
        spans.push([valueStart, baseEnd]);
        keyCovered = baseEnd;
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
        // The opening element's qualified name as written (<ns:Password>): only a tag of that exact name nests or closes it.
        let open = start - 1;
        while (open > 0 && text[open] !== "<" && start - open < 320) open -= 1;
        // The window starts at the own start tag, so its quoted attributes are read with the content (hint="a> </password>").
        const element = text[open] === "<" ? elementClose(text.slice(open, open + 640), text.slice(open + 1, end)) : undefined;
        valueEnd = element === undefined ? text.length : Math.max(valueStart, open + element.close);
        // Content the tokenizer placed in the element is its value: a keyword-like word in it never widens the mask.
        // Its own close tag is markup, never a key (a prefix past separatorEnd's bound would read as a start tag).
        if (element !== undefined) [covered, closeEnd] = [Math.max(covered, valueEnd), text.indexOf(">", valueEnd) + 1];
        elements.push([start, Math.max(valueEnd, closeEnd)]);
        if (element !== undefined && open + element.tagEnd >= valueStart) {
          // An ambiguous start tag (a quoted > in it): the attribute text after its first > is masked up to the last
          // quote, and the content after the tag's real >, so the output's start tag still reads whole (idempotent).
          // A start tag longer than separatorEnd's window keeps its attributes (the value started at the name).
          const tagEnd = open + element.tagEnd;
          const attributes = text.slice(valueStart, tagEnd + 1); // the tag's own window, never the text before it (linear)
          const quote = valueStart + Math.max(attributes.lastIndexOf('"'), attributes.lastIndexOf("'"));
          if (quote > valueStart && text[separator - 1] === ">") spans.push([valueStart, quote]);
          if (valueEnd > tagEnd + 1) spans.push([tagEnd + 1, valueEnd]);
          keyCovered = Math.max(valueEnd, tagEnd, closeEnd);
          continue;
        }
      }
      if (valueEnd > valueStart) spans.push([valueStart, valueEnd]);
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
  for (const match of text.matchAll(/\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9\-._~+/]+=*)/g)) {
    if (isTokenShaped(match[1])) spans.push([match.index! + match[0].length - match[1].length, match.index! + match[0].length]);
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
 * Spans found in a percent-encoded text's decoded form (exactly percentDecode's), masked in its written text (one unit
 * per decoded character: a UTF-8 sequence of escapes, or a malformed one's maximal subpart): every unmasked byte (a %2F)
 * stays as written, so a path names the same target.
 */
export function maskDecoded(written: string, spansOf: (decoded: string) => Array<[number, number]>, form = false): string {
  return applySpans(written, decodedSpans(written, spansOf, form));
}

/** The written spans maskDecoded masks. */
export function decodedSpans(written: string, spansOf: (decoded: string) => Array<[number, number]>, form = false): Array<[number, number]> {
  const units: Array<[number, number, number, boolean]> = []; // written start, decoded start and end, literal
  let decoded = "";
  for (const { 0: run, index = 0 } of written.matchAll(/(?:%[0-9a-f]{2})+|[^%]+|%/gi)) {
    if (run[0] !== "%" || run.length === 1) units.push([index, decoded.length, (decoded += form ? run.replace(/\+/g, " ") : run).length, true]);
    else {
      let at = index;
      for (const n of utf8Units(Array.from({ length: run.length / 3 }, (_, k) => Number.parseInt(run.slice(3 * k + 1, 3 * k + 3), 16)))) {
        units.push([at, decoded.length, (decoded += percentDecode(written.slice(at, at + 3 * n))).length, false]);
        at += 3 * n;
      }
    }
  }
  let u = 0;
  // The union of the matches as written and decoded (test-auth as written inside test-auth%2Dtoken never hides the longer decoded one).
  const mapped = decoded === written ? [] : spansOf(decoded).map(([start, end]): [number, number] => {
    while (units[u][2] <= start) u += 1;
    const from = units[u][3] ? units[u][0] + start - units[u][1] : units[u][0];
    while (units[u][2] < end) u += 1;
    return [from, units[u][3] ? units[u][0] + end - units[u][1] : (units[u + 1]?.[0] ?? written.length)];
  });
  return [...spansOf(written), ...mapped];
}

/**
 * A split component joined from its pieces' outputs ([start, end, output] in text), with the union rule: a known value
 * read on the whole text (as written and decoded) before any nested pass that crosses a piece's edge is no longer whole
 * in the joined output once a nested pass changed a piece it touches, so every piece it touches is masked whole.
 */
export function unitePieces(text: string, pieces: Array<[number, number, string]>, form: boolean, spansOf: (decoded: string) => Array<[number, number]>, whole: (piece: string) => string): string {
  let p = 0;
  for (const [start, end] of mergeSpans(decodedSpans(text, spansOf, form))) {
    while (p < pieces.length && pieces[p][1] <= start) p += 1;
    let q = p;
    while (q < pieces.length && pieces[q][0] < end) q += 1;
    if (q === p || (q - p === 1 && pieces[p][0] <= start && end <= pieces[p][1])) continue;
    if (pieces.slice(p, q).some(([from, to, out]) => out !== text.slice(from, to))) for (let k = p; k < q; k += 1) pieces[k][2] = whole(text.slice(pieces[k][0], pieces[k][1]));
    else {
      // Pieces no nested pass changed (test-prefix=V%2D, only the whole registered) become one, masked as written.
      const to = pieces[q - 1][1];
      pieces[p] = [pieces[p][0], to, maskDecoded(text.slice(pieces[p][0], to), spansOf, form)];
      for (let k = p + 1; k < q; k += 1) pieces[k] = [to, to, ""];
    }
  }
  return pieces.reduce((out, [start, end, piece], k) => `${out}${text.slice(k === 0 ? 0 : pieces[k - 1][1], start)}${piece}`, "") + text.slice(pieces.at(-1)?.[1] ?? 0);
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
