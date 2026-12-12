/**
 * Layer 2 text spans (moved from redact.ts with no behavior change): the keyword, name/value and multipart span
 * finder over free text, and the span and edit helpers the text passes share.
 */
import {
  Budget,
  balancedEnd,
  closerAfter,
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
  isTextKeyword,
  isTokenShaped,
  normalize,
} from "./redact-keys.js";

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

export function keywordSpans(text: string, names: ReadonlySet<string>, urls: readonly UrlRange[] = []): Array<[number, number]> {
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
    i = Math.max(end, i + 1);
    const token = text.slice(start, end);
    const equals = text[end] === "=";
    const keyword = cached(equals ? `${token}=` : token, () => isTextKeyword(token, names, equals));
    const nameKey = NAME_KEYS.has(normalize(decodeEscapes(token)));
    const tag: { element?: boolean } = {};
    const separator = keyword || nameKey ? separatorEnd(text, start, end, tag) : -1;
    while (url < urls.length && urls[url][1] <= start) url += 1;
    // A key inside a URL token is the structured URL pass's (it owns the token's values; a key after the token is still found).
    if (keyword && separator >= 0 && url < urls.length && urls[url][0] <= start) continue;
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
      let valueEnd = lineEnd(valueStart);
      if (/^[\s"'{[(<\\]*$/.test(text.slice(valueStart, valueEnd))) {
        let next = valueEnd;
        while (next < text.length && /\s/.test(text[next])) next += 1;
        if (next < text.length) valueEnd = lineEndOf(text, next);
      }
      valueEnd = balancedEnd(text, valueStart, valueEnd, getMask());
      // A start tag (an ambiguous one included): through the element's own closing tag (</password>, </ns:Password>),
      // nested elements of its name counted, found within 256 characters; else through the rest of the text (the
      // element's content has no known end: fail closed). Bounded work per tag, and the scan skips what it masked.
      if (tag.element) {
        // A tag inside a CDATA section or a comment is content, not markup; one left open runs to the bound.
        // The opening element's qualified name as written (<ns:Password>): only a tag of that exact name nests or closes it.
        let open = start - 1;
        while (open > 0 && text[open] !== "<" && start - open < 320) open -= 1;
        const own = text.slice(open + 1, end);
        const window = text.slice(valueStart, valueStart + 256);
        const literal: Array<[number, number]> = [];
        for (const open of window.matchAll(/<!\[CDATA\[|<!--/g)) {
          const end = window.indexOf(open[0] === "<!--" ? "-->" : "]]>", open.index + open[0].length);
          literal.push([open.index, end < 0 ? window.length : end]);
        }
        const ownAt = (name: string, index: number): boolean => name === own && !literal.some(([from, to]) => index > from && index < to);
        // Quoted attribute values may hold > or /> (hint="a/>b"). An own-name start tag this does not read as a
        // whole tag (an open quote) leaves the nesting unknown: no close is trusted (fail closed).
        const starts = [...window.matchAll(/<([\w.:-]{1,256})/g)].filter(({ 1: name, index }) => ownAt(name, index)).length;
        // A closing tag is </name> with only whitespace before its >; one carrying attributes is not a close.
        const tags = [...window.matchAll(/<\/([\w.:-]{1,256})\s*>|<([\w.:-]{1,256})(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>/g)].filter(({ 1: closing, 2: opening, index }) => ownAt(closing ?? opening, index));
        let depth = 0;
        const close = tags.filter(({ 1: closing }) => closing === undefined).length !== starts ? undefined : tags.find(({ 0: whole, 1: closing }) => {
          if (closing !== undefined && depth === 0) return true;
          depth += closing !== undefined ? -1 : whole.endsWith("/>") ? 0 : 1;
          return false;
        });
        valueEnd = close ? valueStart + close.index : text.length;
      }
      if (valueEnd > valueStart) spans.push([valueStart, valueEnd]);
      // Keep scanning inside the value for credential names in value position, but not for more keys.
      keyCovered = valueEnd;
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

export function applySpans(text: string, spans: Array<[number, number]>): string {
  return spans.length === 0 ? text : applyEdits(text, mergeSpans(spans).map(([start, end]) => [start, end, REDACTED]));
}
