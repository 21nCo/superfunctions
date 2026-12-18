/**
 * Key names: `name<separator>value` text where the name denotes a credential. The value extent rules (quoted values
 * with any escaping level, bracketed values, glued tails, whole-line header values) are LogFn's shared key/extent
 * table (`logfn/typescript/src/pipeline/redact.ts`); the key vocabulary joins LogFn's, ApiFn's text keywords and
 * OAuth's key passes with the SFNS-482 additions (`code`, camelCase keys).
 *
 * Field rules are exact names, never patterns: a caller's secret field is always a credential name, and a public
 * field is never one by its name, while the value checks (tokens, private keys, known values) still apply to it.
 */

import type { Span } from "../render.js";
import type { Work } from "../work.js";
import { ESCAPED_SPACE, isDecoded, toInput, type View } from "./escapes.js";

export interface FieldRules {
  /** Exact field names whose values are credentials, compared without ASCII case. */
  secret: ReadonlySet<string>;
  /** Exact field names that are never credentials by name, compared without ASCII case. */
  public: ReadonlySet<string>;
  /** Finds a secret field written with characters a general name does not hold (`X-Tenant+Ref`, `!team`). */
  separator?: RegExp;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** Field rules from exact names (never patterns). */
export function fieldRules(secret: readonly string[], publicNames: readonly string[]): FieldRules {
  const lower = (names: readonly string[]) => new Set(names.map((name) => name.toLowerCase()).filter(Boolean));
  const secretNames = lower(secret);
  const names = [...secretNames].sort((a, b) => b.length - a.length).map(escapeRegExp);
  return {
    secret: secretNames,
    public: lower(publicNames),
    ...(names.length > 0 ? {
      separator: new RegExp(String.raw`(\\{0,7}["']?)(?<![A-Za-z0-9_.%+!-])(${names.join("|")})\1(${SPACE_BEFORE}[:=]${SPACE_AFTER})`, "gi"),
    } : {}),
  };
}

/** A span to hide, and whether its text is a value the context should remember. */
export interface Finding {
  span: Span;
  capture: boolean;
  /** The captured value with the view's escapes decoded (`\x41` read as `A`), when it was found on a decoded view. */
  decoded?: string;
  /**
   * The capture is an unquoted value hidden up to the next whitespace, so text glued after the credential may be in
   * it: its start, up to the first character that can end a credential, is remembered too (see `valueStart`).
   */
  runs?: boolean;
}

// Where a credential written unquoted can end: a quote, a bracket, a delimiter, `=` or a backslash.
const VALUE_START_END = /["'()[\]{}<>&;,#?=\\]/;

/** An unquoted capture's start, up to its first character in `VALUE_START_END` (the whole capture when it has none). */
export function valueStart(capture: string): string {
  const end = capture.search(VALUE_START_END);
  return end < 0 ? capture : capture.slice(0, end);
}

// Names compared lowercased with every non-alphanumeric character removed (`X-Api-Key`, `api_key`, `apiKey`).
const EXACT = new Set([
  "auth", "pwd", "pass", "session", "sid", "sig", "csrf", "xsrf", "otp", "otps", "bearer", "nonce", "state", "code", "codes",
  "pkce", "authcode", "oauthcode", "oauthstate", "devicecode", "usercode", "handoffcode", "idtokenhint",
  "logintokenhint", "samlresponse",
]);
const PARTS = [
  "password", "passwd", "passphrase", "secret", "apikey", "accesskey", "privatekey", "authorization", "cookie",
  "credential", "sessionid", "bearer", "codeverifier", "pkceverifier",
];
// Suffix-only, so counters such as maxTokens or tokenCount are kept.
const SUFFIXES = ["token", "jwt", "signature", "assertion", "verifier", "backupcode", "backupcodes", "recoverycode", "recoverycodes"];
// Names that also name plain data (`signingKey`, `cacheKey`): hidden like a short word, remembered only when generated.
const WORD_SUFFIXES = ["key", "keys"];
// For these names an unquoted `name: value` hides the rest of the line.
const LINE_KEYS = new Set(["authorization", "proxyauthorization", "cookie", "setcookie"]);

/**
 * Lowercase, ASCII percent-escapes decoded, every non-alphanumeric character removed; `escaped` is the offset in the
 * result of the first letter or digit that was percent-escaped (the result's length when none was).
 */
function normalized(name: string): { key: string; escaped: number } {
  let key = "";
  let escaped = -1;
  for (let i = 0; i < name.length; i += 1) {
    let char = name[i];
    let fromEscape = false;
    if (char === "%" && /^[0-9A-Fa-f]{2}$/.test(name.slice(i + 1, i + 3))) {
      const code = Number.parseInt(name.slice(i + 1, i + 3), 16);
      char = code < 0x80 ? String.fromCharCode(code) : "";
      fromEscape = true;
      i += 2;
    }
    const lower = char.toLowerCase();
    if (!/^[a-z0-9]$/.test(lower)) continue;
    if (fromEscape && escaped < 0) escaped = key.length;
    key += lower;
  }
  return { key, escaped: escaped < 0 ? key.length : escaped };
}

export const normalizeKey = (name: string): string => normalized(name).key;

/**
 * How a written name classifies. `strong`: a credential name, its value hidden and remembered whatever it looks like.
 * `word`: a name for a credential and for plain data alike (`code`, `state`, `cacheKey`), its value of four or more
 * characters hidden and remembered only when it looks generated, so a later `pending` elsewhere stays. `none`: not a
 * credential name.
 */
export type KeyKind = "strong" | "word" | "none";

export function keyKind(name: string, fields: FieldRules): KeyKind {
  const written = name.toLowerCase();
  if (fields.public.has(written)) return "none";
  if (fields.secret.has(written)) return "strong";
  const { key, escaped } = normalized(name);
  if (key === "") return "none";
  // A percent-escaped letter or digit belongs to the word it spells (`%61uthorization`, `refresh_t%6Fken`), but one
  // before a credential word makes another name (`x%41authorization`, `%31authorization`).
  const at = (offset: number) => offset >= 0 && offset <= escaped;
  if (PARTS.some((part) => at(key.indexOf(part))) || SUFFIXES.some((suffix) => key.endsWith(suffix) && at(key.length - suffix.length))) return "strong";
  return EXACT.has(key) || WORD_SUFFIXES.some((suffix) => key.endsWith(suffix)) ? "word" : "none";
}

/** A value that looks generated: 8+ token characters with a digit or base64 punctuation, or mixed case. */
export const isOpaque = (value: string): boolean =>
  /^[A-Za-z0-9\-._~+/:]{8,}=*$/.test(value) && (/[0-9+/]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));

// One-time codes are short digit strings: remembered under their own names, so a later echo is hidden (as a whole
// word only), while ambiguous names such as `code` and `state` keep the generated-looking rule.
const NUMERIC_CODE_KEYS = new Set(["otp", "otps"]);
const isNumericCode = (name: string, value: string): boolean => NUMERIC_CODE_KEYS.has(normalizeKey(name)) && /^\d{4,12}$/.test(value);

/**
 * Whether a short word's value is remembered: it looks generated, or is a one-time code. An unquoted value may hold
 * text glued after it (`code=abc123def&state=x`), so its start is judged too.
 */
function learned(name: string, value: string, unquoted: boolean): boolean {
  const judged = (text: string) => isOpaque(text) || isNumericCode(name, text);
  return judged(value) || (unquoted && judged(valueStart(value)));
}

const SPACE_BEFORE = String.raw`[ \t\r\n]*`;
// After the separator, also escaped whitespace (serialized pretty-printed JSON); at most seven backslashes keep it linear.
// The view writes an escaped line break or tab as ESCAPED_SPACE.
const SPACE_AFTER = String.raw`(?:[ \t\r\n\u0000]|\\{1,7}[nrt])*`;
// A name may hold brackets (`user[password]`, the form keys of nested objects) and the header-name punctuation `!`
// and `+` (`x-authorization!`).
const KEY_SEPARATOR = new RegExp(String.raw`(\\{0,7}["']?)(?<![A-Za-z0-9_.%[\]!+-])([A-Za-z0-9_.%[\]!+-]+)\1(${SPACE_BEFORE}[:=]${SPACE_AFTER})`, "g");
// A quoted name of several words, such as `"api key":`.
const SPACED_KEY_SEPARATOR = new RegExp(String.raw`(\\{0,7}["'])([A-Za-z0-9_.%-]+(?: [A-Za-z0-9_.%-]+)+)\1(${SPACE_BEFORE}[:=]${SPACE_AFTER})`, "g");
const AUTH_SCHEME = /(?:bearer|basic|digest|negotiate)[ \t]+/iy;
// A TypeScript annotation after `name:` (`token: string = "v"`, `password: Record<string, string> | null = "v"`): the
// type is kept and the value after `=` is read instead. Bounded repetition keeps it linear.
const TYPE_WORD = String.raw`(?:string|number|boolean|bigint|unknown|any|object|null|undefined|Record<[A-Za-z0-9_, ]{0,64}>)(?:\[\])?`;
// A type ends the annotation only where an initializer, a declaration's end or the end of the line follows it, so
// `password: string.test-value` is a value, not a type.
const TYPE_ANNOTATION = new RegExp(String.raw`${TYPE_WORD}(?:[ \t]*\|[ \t]*${TYPE_WORD}){0,8}(?![A-Za-z0-9_$.-])[ \t]*(?:(=(?!=)[ \t]*)|(?=[;,](?:[ \t\r\n]|$)|[)}\]](?:[\s;,)}\]>=:{]|$)|[\r\n]|\/\/|$))`, "y");
// A command-line flag and its value (`--password value`); a value starting with `-` is the next flag.
const FLAG = /(?<![A-Za-z0-9_-])--?([A-Za-z][A-Za-z0-9_-]{0,63})([ \t]+)(?=[^\s-])/g;
// Prose that names a credential before it (`token abc123def`, `Bearer abc123def`, ReviewFn's display patterns): a
// marker is matched without taking its value, so a value ending in another marker still hides the value after it.
const PROSE_MARKER = /\b(?:bearer|token)(?=([ \t]+)([A-Za-z0-9._~+/-]{8,}))/gi;
const BEARER_TOKEN = /(?<![A-Za-z0-9])bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)/gi;
const GLUED_BEARER = /bearer[ \t]+[A-Za-z0-9\-._~+/]+=*/iy;
const UNQUOTED_STOP = new Set([" ", "\t", "\n", "\r", "\f", "\v", "&", ";", ",", "#", '"', "'"]);

