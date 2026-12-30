/**
 * Credential spans in free text, masked by one pass that runs over the output
 * of the other redaction passes. It only replaces text with the marker, so it
 * never shows anything the earlier passes hid. Every scan is linear: each
 * pattern either has no ambiguous repetition or a bounded one. Scans that
 * can revisit a masked value skip work already covered by that scan.
 *
 * Recognized spans:
 * - values of credential names followed by `=` or `:` (or `%3D` / `%3A`),
 *   with `.`, `-` and `_` inside the name, spaces inside a quoted name, the
 *   name after a percent escape (`%20apiKey`) or a JSON escape (`\ntoken`),
 *   and JSON quoting escaped up to four levels (`\"token\":\"…\"`);
 * - credential command-line options with a separate value (`--token …`,
 *   `-password "…"`, `"--token" "…"`, JSON argv `["--token", "…"]`, also
 *   escaped or pretty-printed);
 * - URL userinfo, up to the last `@` of the authority, including userinfo
 *   cut off at the end of the text;
 * - `Bearer` and `Basic` credentials, PEM private key bodies, known token
 *   prefixes, AWS access key ids and JWTs, including one cut off by
 *   truncation (`…` at the end of the text).
 */

type SpanKind = "plain" | "encoded";

interface Span {
  start: number;
  end: number;
  kind: SpanKind;
  /** The content of a quoted value. */
  quoted?: boolean;
}

interface AssignmentSpan extends Span {
  /** Resume where the original bracket rule would have resumed. */
  resumeAt?: number;
}

export interface CredentialSpanContext {
  marker: string;
  encodedMarker: string;
  /** The text is a serialized URL: every span gets the encoded marker. */
  inUrl?: boolean;
  isCredentialKey(key: string): boolean;
}

interface Scan {
  text: string;
  context: CredentialSpanContext;
  spans: Span[];
  /** Per quote and escape level, the first start from which no close exists. */
  unclosedFrom: Map<string, number>;
  /** Unclosed scans with the original bracket rule, per key collector. */
  unclosedBrackets: number;
  /** The bare collector's failures, for retaining the original shared fallback. */
  priorUnclosedBrackets: number;
  bracketThrough: number;
  unclosedMultilineBrackets: number;
  multilineBracketThrough: number;
  /** In a serialized URL, where its query starts (or the text length). */
  queryStart: number;
}

const MAX_QUOTED_KEY = 64;
const MAX_ESCAPE_DEPTH = 15; // four JSON quoting levels: 1, 3, 7, 15 backslashes
const TRUNCATION = "…";
const MAX_UNCLOSED_BRACKET_SCANS = 16;