/** Whether the character at an offset of the scanned text was decoded from an escape (`\u0022` read as `"`). */
type DecodedAt = (index: number) => boolean;
const NOTHING_DECODED: DecodedAt = () => false;

// End of a quoted value whose opening quote follows `slashes` backslashes; `from` is just after the quote. Each
// escaping level doubles the backslashes, so a quote closes the value when the run before it is congruent to
// `slashes` modulo 2 * (slashes + 1), and when it is spelled the way the opening quote was: a `\u0022` inside a
// literally quoted value is part of the value. The value runs across lines; an unterminated one runs to the end (-1).
function quotedValueEnd(input: string, from: number, slashes: number, quote: string, work: Work, decoded: DecodedAt): number {
  const openerDecoded = decoded(from - 1);
  let index = from;
  while (index < input.length) {
    work.step();
    const char = input[index];
    if (char === "\\" || char === quote) {
      let run = 0;
      while (input[index + run] === "\\") run += 1;
      work.step(run);
      if (input[index + run] === quote) {
        if (run % (2 * (slashes + 1)) === slashes && decoded(index + run) === openerDecoded) return index + run + 1;
        index += run + 1;
      } else {
        index += Math.max(run, 1);
      }
      continue;
    }
    index += 1;
  }
  return -1;
}