const BARE_KEY = /[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*/g;
const SPACED_QUOTED_KEY = new RegExp(
  `(\\\\{0,${MAX_ESCAPE_DEPTH}})(["'])([A-Za-z][A-Za-z0-9._ -]{0,${MAX_QUOTED_KEY - 1}})\\1\\2`,
  "g",
);
const OPTION = /(--?)([A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*)/g;
// A token or scheme starts the text or follows a non-word character, a JSON
// escape (`\n`) or the percent escape of a separator.
const TOKEN_LEAD =
  "(^|[^A-Za-z0-9_]|\\\\[nrtbf]|%(?:[01][0-9A-Fa-f]|2[0-9A-Fa-f]|3[A-Fa-f]|40|5[B-Eb-e]|60|7[B-Fb-f]))";
const AUTH_SCHEME = new RegExp(`${TOKEN_LEAD}((?:bearer|basic)[ \\t]+)([A-Za-z0-9\\-._~+/]+=*)`, "gi");
const AUTH_SCHEME_BEFORE = /(?:^|[^A-Za-z0-9_])(?:bearer|basic)[ \t]+$/i;
const PEM_HEADER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_FOOTER = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const TOKEN_PREFIX = new RegExp(
  `${TOKEN_LEAD}(` +
  "gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}" +
    "|xox[a-z]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|spk_[A-Za-z0-9_-]{16,}" +
    "|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])" +
    "|eyJ[A-Za-z0-9_-]{4,256}\\.eyJ[A-Za-z0-9_-]{4,}(?:\\.[A-Za-z0-9_-]*)?)",
  "g",
);
const TOKEN_START = /^(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|sk-|spk_|AKIA|ASIA|eyJ)/;
const EMBEDDED_URL = /[a-z][a-z0-9+.-]{0,31}:\/{1,2}[^\s<>"']+/gi;
const USERINFO = /[a-z][a-z0-9+.-]{0,31}:(?:\/\/|\\\\)([^\s/\\?#"'<>]*)/gi;
// With an empty marker an earlier pass leaves `token= next=1`; the blank
// after the separator then belongs to the next assignment. A doubled `=` is
// base64 padding, not a separator.
const NEXT_ASSIGNMENT = /^[A-Za-z][A-Za-z0-9._-]*[ \t]*[=:](?![=:])/;
const ENDS_WITH_ASSIGNMENT = /\s[A-Za-z][A-Za-z0-9._-]*[ \t]*[=:][ \t]*$/;
const NEXT_KEY = /^[A-Za-z][A-Za-z0-9._-]*[ \t]*[=:]/;
// Percent escapes that end a bare value: space, `"`, `&`, `'`, `,`, `;`.
const ENCODED_VALUE_END = /^%(?:2[0267c]|3b)/i;

export function maskCredentialSpans(text: string, context: CredentialSpanContext, whole?: string): string {
  const scan = collectSpans(text, context);
  const cut = whole !== undefined && text.endsWith(TRUNCATION) ? text.length - TRUNCATION.length : text.length;
  if (whole !== undefined) {
    // Values that go on behind the cut are found in the whole text, up to where both are the same.
    // The `…` that marks the cut is no part of a value.
    let same = 0;
    while (same < cut && text[same] === whole[same]) same += 1;
    for (const span of collectSpans(whole, context).spans) {
      if (span.start < same) scan.spans.push({ ...span, end: Math.min(span.end, same) });
    }
  }
  return applySpans(scan, cut);
}

function collectSpans(text: string, context: CredentialSpanContext): Scan {
  const query = context.inUrl ? text.indexOf("?") : -1;
  const scan: Scan = {
    text,
    context,
    spans: [],
    unclosedFrom: new Map(),
    unclosedBrackets: 0,
    priorUnclosedBrackets: 0,
    bracketThrough: 0,
    unclosedMultilineBrackets: 0,
    multilineBracketThrough: 0,
    queryStart: query === -1 ? text.length : query,
  };
  collectAssignments(scan);
  scan.priorUnclosedBrackets = scan.unclosedBrackets;
  scan.unclosedBrackets = scan.bracketThrough = 0;
  scan.unclosedMultilineBrackets = scan.multilineBracketThrough = 0;
  collectSpacedQuotedKeys(scan);
  collectOptions(scan);
  collectAuthSchemes(scan);
  collectPemBodies(scan);
  collectTokens(scan);
  collectUserinfo(scan);
  collectTruncatedTail(scan);
  return scan;
}

function collectAssignments(scan: Scan): void {
  const { text, context } = scan;
  const pattern = new RegExp(BARE_KEY.source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const runEnd = match.index + match[0].length;
    // `%3Dtoken` or `\ntoken`: the name may start after the escape's last
    // character; `\npassword` may also be a name of its own.
    const starts: number[] = [];
    if (endsEscape(text, match.index) || endsJsonEscape(text, match.index)) starts.push(match.index + 1);
    if (isWordStart(text, match.index)) starts.push(match.index);
    for (const start of starts) {
      const key = text.slice(start, runEnd);
      if (!/^[A-Za-z]/.test(key) || !context.isCredentialKey(key)) continue;
      const opening = openingQuote(text, start);
      let end = runEnd;
      if (opening && text.startsWith(opening, end)) end += opening.length;
      const span = assignmentValue(scan, end, start);
      if (!span) continue;
      scan.spans.push(span);
      pattern.lastIndex = Math.max(pattern.lastIndex, span.resumeAt ?? span.end);
      break;
    }
  }
}

function collectSpacedQuotedKeys(scan: Scan): void {
  const { text, context } = scan;
  const pattern = new RegExp(SPACED_QUOTED_KEY.source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const key = match[3];
    if (!key.includes(" ") || key.endsWith(" ") || !context.isCredentialKey(key)) continue;
    const span = assignmentValue(scan, match.index + match[0].length, match.index);
    if (span) {
      scan.spans.push(span);
      pattern.lastIndex = Math.max(pattern.lastIndex, span.resumeAt ?? span.end);
    }
  }
}

/**
 * The value after a credential name ending at `from`: optional blanks, a
 * separator, optional blanks, then a quoted or bare value. Null when there is
 * no separator or no value.
 */
function assignmentValue(scan: Scan, from: number, keyStart: number): AssignmentSpan | null {
  const { text } = scan;
  let index = skipBlanks(text, from, false);
  let encoded = false;
  if (text[index] === "=" || text[index] === ":") {
    if (text[index] === ":" && (text[index + 1] === ":" || text.startsWith("//", index + 1))) {
      return null;
    }
    // `https://token:8080/`: a host and its port, not an assignment.
    if (
      text[index] === ":" && (text.startsWith("//", keyStart - 2) || text[keyStart - 1] === "@") &&
      /^\d{1,5}(?:[/?#\s,;)\]}"'<>]|$)/.test(text.slice(index + 1, index + 7))
    ) {
      return null;
    }
    index += 1;
  } else if (/^%3[ad]/i.test(text.slice(index, index + 3))) {
    index += 3;
    encoded = true;
  } else {
    return null;
  }
  const valueStart = skipBlanks(text, index, true);
  if (
    scan.context.marker === "" && valueStart > index &&
    NEXT_ASSIGNMENT.test(text.slice(valueStart, valueStart + 80))
  ) {
    return null;
  }
  const quoted = quotedSpan(scan, valueStart);
  if (quoted) {
    // `msg="missing code=" next="…"`: the quote after the separator closes
    // the enclosing string and the "value" is the start of the next one.
    const content = text.slice(quoted.start, quoted.end);
    if (/^\s/.test(content) && ENDS_WITH_ASSIGNMENT.test(content.slice(-80))) return null;
    return quoted;
  }
  // A value that starts with the marker is scanned on past it: the marker
  // may hold characters that would end a bare value (`[REDACTED]tail`).
  const markerLength = markerPrefixLength(text, valueStart, scan.context);
  if (markerLength === 0) {
    const bracketed = bracketSpan(scan, valueStart);
    if (bracketed) return bracketed;
  }
  let end = valueStart + markerLength;
  // In a serialized URL, a value in the path ends at the next segment
  // (`/api.key=x/health`); a query value keeps its `/` (`code%3D4/0A…`).
  const inPath = scan.context.inUrl === true && valueStart < scan.queryStart;
  while (end < text.length && !endsAssignmentValue(text, end, inPath)) end += 1;
  return end === valueStart ? null : { start: valueStart, end, kind: encoded ? "encoded" : "plain" };
}

/**
 * An object or array value: masked to its closing bracket, skipping strings
 * quoted with `"` or `'` at any JSON escape level, or to the end of its line
 * when it does not close. A `'` opens a string only after `{`, `[`, `,`, `:`
 * or `(`, so an apostrophe in a word does not. The additional scan recognizes
 * line breaks between the delimiter and quote. Keep the original span and
 * resume offset even if the extra scan extends the mask.
 */
function bracketSpan(scan: Scan, start: number): AssignmentSpan | null {
  const { text } = scan;
  if (text[start] !== "{" && text[start] !== "[") return null;
  const useOriginalEnd = scan.priorUnclosedBrackets + scan.unclosedBrackets < MAX_UNCLOSED_BRACKET_SCANS;
  let originalEnd: number | undefined;
  if (start >= scan.bracketThrough && scan.unclosedBrackets < MAX_UNCLOSED_BRACKET_SCANS) {
    originalEnd = bracketEnd(text, start, false);
    if (originalEnd === undefined) scan.unclosedBrackets += 1;
    else scan.bracketThrough = originalEnd;
  }
  let multilineEnd: number | undefined;
  if (start >= scan.multilineBracketThrough && scan.unclosedMultilineBrackets < MAX_UNCLOSED_BRACKET_SCANS) {
    multilineEnd = bracketEnd(text, start, true);
    if (multilineEnd === undefined) scan.unclosedMultilineBrackets += 1;
    else scan.multilineBracketThrough = multilineEnd;
  }
  const resumeAt = (useOriginalEnd ? originalEnd : undefined) ?? lineEnd(text, start);
  return { start, end: Math.max(resumeAt, originalEnd ?? start, multilineEnd ?? start), kind: "plain", resumeAt };
}

/** Complete multiline bracketed values, with bounded retries on unclosed values. */
export function bracketValueEnd(text: string): (start: number) => number {
  let through = 0;
  let unclosed = 0;
  return (start) => {
    if (start < through || unclosed >= MAX_UNCLOSED_BRACKET_SCANS || !/[\[{]/.test(text[start])) return start;
    const end = bracketEnd(text, start, true, true);
    if (end === undefined) unclosed += 1;
    else through = end;
    return end !== undefined && /[\r\n]/.test(text.slice(start, end)) ? end : start;
  };
}

function bracketEnd(text: string, start: number, multiline: boolean, requireMatching = false): number | undefined {
  let depth = 0;
  const openings: string[] | undefined = requireMatching ? [] : undefined;
  let quote: string | undefined;
  let level = 0;
  let backslashes = 0;
  let lastClose = -1;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    const run = backslashes;
    backslashes = 0;
    if (char === '"' || char === "'") {
      if (quote === undefined) {
        if (char === "'") {
          const before = skipBack(text, index - run - 1, multiline);
          const continued = multiline && text[before] === "+" && lastClose >= 0 &&
            skipBack(text, before - 1, true) === lastClose;
          if (!continued && !/[{[,:(]/.test(text[before] ?? "")) continue;
          // At the start of a line it opens a string only if that closes on the same line.
          if (multiline && before !== skipBack(text, index - run - 1, false) && !closesOnLine(text, index, run)) continue;
        }
        quote = char;
        level = run;
      } else if (char === quote && run >= level && (run - level) % (2 * (level + 1)) === 0) {
        quote = undefined;
        lastClose = index;
      }
    } else if (quote === undefined) {
      if (char === "{" || char === "[") {
        depth += 1;
        openings?.push(char);
      } else if (char === "}" || char === "]") {
        if (openings && openings.pop() !== (char === "}" ? "{" : "[")) return undefined;
        if (--depth === 0) return index + 1;
      }
    }
  }
  return undefined;
}

/**
 * Whether the string opened by the `'` at `start`, behind `level` backslashes
 * and a line break, closes before the next line break. An escaped break
 * counts when it is escaped as often as the one before the string. Only tabs
 * before the string do not start a line. Each break ends the scans of its
 * depth, so the bounded depth keeps them linear.
 */
function closesOnLine(text: string, start: number, level: number): boolean {
  if (level > MAX_ESCAPE_DEPTH) return false;
  let before = skipBack(text, start - level - 1, false);
  let depth = 0;
  while (!/[\r\n]/.test(text[before])) {
    depth = 0;
    while (text[before - depth - 1] === "\\") depth += 1;
    if (depth === 0 || depth > MAX_ESCAPE_DEPTH || !/[nrt]/.test(text[before])) return false;
    if (text[before] !== "t") break;
    before = skipBack(text, before - depth - 1, false);
  }
  let run = 0;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      run += 1;
      continue;
    }
    if (char === "\n" || char === "\r") return false;
    if (depth > 0 && (char === "n" || char === "r") && run % (2 * depth) === depth) return false;
    if (char === "'" && run >= level && (run - level) % (2 * (level + 1)) === 0) {
      return index + 1 === text.length || /[\s\\,}\]):+]/.test(text[index + 1]);
    }
    run = 0;
  }
  return false;
}

/** The index of the last non-blank character at or before `index`. */
function skipBack(text: string, index: number, multiline: boolean): number {
  let next = index;
  for (;;) {
    const char = text[next];
    if (char === " " || char === "\t" || (multiline && (char === "\r" || char === "\n"))) {
      next -= 1;
    } else if (multiline && endsJsonEscape(text, next) && /[nrt]/.test(char)) {
      next -= 2;
      while (text[next] === "\\") next -= 1;
    } else {
      return next;
    }
  }
}

/**
 * A quoted value at `start`, opened by `n` backslashes and a quote. It
 * closes at the same quote preceded by `n` backslashes plus any escaped
 * backslashes of that level, on any line. An unclosed value runs to the end
 * of its line. Null when there is no quote or the value is empty.
 */
function quotedSpan(scan: Scan, start: number): Span | null {
  const { text } = scan;
  let quote = start;
  while (quote < text.length && text[quote] === "\\" && quote - start < MAX_ESCAPE_DEPTH) quote += 1;
  const char = text[quote];
  if (char !== '"' && char !== "'") return null;
  const level = quote - start;
  const contentStart = quote + 1;
  const cacheKey = `${char}${level}`;
  const unclosedFrom = scan.unclosedFrom.get(cacheKey);
  let contentEnd: number | undefined;
  if (unclosedFrom === undefined || contentStart < unclosedFrom) {
    let run = 0;
    for (let index = contentStart; index < text.length; index += 1) {
      const current = text[index];
      if (current === "\\") {
        run += 1;
        continue;
      }
      if (current === char && run >= level && (run - level) % (2 * (level + 1)) === 0) {
        contentEnd = index - level;
        break;
      }
      run = 0;
    }
    if (contentEnd === undefined) scan.unclosedFrom.set(cacheKey, contentStart);
  }
  contentEnd ??= lineEnd(text, contentStart);
  return contentEnd > contentStart ? { start: contentStart, end: contentEnd, kind: "plain", quoted: true } : null;
}

function collectOptions(scan: Scan): void {
  const { text, context } = scan;
  const pattern = new RegExp(OPTION.source, "g");
  const escapedLineEnd = /(?:\\+t[ \t]*)*\\+[nr]/y;
  const quotes = text.matchAll(/\\+["']?|["']/g);
  const openQuotes = new Set<string>();
  let nextQuote: ReturnType<typeof quotes.next> | undefined;
  const quotedValues = scan.spans.filter((span) => span.quoted).sort((left, right) => left.start - right.start);
  let nextQuoted = 0;
  // How far quoted values and option words reach. An option outside a masked
  // option value counts after a blank or punctuation (`resumed`), one inside
  // a word only after an escaped line break.
  let quotedThrough = 0;
  let wordThrough = 0;
  let resumeAt = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, , name] = match;
    const start = match.index;
    const lead = text[start - 1];
    const resumed = start >= resumeAt && (start === 0 || /[\s"'[(,=]/.test(lead));
    if (!resumed) {
      while (nextQuoted < quotedValues.length && quotedValues[nextQuoted].start <= start) {
        quotedThrough = Math.max(quotedThrough, quotedValues[nextQuoted].end);
        nextQuoted += 1;
      }
      // A quoted value holds no further option, and its closing quote opens none.
      if (start < quotedThrough || !followsLineEscape(text, start)) continue;
    }
    if (!context.isCredentialKey(name)) continue;
    const end = start + whole.length;
    const opening = lead === '"' || lead === "'" ? openingQuote(text, start) : undefined;
    let span: Span | null;
    if (opening && text.startsWith(opening, end)) {
      span = quotedOptionValue(scan, end + opening.length, opening);
    } else {
      if (text[end] !== " " && text[end] !== "\t") continue;
      const value = skipBlanks(text, end, false);
      if (value >= text.length || /[-=:\r\n]/.test(text[value])) continue;
      escapedLineEnd.lastIndex = value;
      if (!resumed && escapedLineEnd.test(text)) continue;
      span = quotedSpan(scan, value);
      // The rest of a word that is already masked needs no second scan.
      if (!span && (resumed || value >= wordThrough)) span = optionWord(text, value);
    }
    if (!span) continue;
    if (!resumed && span.quoted && closesString(text, span.start)) {
      if (!/[\s,;/>}\]):]/.test(text[span.start])) continue;
      nextQuote ??= quotes.next();
      while (!nextQuote.done && nextQuote.value.index + nextQuote.value[0].length < span.start) {
        const { 0: quote, index } = nextQuote.value;
        const apostrophe = quote === "'" && /\w/.test(text[index - 1] ?? "") && /\w/.test(text[index + 1] ?? "");
        if (!apostrophe && !quote.endsWith("\\") && !openQuotes.delete(quote)) openQuotes.add(quote);
        nextQuote = quotes.next();
      }
      const opening = openingQuote(text, span.start);
      if (!opening || openQuotes.has(opening) || !text.startsWith(opening, span.end)) continue;
    }
    scan.spans.push(span);
    if (resumed) resumeAt = span.end;
    if (span.quoted) quotedThrough = Math.max(quotedThrough, span.end);
    else wordThrough = Math.max(wordThrough, span.end);
  }
}

/** Whether only quotes and opening brackets stand between an escaped line break or tab and `index`. */
function followsLineEscape(text: string, index: number): boolean {
  let before = index - 1;
  while (before > 0 && /["'[(\\]/.test(text[before])) before -= 1;
  return endsJsonEscape(text, before) && /[nrt]/.test(text[before]);
}

/**
 * Whether the quote right before `index` reads as the end of a string: behind
 * it stand closing quotes of outer strings, then the end of the text, a blank
 * (raw or escaped) or closing punctuation.
 */
function closesString(text: string, index: number): boolean {
  let next = index;
  for (let end = next; end < text.length; end += 1) {
    if (text[end] === '"' || text[end] === "'") next = end + 1;
    else if (text[end] !== "\\") break;
  }
  return next === text.length || /[\s,;/>}\]):]/.test(text[next]) || /[nrt]/.test(escapeAt(text, next));
}

/** The character that the backslashes at `index` escape, or "" when there is none. */
function escapeAt(text: string, index: number): string {
  let end = index;
  while (text[end] === "\\") end += 1;
  return end > index ? text[end] ?? "" : "";
}

/**
 * The value after a quoted option name: argv as JSON (`"--token", "…"`,
 * pretty-printed or escaped) or quoted shell words (`"--token" "…"`). Only a
 * value quoted the same way counts, and not another option or a JSON key
 * (`{"option":"--token","message":"…"}`).
 */
function quotedOptionValue(scan: Scan, after: number, opening: string): Span | null {
  const { text } = scan;
  let value = skipBlanks(text, after, false);
  if (text[value] === ",") value = skipWhitespace(text, value + 1);
  else if (value === after) return null;
  if (!text.startsWith(opening, value)) return null;
  const span = quotedSpan(scan, value);
  if (!span || text[span.start] === "-") return null;
  return text[skipBlanks(text, span.end + opening.length, false)] === ":" ? null : span;
}

/**
 * A space-separated option value: the whole shell word, so `,`, `)` or an
 * escaped space inside a password stay masked. It ends at whitespace or at a
 * quote that closes an enclosing string (`"run --token x","level":…`), and
 * drops closing punctuation at its end.
 */
function optionWord(text: string, start: number): Span | null {
  let end = start;
  while (end < text.length) {
    const char = text[end];
    if (char === "\\" && (text[end + 1] === " " || text[end + 1] === "\t")) {
      end += 2;
      continue;
    }
    if (/\s/.test(char)) break;
    if (char === "\\" || char === '"' || char === "'") {
      let quote = end;
      while (text[quote] === "\\") quote += 1;
      if (text[quote] !== '"' && text[quote] !== "'") {
        end = quote;
        continue;
      }
      if (quote + 1 >= text.length || /[\s,}\]):]/.test(text[quote + 1])) break;
      end = quote + 1;
      continue;
    }
    end += 1;
  }
  while (end > start && /[,;)\]}]/.test(text[end - 1])) end -= 1;
  return end > start ? { start, end, kind: "plain" } : null;
}

function collectAuthSchemes(scan: Scan): void {
  const { text } = scan;
  const pattern = new RegExp(AUTH_SCHEME.source, "gi");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [, lead, scheme, candidate] = match;
    const start = match.index + lead.length + scheme.length;
    let end = start + candidate.length;
    while (end > start && text[end - 1] === ".") end -= 1;
    const basic = scheme.slice(0, 5).toLowerCase() === "basic";
    if (isAuthCredential(basic, text.slice(start, end))) {
      scan.spans.push({ start, end, kind: "plain" });
    } else {
      // `Bearer Bearer …`: the rejected word may start the next scheme.
      pattern.lastIndex = start - 1;
    }
  }
}

/**
 * Whether the word after `Bearer` or `Basic` is a credential rather than
 * prose ("Basic authentication.", "Bearer access-token expired"). A Basic
 * credential is base64 of a `user:password` pair; a Bearer credential has
 * eight or more characters with a digit, `+`, `=` or `~`, or two inner
 * capitals.
 */
function isAuthCredential(basic: boolean, credential: string): boolean {
  if (basic) return isBasicPair(credential);
  if (credential.length < 8) return false;
  return /[0-9+=~]/.test(credential) || (credential.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2;
}

/**
 * Whether `credential` is base64 (padded or not) of a `user:password` pair.
 * UTF-8 passwords count; control characters do not.
 */
function isBasicPair(credential: string): boolean {
  if (credential.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(credential)) return false;
  if (typeof atob !== "function") return false;
  const unpadded = credential.replace(/=+$/, "");
  try {
    const decoded = atob(unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "="));
    // eslint-disable-next-line no-control-regex
    return decoded.length >= 3 && decoded.includes(":") && !/[\x00-\x1f\x7f]/.test(decoded);
  } catch {
    return false;
  }
}