// End of text glued to a closing quote or bracket (`"x"TAIL`); a bearer token in it is taken whole.
function gluedEnd(input: string, from: number, work: Work): number {
  let index = from;
  while (index < input.length && input[index] !== "\\" && !UNQUOTED_STOP.has(input[index])) {
    work.step();
    const char = input[index];
    if (char === "}" || char === "]") break;
    if ((char === "b" || char === "B") && !/[A-Za-z0-9]/.test(input[index - 1] ?? "")) {
      GLUED_BEARER.lastIndex = index;
      if (GLUED_BEARER.test(input)) return GLUED_BEARER.lastIndex;
    }
    index += 1;
  }
  return index;
}

// An unquoted value is hidden from its start up to the next whitespace or the end of the text, whatever it holds:
// quotes, brackets and delimiters inside it never end it, so no part of the value can show (text glued after it is
// hidden with it). A shell's escaped blank (`\ `) stays in the value. Keys inside the hidden run are still read (see
// `keyFindings`), so a quoted value of a later key that runs past it is hidden too.
const VALUE_STOP = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);

/** The last whitespace-free run read, so a key inside it finds the run's end without reading it again (linear). */
interface Run {
  from: number;
  end: number;
}

function unquotedValueEnd(input: string, from: number, work: Work, run: Run): number {
  if (from >= run.from && from < run.end && input[from - 1] !== "\\") return run.end;
  let index = from;
  while (index < input.length) {
    work.step();
    const char = input[index];
    if (VALUE_STOP.has(char)) break;
    if (char !== "\\") {
      index += 1;
      continue;
    }
    // A backslash run is read once; an odd run before a space or tab is a shell's escaped blank, part of the value.
    let next = index;
    while (input[next] === "\\") next += 1;
    work.step(next - index);
    index = (next - index) % 2 === 1 && (input[next] === " " || input[next] === "\t") ? next + 1 : next;
  }
  run.from = from;
  run.end = index;
  return index;
}