function collectPemBodies(scan: Scan): void {
  const { text } = scan;
  const header = new RegExp(PEM_HEADER.source, "g");
  const footer = new RegExp(PEM_FOOTER.source, "g");
  for (let match = header.exec(text); match; match = header.exec(text)) {
    const headerEnd = match.index + match[0].length;
    footer.lastIndex = headerEnd;
    const footerStart = footer.exec(text)?.index ?? text.length;
    // The body without the line breaks around it: an unclosed body runs to
    // the end of the text.
    const start = headerEnd + lineBreakAt(text, headerEnd);
    let end = footerStart;
    if (footerStart < text.length && text[end - 1] === "\n") end -= text[end - 2] === "\r" ? 2 : 1;
    if (end > start) scan.spans.push({ start, end, kind: "plain" });
    header.lastIndex = Math.max(header.lastIndex, end);
  }
}

function collectTokens(scan: Scan): void {
  const { text } = scan;
  for (const match of text.matchAll(new RegExp(TOKEN_PREFIX.source, "g"))) {
    const start = match.index + match[1].length;
    scan.spans.push({ start, end: match.index + match[0].length, kind: "plain" });
  }
}

function collectUserinfo(scan: Scan): void {
  const { text } = scan;
  const pattern = new RegExp(USERINFO.source, "gi");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const authority = match[1];
    const start = match.index + match[0].length - authority.length;
    const at = authority.lastIndexOf("@");
    if (at > 0) {
      scan.spans.push({ start, end: start + at, kind: "plain" });
      continue;
    }
    // Cut off before its `@`: `scheme://user:secret` at the end of the text.
    // A numeric part after the last colon is a port; `[…]` is an IPv6 host.
    if (at === 0 || start + authority.length < text.length || authority.startsWith("[")) continue;
    const colon = authority.lastIndexOf(":");
    const after = authority.slice(colon + 1).replace(/…$/, "");
    if (colon === -1 || /^\d*$/.test(after)) continue;
    scan.spans.push({ start, end: start + authority.length, kind: "plain" });
  }
}

/**
 * Truncation can cut a token below the length its pattern needs. When the
 * text ends with `…`, a last word that starts like a token or follows
 * `Bearer` or `Basic` is masked.
 */
function collectTruncatedTail(scan: Scan): void {
  const { text } = scan;
  if (!text.endsWith(TRUNCATION)) return;
  const end = text.length - TRUNCATION.length;
  let start = end;
  while (start > 0 && /[A-Za-z0-9_\-.~+/]/.test(text[start - 1])) start -= 1;
  if (start === end) return;
  // A token may also start a URL path segment inside the word.
  const slash = text.lastIndexOf("/", end - 1);
  for (const candidate of slash >= start ? [start, slash + 1] : [start]) {
    const token = TOKEN_START.test(text.slice(candidate, end)) && isTokenStart(text, candidate);
    if (token || AUTH_SCHEME_BEFORE.test(text.slice(Math.max(0, candidate - 16), candidate))) {
      scan.spans.push({ start: candidate, end, kind: "plain" });
      return;
    }
  }
}

/**
 * Replaces the spans, merged where they overlap. The marker of an earlier
 * pass is never rescanned: a span that starts inside one is dropped or
 * resumes after it, and one that is exactly a marker is left as it is. A
 * value that merely starts with the marker is masked whole.
 */