// Reading for learning only (`keyFindings(…, "learn")`): an unquoted value read with boundaries, so each credential
// glued into one whitespace-free run (`token=…&password=…`) is remembered on its own. It never decides what is hidden
// in place (the run up to the next whitespace is), so a boundary it gets wrong only adds or misses a remembered value.
// A double quote or a closing bracket it did not open ends the value only where the value visibly ends after the run
// of closers it starts (whitespace, punctuation, the end); a delimiter (`&`, `;`, `,`, `#`, `?`) ends it only where
// the next parameter's `name=` follows.
const CLOSERS = /["')}\]>\\]/;
const AFTER_DELIMITER_END = /[\s\\"')}\]>]/;

/**
 * Where a run of closers (escaped quotes too) starting at `index` ends, and whether the value ends before it: before
 * whitespace or the end, and before a delimiter only where more structure or the next `name=` follows.
 */
function closerRun(input: string, index: number, work: Work): { next: number; ends: boolean } {
  let next = index;
  while (next < input.length && CLOSERS.test(input[next])) next += 1;
  work.step(next - index + 1);
  const after = input[next];
  if (after === undefined || /\s/.test(after)) return { next, ends: true };
  if (!DELIMITERS.has(after)) return { next, ends: false };
  const following = input[next + 1];
  if (following === undefined || AFTER_DELIMITER_END.test(following)) return { next, ends: true };
  NEXT_NAME.lastIndex = next + 1;
  return { next, ends: NEXT_NAME.test(input) };
}
const DELIMITERS = new Set(["&", ";", ",", "#", "?"]);
const NEXT_NAME = /[A-Za-z0-9_.%[\]-]+[=:]/y;

function boundedValueEnd(input: string, from: number, work: Work): number {
  let depth = 0;
  let index = from;
  for (; index < input.length; index += 1) {
    work.step();
    const char = input[index];
    if (VALUE_STOP.has(char)) break;
    let quoteAfterSlashes = false;
    if (char === "\\") {
      // A backslash run is read once. Only an odd run escapes what follows: before a double quote it is an escaped
      // quote, before a space or tab a shell's escaped blank, which stays in the value. An even run is part of it.
      let run = index;
      while (input[run] === "\\") run += 1;
      work.step(run - index);
      const odd = (run - index) % 2 === 1;
      quoteAfterSlashes = odd && input[run] === '"';
      if (!quoteAfterSlashes) {
        index = odd && (input[run] === " " || input[run] === "\t") ? run : run - 1;
        continue;
      }
      index = run - 1;
    }
    if (char === '"' || quoteAfterSlashes || ((char === "}" || char === "]") && depth === 0)) {
      // The run of closers is read once: either the value ends before it or the run is part of the value.
      const { next, ends } = closerRun(input, index, work);
      if (ends) break;
      index = next - 1;
      continue;
    }
    if (DELIMITERS.has(char)) {
      NEXT_NAME.lastIndex = index + 1;
      // The look-ahead reads one name and stops at the next delimiter, so each character is read at most twice.
      if (NEXT_NAME.test(input) || index + 1 === input.length) break;
      continue;
    }
    if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") depth -= 1;
  }
  return index;
}

/** Whether a quote, possibly escaped (`\"`), opens at `index`. */
function opensQuote(input: string, index: number, work: Work): boolean {
  let at = index;
  work.step();
  while (input[at] === "\\") at += 1;
  work.step(at - index);
  return input[at] === '"' || input[at] === "'";
}

/**
 * Whether input[from, to) holds a line break, literal or escaped (`\n`, `\\r`); read in one pass, since the view writes
 * an escaped tab like an escaped line break.
 */
function breaksLine(source: string, from: number, to: number, work: Work): boolean {
  work.step(to - from);
  for (let index = from; index < to; index += 1) {
    const char = source[index];
    if (char === "\n" || char === "\r") return true;
    if (char !== "\\") continue;
    while (index + 1 < to && source[index + 1] === "\\") index += 1;
    if (source[index + 1] === "n" || source[index + 1] === "r") return true;
  }
  return false;
}

// End of the bracketed value opening at `start`, across lines; quoted strings (escaped ones too) are skipped. A
// closing bracket that does not match its opener means the structure cannot be read, so the value runs to the end.
function bracketedValueEnd(input: string, start: number, work: Work, decoded: DecodedAt): number {
  const open: string[] = [];
  let index = start;
  while (index < input.length) {
    work.step();
    const char = input[index];
    if (char === "{" || char === "[") {
      open.push(char === "{" ? "}" : "]");
      index += 1;
    } else if (char === "}" || char === "]") {
      if (open.pop() !== char) return input.length;
      index += 1;
      if (open.length === 0) return index;
    } else if (char === "\\" || char === '"' || char === "'") {
      let slashes = 0;
      while (input[index + slashes] === "\\") slashes += 1;
      const quote = input[index + slashes];
      if (quote === '"' || quote === "'") {
        const end = quotedValueEnd(input, index + slashes + 1, slashes, quote, work, decoded);
        if (end < 0) return input.length;
        index = end;
      } else {
        index += slashes;
      }
    } else {
      index += 1;
    }
  }
  return index;
}

interface Value {
  start: number;
  end: number;
  /** Where reading for keys goes on: glued text after a closing quote or bracket, or an unquoted value's start. */
  tail: number;
  quoted: boolean;
  bracketed: boolean;
}

// The value at `start`: a bracketed value, or an optional auth scheme and then a quoted string or an unquoted token.
function scanValue(input: string, start: number, work: Work, decoded: DecodedAt, run: Run, mode: Mode): Value | null {
  if (input[start] === "{" || input[start] === "[") {
    const tail = bracketedValueEnd(input, start, work, decoded);
    return { start, end: gluedEnd(input, tail, work), tail, quoted: false, bracketed: true };
  }
  AUTH_SCHEME.lastIndex = start;
  const position = AUTH_SCHEME.exec(input) ? AUTH_SCHEME.lastIndex : start;
  let slashes = 0;
  while (input[position + slashes] === "\\") slashes += 1;
  const quote = input[position + slashes];
  if (quote === '"' || quote === "'") {
    const closed = quotedValueEnd(input, position + slashes + 1, slashes, quote, work, decoded);
    const tail = closed < 0 ? input.length : closed;
    // The quotes stay; what they enclose (and anything glued after them) is hidden.
    const inner = position + slashes + 1;
    const end = gluedEnd(input, tail, work);
    return { start: position === start ? inner : start, end: end > tail || closed < 0 ? end : tail - slashes - 1, tail, quoted: true, bracketed: false };
  }
  for (const from of position === start ? [start] : [position, start]) {
    if (mode === "learn") {
      const end = boundedValueEnd(input, from, work);
      if (end > from) return { start, end, tail: end, quoted: false, bracketed: false };
      continue;
    }
    const end = unquotedValueEnd(input, from, work, run);
    if (end > from) return { start, end, tail: start, quoted: false, bracketed: false };
  }
  return null;
}

function lineEnd(input: string, start: number, work: Work): number {
  let index = start;
  while (index < input.length && input[index] !== "\n" && input[index] !== "\r") index += 1;
  work.step(index - start);
  return index;
}

/**
 * What `keyFindings` reads for: `"hide"` finds every part to hide in place (an unquoted value up to the next
 * whitespace); `"learn"` reads unquoted values with boundaries and is used only for the values it captures, which are
 * remembered on top of what `"hide"` captures, so each credential glued into one run is remembered on its own.
 */
export type Mode = "hide" | "learn";

/** The value of every credential-named assignment and every bearer token in the view, as input spans. */
export function keyFindings(view: View, fields: FieldRules, work: Work, mode: Mode = "hide"): Finding[] {
  const learning = mode === "learn";
  const input = view.text;
  const decoded: DecodedAt = view.origin ? (index) => isDecoded(view, index) : NOTHING_DECODED;
  const found: Finding[] = [];
  const add = (start: number, end: number, capture: boolean, runs = false) => {
    if (end <= start) return;
    const decodedValue = capture && view.origin ? input.slice(start, end) : undefined;
    found.push({
      span: toInput(view, start, end),
      capture,
      ...(decodedValue && !decodedValue.includes(ESCAPED_SPACE) ? { decoded: decodedValue } : {}),
      ...(capture && runs ? { runs } : {}),
    });
  };
  const run: Run = { from: 0, end: 0 };
  // The last unquoted value hidden: a key inside it whose unquoted value ends with it adds nothing, so reading the
  // keys inside a hidden run stays linear.
  const hidden = { start: -1, end: -1 };
  for (const separator of fields.separator ? [KEY_SEPARATOR, SPACED_KEY_SEPARATOR, fields.separator] : [KEY_SEPARATOR, SPACED_KEY_SEPARATOR]) {
    separator.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = separator.exec(input)) !== null) {
      work.step(match[0].length);
      const valueStart = match.index + match[0].length;
      const kind = keyKind(match[2], fields);
      if (kind === "none") continue;
      let valueFrom = valueStart;
      if (match[3].includes(":")) {
        TYPE_ANNOTATION.lastIndex = valueStart;
        const typed = TYPE_ANNOTATION.exec(input);
        if (typed) {
          work.step(typed[0].length);
          separator.lastIndex = valueStart + typed[0].length;
          if (!typed[1]) continue;
          valueFrom = valueStart + typed[0].length;
        }
      }
      // `password=` with nothing after it on its line has no value: the next line (`user=alice`, `[INFO] ready`) is
      // not read as one, unless it opens with a quote (`password=\n  "value"`), which can only be the value.
      const equals = match[3].indexOf("=");
      if (equals >= 0 && !opensQuote(input, valueStart, work)) {
        const [from, to] = toInput(view, valueStart - match[3].length + equals, valueStart);
        if (breaksLine(view.source, from, to, work)) continue;
      }
      const value = scanValue(input, valueFrom, work, decoded, run, mode);
      const headerLine = (value === null || !value.quoted) && match[3].includes(":") && LINE_KEYS.has(normalizeKey(match[2]));
      if (headerLine) {
        const end = Math.max(lineEnd(input, valueStart, work), value?.end ?? valueStart);
        // The scheme word (`Bearer`, `Basic`) is not the credential and stays readable.
        AUTH_SCHEME.lastIndex = valueStart;
        add(AUTH_SCHEME.exec(input) ? AUTH_SCHEME.lastIndex : valueStart, end, false);
        separator.lastIndex = Math.max(separator.lastIndex, end);
        continue;
      }
      if (!value || value.end <= value.start) continue;
      const unquoted = !learning && !value.quoted && !value.bracketed;
      if (unquoted && value.start >= hidden.start && value.end <= hidden.end) continue;
      // A short word's value of one to three characters (`state=ok`) is plain data.
      if (kind === "word" && value.end - value.start < 4) continue;
      add(value.start, value.end, !value.bracketed && (kind === "strong" || learned(match[2], input.slice(value.start, value.end), unquoted)), unquoted);
      if (unquoted) [hidden.start, hidden.end] = [value.start, value.end];
      // Text glued to the value, and an unquoted value itself, is read again, so a credential key in it takes its
      // value in too.
      separator.lastIndex = Math.max(separator.lastIndex, value.tail < value.end ? value.tail : value.end);
    }
  }
  FLAG.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FLAG.exec(input)) !== null) {
    work.step(match[0].length);
    const kind = keyKind(match[1], fields);
    if (kind === "none") continue;
    const value = scanValue(input, match.index + match[0].length, work, decoded, run, mode);
    // As for `name=value`, only a short word's value under four characters is plain data (`--code ok`).
    if (!value || value.end <= value.start || (kind === "word" && value.end - value.start < 4)) continue;
    const unquoted = !learning && !value.quoted && !value.bracketed;
    add(value.start, value.end, !value.bracketed && (kind === "strong" || learned(match[1], input.slice(value.start, value.end), unquoted)), unquoted);
    // A flag inside a quoted or bracketed value (or, when learning, any value) is part of it: reading on after it
    // keeps the scan linear. When hiding, a flag glued into an unquoted value is read, so its own value after the next
    // whitespace is hidden too.
    if (learning || value.quoted || value.bracketed) FLAG.lastIndex = Math.max(FLAG.lastIndex, value.end);
  }
  // Prose markers and bearer tokens are read the same way in both modes, so learning adds nothing there.
  if (learning) return found;
  PROSE_MARKER.lastIndex = 0;
  for (const match of input.matchAll(PROSE_MARKER)) {
    work.step(match[0].length + match[1].length + match[2].length);
    const start = match.index! + match[0].length + match[1].length;
    add(start, start + match[2].length, true);
  }
  BEARER_TOKEN.lastIndex = 0;
  for (const match of input.matchAll(BEARER_TOKEN)) {
    work.step(match[0].length);
    const start = match.index! + match[0].length - match[1].length;
    add(start, match.index! + match[0].length, true);
  }
  return found;
}