function applySpans(scan: Scan, cut: number): string {
  const { text, context } = scan;
  if (scan.spans.length === 0) return text;
  const markers = markerRanges(text, context);
  const spans: Span[] = [];
  let range = 0;
  for (const span of scan.spans.sort((left, right) => left.start - right.start || right.end - left.end)) {
    while (range < markers.length && markers[range][1] <= span.start) range += 1;
    const marker = markers[range];
    let { start, end } = span;
    if (marker && marker[0] <= start) {
      if (end <= marker[1]) continue;
      if (marker[0] < start) start = marker[1];
    }
    // A span that ends inside a marker covers the rest of it.
    const last = markerContaining(markers, end - 1);
    if (last && last[0] > start) end = Math.max(end, last[1]);
    end = Math.min(end, cut);
    if (start < end) spans.push({ start, end, kind: span.kind });
  }
  // Inside a URL embedded in text, a marker with URL delimiters is encoded.
  const urls = context.inUrl ? [] : Array.from(
    text.matchAll(new RegExp(EMBEDDED_URL.source, "gi")),
    (match): [number, number] => [match.index, match.index + match[0].length],
  );
  let url = 0;
  let output = "";
  let copied = 0;
  let current: Span | undefined;
  const flush = (span: Span) => {
    while (url < urls.length && urls[url][1] <= span.start) url += 1;
    const inUrl = url < urls.length && urls[url][0] <= span.start;
    output += text.slice(copied, span.start) + replacement(span.kind, context, inUrl);
    copied = span.end;
  };
  for (const span of spans.sort((left, right) => left.start - right.start)) {
    if (current && span.start < current.end) {
      current.end = Math.max(current.end, span.end);
      if (span.kind === "encoded" || current.kind === "plain") current.kind = span.kind;
      continue;
    }
    if (current) flush(current);
    current = { ...span };
  }
  if (current) flush(current);
  return output + text.slice(copied);
}

function replacement(kind: SpanKind, context: CredentialSpanContext, inEmbeddedUrl: boolean): string {
  if (context.inUrl || kind === "encoded") return context.encodedMarker;
  // A marker with a quote, backslash or control character would end or break
  // a quoted value, and one with URL delimiters would add URL parameters.
  // eslint-disable-next-line no-control-regex
  if (/["'\\\x00-\x1f\x7f]/.test(context.marker)) return context.encodedMarker;
  if (inEmbeddedUrl && /[\s&#?=/%<>]/.test(context.marker)) return context.encodedMarker;
  return context.marker;
}

/** Non-overlapping ranges of the marker and the encoded marker, in order. */
function markerRanges(text: string, context: CredentialSpanContext): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const marker of new Set([context.marker, context.encodedMarker])) {
    if (!marker) continue;
    for (let index = text.indexOf(marker); index !== -1; index = text.indexOf(marker, index + marker.length)) {
      ranges.push([index, index + marker.length]);
    }
  }
  ranges.sort((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] < last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged;
}

function markerPrefixLength(text: string, index: number, context: CredentialSpanContext): number {
  for (const marker of [context.marker, context.encodedMarker]) {
    if (marker && text.startsWith(marker, index)) return marker.length;
  }
  return 0;
}

function markerContaining(
  markers: Array<[number, number]>,
  index: number,
): [number, number] | undefined {
  let low = 0;
  let high = markers.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = markers[middle];
    if (index < start) high = middle - 1;
    else if (index >= end) low = middle + 1;
    else return markers[middle];
  }
  return undefined;
}

function endsAssignmentValue(text: string, index: number, inPath: boolean): boolean {
  const char = text[index];
  if (/[\s&;"'`)\]}<>]/.test(char)) return true;
  if (inPath && /[/?#]/.test(char)) return true;
  // `,` inside a value (`test-a,test-b`) stays part of it unless a blank, a
  // structural character or the next assignment follows.
  if (char === ",") {
    const next = text[index + 1];
    return next === undefined || !/[A-Za-z0-9_-]/.test(next) || NEXT_KEY.test(text.slice(index + 1, index + 81));
  }
  // A backslash ends the value only where it starts a JSON escape.
  if (char === "\\") return /["'\\/nrtbfu]/.test(text[index + 1] ?? "");
  return char === "%" && ENCODED_VALUE_END.test(text.slice(index, index + 3));
}

/** Whether `text[index]` starts a word: no letter, digit or `_` before it. */
function isWordStart(text: string, index: number): boolean {
  return index === 0 || !/[A-Za-z0-9]/.test(text[index - 1]) || followsEscape(text, index);
}

/** Like `isWordStart`, also after JSON escapes such as `\n`; `_` continues a word. */
function isTokenStart(text: string, index: number): boolean {
  if (index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1])) return true;
  return followsEscape(text, index) || (text[index - 2] === "\\" && /[nrtbf]/.test(text[index - 1]));
}

/**
 * Whether `text[index]` is the second hex digit of a percent escape of a
 * separator. An escaped letter or digit (`%41`) continues the word.
 */
function endsEscape(text: string, index: number): boolean {
  return index >= 2 && text[index - 2] === "%" && isSeparatorEscape(text[index - 1], text[index]);
}

/**
 * Whether `text[index]` is the letter of a JSON escape such as `\n`, at any
 * quoting level (`\\\\n`).
 */
function endsJsonEscape(text: string, index: number): boolean {
  return text[index - 1] === "\\" && /[nrtbf]/.test(text[index]);
}

/** Whether a percent escape of a separator ends right before `index`. */
function followsEscape(text: string, index: number): boolean {
  return index >= 3 && text[index - 3] === "%" && isSeparatorEscape(text[index - 2], text[index - 1]);
}

function isSeparatorEscape(high: string | undefined, low: string | undefined): boolean {
  if (!isHex(high) || !isHex(low)) return false;
  return !/[A-Za-z0-9]/.test(String.fromCharCode(Number.parseInt(`${high}${low}`, 16)));
}

/** The backslashes and quote right before `index`, when a quote is there. */
function openingQuote(text: string, index: number): string | undefined {
  const quote = text[index - 1];
  if (quote !== '"' && quote !== "'") return undefined;
  let start = index - 1;
  while (start > 0 && text[start - 1] === "\\" && index - 1 - start < MAX_ESCAPE_DEPTH) start -= 1;
  return text.slice(start, index);
}

function lineEnd(text: string, index: number): number {
  let end = index;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  return end;
}

function lineBreakAt(text: string, index: number): number {
  if (text.startsWith("\r\n", index)) return 2;
  return text[index] === "\n" ? 1 : 0;
}

function skipBlanks(text: string, index: number, encoded: boolean): number {
  let next = index;
  for (;;) {
    if (text[next] === " " || text[next] === "\t") next += 1;
    else if (encoded && text.startsWith("%20", next)) next += 3;
    else return next;
  }
}

function skipWhitespace(text: string, index: number): number {
  let next = index;
  while (next < text.length && /\s/.test(text[next])) next += 1;
  return next;
}

function isHex(char: string | undefined): boolean {
  return char !== undefined && /[0-9a-f]/i.test(char);
}
