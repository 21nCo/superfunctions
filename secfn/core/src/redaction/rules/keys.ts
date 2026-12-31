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
import { decodedValue, ESCAPED_SPACE, isDecoded, toInput, type View } from "./escapes.js";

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
  /**
   * The capture is a long value read on past an apostrophe: each `'` and `&` in it multiplies its encoded spellings, so
   * the registry looks for the longer ones on their own to keep that fast (see `Registry.add`).
   */
  long?: boolean;
  /** The capture is a Basic credential by its scheme: its password is remembered at any length. */
  basic?: boolean;
  /** The capture is the credential of an HTTP header written in text, or a bearer token: it must be remembered. */
  header?: boolean;
  /** The capture was inferred from the encoding without an explicit Basic scheme. */
  guess?: boolean;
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
// Key suffixes that use value-aware classification.
const WORD_SUFFIXES = ["key", "keys"];
// For these names an unquoted `name: value` hides the rest of the line.
export const LINE_KEYS = new Set(["authorization", "proxyauthorization", "cookie", "setcookie"]);

/**
 * Lowercase, ASCII percent-escapes decoded, every non-alphanumeric character removed; `escaped` is the offset in the
 * result of the first letter or digit that was percent-escaped (the result's length when none was); `segments`, the
 * offset in the result of each opening bracket (`[`, `%5B`), where a bracketed segment of the name begins.
 */
function normalized(name: string): { key: string; escaped: number; segments: number[]; limit: Int32Array } {
  let key = "";
  let escaped = -1;
  const segments: number[] = [];
  // The offset of the first escaped letter or digit in each segment after the first (-1 when none).
  const escapedIn: number[] = [];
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
    if (lower === "[" && segments[segments.length - 1] !== key.length) {
      segments.push(key.length);
      escapedIn.push(-1);
    }
    if (!/^[a-z0-9]$/.test(lower)) continue;
    if (fromEscape && escaped < 0) escaped = key.length;
    if (fromEscape && escapedIn.length > 0 && escapedIn[escapedIn.length - 1] < 0) escapedIn[escapedIn.length - 1] = key.length;
    key += lower;
  }
  // For each offset of the result, the first escaped letter or digit of the segment holding it, read in one pass.
  const limit = new Int32Array(key.length + 1);
  for (let offset = 0, segment = 0; offset <= key.length; offset += 1) {
    while (segment < segments.length && segments[segment] <= offset) segment += 1;
    const first = segment === 0 ? escaped : escapedIn[segment - 1];
    limit[offset] = first < 0 ? key.length : first;
  }
  return { key, escaped: escaped < 0 ? key.length : escaped, segments, limit };
}

export const normalizeKey = (name: string): string => normalized(name).key;

/**
 * Classifies a written name for the redaction and credential registry rules.
 */
export type KeyKind = "strong" | "word" | "none";

export function keyKind(name: string, fields: FieldRules): KeyKind {
  const written = name.toLowerCase();
  if (fields.public.has(written)) return "none";
  if (fields.secret.has(written)) return "strong";
  const { key, segments, limit } = normalized(name);
  if (key === "") return "none";
  // A percent-escaped letter or digit belongs to the word it spells (`%61uthorization`, `refresh_t%6Fken`), but one
  // before a credential word makes another name (`x%41authorization`, `%31authorization`). One in an earlier bracketed
  // segment belongs to that segment (`user%5B%61%5D%5Btoken%5D`).
  const at = (offset: number) => offset >= 0 && offset <= limit[offset];
  // Every place a credential word is written counts, so one an escape disqualifies does not hide a later one
  // (`user[%78password][password]`); each search starts past the last, so each word reads the name once.
  const holds = (part: string) => {
    for (let index = key.indexOf(part); index >= 0; index = key.indexOf(part, index + 1)) if (at(index)) return true;
    return false;
  };
  // A credential suffix ends the name, or the part of it before a bracketed segment: the segments after a credential
  // name are its indexes or sub-keys (`token[]`, `token[a][b][c][d]`, `user[token][0]`), so the value is still the
  // credential. Each end is checked in constant work, so a name with many segments stays linear.
  const endsWith = (end: number) => SUFFIXES.some((suffix) => end >= suffix.length && key.startsWith(suffix, end - suffix.length) && at(end - suffix.length));
  if (PARTS.some(holds) || endsWith(key.length) || segments.some(endsWith)) return "strong";
  return EXACT.has(key) || WORD_SUFFIXES.some((suffix) => key.endsWith(suffix)) ? "word" : "none";
}

/** A value that looks generated: 8+ token characters with a digit or base64 punctuation, or mixed case. */
export const isOpaque = (value: string): boolean =>
  /^[A-Za-z0-9\-._~+/:]{8,}=*$/.test(value) && (/[0-9+/]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));

// One-time codes are short digit strings: remembered under their own names, so a later echo is hidden (as a whole
// word only), while ambiguous names such as `code` and `state` keep the generated-looking rule.
const NUMERIC_CODE_KEYS = new Set(["otp", "otps"]);

/**
 * Whether a value of the short word `name` is remembered: it looks generated, or is a one-time code. The name is read
 * once, so judging many values under a long one stays linear.
 */
export function wordJudge(name: string): (value: string) => boolean {
  const numeric = NUMERIC_CODE_KEYS.has(normalizeKey(name));
  return (value) => isOpaque(value) || (numeric && /^\d{4,12}$/.test(value));
}

/**
 * Whether a short word's value is remembered (see `wordJudge`). An unquoted value may hold text glued after it
 * (`code=abc123def&state=x`), so its start is judged too.
 */
export function learned(name: string, value: string, unquoted: boolean): boolean {
  const judged = wordJudge(name);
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
// What follows a type on the next, indented line of source code, so that line is no credential folded after a header
// whose value only reads as a type (`Authorization: string\n  <credential>`): the rest of the type (`| CustomAuth`),
// a statement or a member with a modifier (`private readonly url`, `return x`), a member, a method, an
// index signature, an initializer or a decorator (`cookie?: string`, `send(): void`, `[key: string]: string`,
// `retries = 3`, `@IsString()`), a closing bracket or a comment.
const DECLARATION_LINE = new RegExp([
  String.raw`[|&][ \t]*(?:["'\x60{([]|(?:(?:readonly|keyof|typeof|unique)[ \t]+)?[A-Za-z_$][\w$.]{0,63}(?:\[\])?[ \t]*(?:[<|&;,=)}\r\n]|\/[/*]|$))`,
  String.raw`(?:export|import|function|return|throw|await|const|let|var)[ \t]+(?:["'{([]|[\w$.]{1,64}(?:[\s;,:(<)[]|$))`,
  String.raw`(?:(?:public|private|protected|static|abstract|readonly|declare|override|accessor|async|get|set|type|class|interface|enum)[ \t]+){1,6}(?:\[|[\w$#]{1,64}(?:[?!]?:[ \t\r\n]|[(<;]|[ \t]+[={]))`,
  String.raw`(?:if|for|while|switch)[ \t]*\(`,
  String.raw`[\w$#]{1,64}[ \t]+=[ \t]`,
  String.raw`@[A-Za-z_$][\w$.]{0,63}\(`,
  String.raw`\*(?:[ \t\r\n/]|$)`,
  String.raw`["']?[\w$#-]{1,64}["']?[?!]?:(?:[ \t\r\n]|$)`,
  String.raw`(?:[A-Za-z_$#][\w$]{0,63}\??)?(?:<[^<>\r\n]{0,64}>)?\((?:[ \t]*(?:\)[ \t]*[:{;]|\.{3}|[\r\n])|(?:[a-z]+[ \t]+){0,3}[\w$]{1,64}\??:[ \t])`,
  String.raw`\[[ \t]*[\w$]{1,64}[ \t]*(?::|in[ \t])`,
  String.raw`[)}\]](?:[\s;,)}\]>={]|$)`,
  String.raw`\/\/[ \t]|\/\*`,
].join("|"), "y");
// A command-line flag and its value (`--password value`); a value starting with `-` is the next flag.
const FLAG = /(?<![A-Za-z0-9_-])--?([A-Za-z][A-Za-z0-9_-]{0,63})([ \t]+)(?=[^\s-])/g;
// Prose that names a credential before it (`token abc123def`, `Bearer abc123def`, ReviewFn's display patterns): a
// marker is matched without taking its value, so a value ending in another marker still hides the value after it.
const PROSE_MARKER = /\b(?:bearer|token)(?=([ \t]+)([A-Za-z0-9._~+/-]{8,}))/gi;
const BEARER_TOKEN = /(?<![A-Za-z0-9])bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)/gi;
// A header's name before a colon: `Authorization`, or one with a hyphen, but for a cookie header's.
const HEADER_KEY = /^(?!.*cookie)(?:authorization$|.*-)/i;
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
  /** Where the text an apostrophe last added to a quoted value starts and ends: a value closing in it adds none. */
  added: Span;
  /** The rest of the line a quoted value was last followed by (see `strayQuote`). */
  strings: Strings;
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

/** Longest bracketed value remembered whole; a longer one is remembered by its parts only (its JSON spellings grow fast). */
const MAX_WHOLE_BRACKET = 512;
/** Literal values used in field classification. */
export const LITERALS = new Set(["true", "false", "null", "undefined"]);
// What ends an unquoted scalar inside a bracketed value (an escaped line break or tab reads as ESCAPED_SPACE).
const BRACKET_STRUCTURE = /[\s{}[\],:\u0000]/;
/** A name inside a bracketed value, classified once: a credential name, a short word, or neither. */
interface Name {
  kind: "credential" | "word" | "none";
  /** A one-time-code name (`otp`), whose bare digit values count. */
  numeric: boolean;
}
/** The name an outermost array's elements go under: they are the credential itself. */
const OUTERMOST: Name = { kind: "credential", numeric: false };

/**
 * Finds credentials within a bracketed value by syntax, field classification and value shape. Reads each character
 * once.
 */
function bracketParts(input: string, start: number, end: number, work: Work, decoded: DecodedAt, fields: FieldRules): Span[] {
  const spans: Span[] = [];
  // A name is classified once, when it is read (charged by its length), and the result is kept with it, so the elements
  // of an array under a long key never classify that key again.
  const classify = (text: string): Name => {
    work.step(text.length);
    const kind = keyKind(text, fields);
    return { kind: kind === "strong" ? "credential" : kind, numeric: NUMERIC_CODE_KEYS.has(normalizeKey(text)) };
  };
  // Each open bracket: whether it is an array, and the name its elements go under.
  const open: { array: boolean; name: Name | undefined }[] = [];
  let key: Name | undefined;
  const keyAt = (from: number) => {
    let after = from;
    while (after < end && /[ \t\r\n\u0000]/.test(input[after])) after += 1;
    work.step(after - from);
    return input[after] === ":";
  };
  // `after` is where a following `:` would be: past a string's closing quote. Only an unquoted `true`, `false`, `null`
  // or `undefined` is a literal; a quoted one is a string like any other.
  const part = (from: number, to: number, after: number, text: string, quoted: boolean) => {
    if (keyAt(after)) {
      key = classify(text);
      return;
    }
    const top = open[open.length - 1];
    const name = top?.array ? top.name : key;
    key = undefined;
    if (to <= from || (!quoted && LITERALS.has(text))) return;
    // A bare number (`"maxAge": 86400000`) counts only under a credential or one-time-code key.
    const generated = name?.kind === "word"
      ? isOpaque(text) || (name.numeric && /^\d{4,12}$/.test(text))
      : isOpaque(text) && !/^\d+$/.test(text);
    if (name?.kind === "credential" || generated) spans.push([from, to]);
  };
  let index = start;
  while (index < end) {
    work.step();
    const char = input[index];
    if (char === "{" || char === "[") {
      const top = open[open.length - 1];
      const name = open.length === 0 ? OUTERMOST : top.array ? top.name : key;
      open.push({ array: char === "[", name });
      key = undefined;
      index += 1;
      continue;
    }
    if (char === "}" || char === "]") {
      open.pop();
      key = undefined;
      index += 1;
      continue;
    }
    if (char === "\\" || char === '"' || char === "'") {
      let slashes = 0;
      while (input[index + slashes] === "\\") slashes += 1;
      work.step(slashes);
      const quote = input[index + slashes];
      if (quote !== '"' && quote !== "'") {
        index += Math.max(slashes, 1);
        continue;
      }
      const inner = index + slashes + 1;
      const closed = quotedValueEnd(input, inner, slashes, quote, work, decoded);
      if (closed < 0 || closed > end) break;
      const contentEnd = closed - slashes - 1;
      part(inner, contentEnd, closed, input.slice(inner, contentEnd), true);
      index = closed;
      continue;
    }
    if (BRACKET_STRUCTURE.test(char)) {
      if (char === ",") key = undefined;
      index += 1;
      continue;
    }
    let stop = index;
    while (stop < end && !BRACKET_STRUCTURE.test(input[stop]) && input[stop] !== "\\" && input[stop] !== '"' && input[stop] !== "'") stop += 1;
    work.step(stop - index);
    part(index, stop, stop, input.slice(index, stop), false);
    index = stop;
  }
  return spans;
}

// What ends a cookie's value: characters a cookie value cannot hold (RFC 6265 cookie-octet) and an escaped line break,
// so JSON or text glued after the header (`sid=abc","n":1}`, `sid=abc\nnext`) is not part of it.
const SESSION_COOKIE = /(?:sid|sessid|session)$/;
const COOKIE_VALUE_END = /[\s",;\\\u0000]/;

/**
 * Whether a cookie's value is remembered: under a credential name (judged without the word `cookie`, which every cookie
 * is), as a session cookie (`sid`, `PHPSESSID`, `connect.sid`) whatever it looks like, or when it looks generated.
 */
export const isCredentialCookie = (name: string, value: string, fields: FieldRules): boolean => cookieJudge(name, fields)(value);

/** `isCredentialCookie` for many values of one cookie, whose name is read once. */
export function cookieJudge(name: string, fields: FieldRules): (value: string) => boolean {
  const named = name.replace(/cookie/gi, "");
  const certain = SESSION_COOKIE.test(normalizeKey(named)) || keyKind(named, fields) === "strong";
  const judged = wordJudge(named);
  return (value) => !LITERALS.has(value) && (certain || judged(value));
}

interface Cookie {
  name: string;
  span: Span;
  /** The line before a folded `=`: a name, or a cookie written without one, whose value it then is. */
  folded: boolean;
}

/**
 * Each cookie in input[from, to) (`session=…; theme=…`), or only the first one (`first`, a Set-Cookie line, whose
 * other parts are attributes such as `Path=/`): its name and the span of its value, without surrounding quotes (escaped
 * ones too) and without text a cookie value cannot hold. A cookie written without a name is its own value.
 */
function cookieValues(input: string, from: number, to: number, first: boolean, work: Work, breakAt: (index: number) => boolean): Cookie[] {
  const cookies: Cookie[] = [];
  // Each character of the part is read at most three times: once to find its cookie, once inside that cookie's value,
  // and once more when a folded `=` makes the line before it both a nameless cookie and a name (once per cookie).
  work.step(3 * (to - from));
  let start = from;
  let equals = -1;
  // Whether the cookie read so far (its value, once it has a `=`) holds more than blanks: a line break (a header folded
  // onto its next line, written or escaped; `breakAt` tells an escaped break from an escaped tab) then ends it, while
  // a value that only starts on the next line (`sid=\n  …`) runs on, and so does a name whose `=` starts the next
  // line (`sid\n  =…`).
  let content = false;
  // Where the fold read last ends (the next line's content), so the breaks inside it do not read it again.
  let foldTo = from;
  // The cookie in input[part, index), its value after `equals` (or the whole part, a cookie written without a name).
  const emit = (part: number, equalsAt: number, index: number, folded = false) => {
    let valueFrom = equalsAt < 0 ? part : equalsAt + 1;
    while (valueFrom < index && /[ \t\r\n\\\u0000]/.test(input[valueFrom])) valueFrom += 1;
    if (input[valueFrom] === '"') valueFrom += 1;
    let valueTo = valueFrom;
    while (valueTo < index && !COOKIE_VALUE_END.test(input[valueTo])) valueTo += 1;
    if (valueTo > valueFrom) cookies.push({ name: equalsAt < 0 ? "" : input.slice(part, equalsAt).trim(), span: [valueFrom, valueTo], folded });
  };
  for (let index = from; index <= to; index += 1) {
    const char = input[index];
    const lineBreak = index < to && breakAt(index);
    let ends = lineBreak && content;
    if (ends && equals < 0) {
      if (index < foldTo) {
        ends = false;
      } else {
        // The line break (CRLF too, written or escaped), blank lines after it, then the next line's blanks.
        let line = index;
        let next = index;
        while (next < to && (headerBlank(input[next]) || breakAt(next))) {
          if (breakAt(next)) line = next + 1;
          next += 1;
        }
        work.step(next - index);
        if (next > line && next < to && input[next] === "=") {
          // Read either way: the line so far may be a cookie written without a name (its own value), or the name.
          ends = false;
          foldTo = next;
          emit(start, -1, index, true);
        }
      }
    }
    if (index < to && char !== ";" && !ends) {
      if (char === "=" && equals < 0) {
        equals = index;
        content = false;
      } else if (!lineBreak && char !== " " && char !== "\t" && char !== ESCAPED_SPACE) {
        content = true;
      }
      continue;
    }
    emit(start, equals, index);
    if (first) break;
    start = index + 1;
    equals = -1;
    content = false;
  }
  return cookies;
}

// What ends the credential after an authorization scheme: whitespace (an escaped line break too), or a quote, comma or
// backslash glued after it.
const CREDENTIAL_END = /[\s",\\\u0000]/;
// A parameter list (`username="x", response="y"`, `Credential=…`): not one credential token. Base64 `=` padding is not.
const AUTH_PARAMS = /=[^=]/;
// Scheme names: one alone on an authorization line is not the credential.
export const SCHEME_NAMES = new Set(["bearer", "basic", "digest", "negotiate", "token", "dpop", "bot", "oauth", "apikey", "hoba", "mutual", "ntlm"]);
// Request-signature schemes, which name a parameter list and never a credential of their own: also not the credential
// when alone (AWS SigV4 and SigV4a, Google's GOOG4, and the Alibaba, Tencent and Huawei variants).
const SIGNATURE_SCHEMES = new Set([
  "aws4-hmac-sha256", "aws4-ecdsa-p256-sha256", "goog4-hmac-sha256", "goog4-rsa-sha256", "acs3-hmac-sha256", "tc3-hmac-sha256", "sdk-hmac-sha256",
]);
// Lowercasing turns the Kelvin sign into `k`, so a word holding one is ruled out first: only ASCII spells a scheme.
export const isSchemeName = (word: string): boolean => /^[\w-]+$/.test(word) && (SCHEME_NAMES.has(word.toLowerCase()) || SIGNATURE_SCHEMES.has(word.toLowerCase()));
// Text another tool wrote in place of a credential (`[gone]`, `<hidden>`). No scheme has this form.
const PLACEHOLDER = /^(?:\[[^\]]*\]|<[^>]*>|\([^)]*\)|\{[^}]*\})$/;
// The second reading's words (see `secondReading`): a scheme's characters, a credential of base64 or token characters, and
// the schemes that carry one credential, which may then hold an equals sign.
const SCHEME_TOKEN = /^[\w!#$%&'*+.^`|~-]+$/;
const TOKEN68 = /^[\w.~+/-]+=*$/;
const TOKEN_SCHEMES = new Set(["apikey", "basic", "bearer", "bot", "dpop", "negotiate", "ntlm", "token"]);
// How a placeholder of several words (`[not shown]`) ends, by how it starts.
const PLACEHOLDER_END = new Map([["[", "]"], ["<", ">"], ["(", ")"], ["{", "}"]]);
// A word and a plain credential in single quotes after it, which the first reading has whole when the word is a scheme.
const QUOTED_CREDENTIAL = /([\w-]+)[ \t]+'[\w.~+/=-]+'/y;
// What the second reading takes for no scheme at the start of a line: the first word of a stack frame, of a request or of
// a statement, and what does not start with a letter.
const PLAIN_START = /^(?:[^A-Za-z]|(?:at|await|by|case|del|delete|file|from|get|head|import|in|patch|post|put|request|return|see|throw|to|user|version)$)/i;
// And for no credential after such a word: a URL, a path, a place in a file, a file's name, a date, a version or a number.
const PLAIN_WORD = /^(?:[a-z][a-z+.-]*:\/\/|(?:\.{0,2}|~)\/[\w.@-]+[/.]|\d{4}-\d\d-\d\d|v?\d+(?:\.\d+)+(?:-|$)|\d+$|0x|http\/\d)|:\d+(?::\d+)?(?::in)?$|\.[a-z]{1,4}\d?$/i;
/** Whether a character ends a word on an authorization header's line. */
const headerBlank = (char: string): boolean => VALUE_STOP.has(char) || char === ESCAPED_SPACE;
// What makes a quote before it an apostrophe of a word, or the opening quote of a parameter's value.
const WORD_CHAR = /[\w\p{L}\p{M}\p{N}]/u;
// A character written as an escape the view leaves alone (`\u00e9`).
const ESCAPED_CHAR = /\\{1,7}u([0-9A-Fa-f]{4})/y;
/** Whether a word character, written or escaped, is at `index`. */
function wordCharAt(input: string, index: number): boolean {
  ESCAPED_CHAR.lastIndex = index;
  const escaped = ESCAPED_CHAR.exec(input);
  const code = escaped ? Number.parseInt(escaped[1], 16) : input.codePointAt(index);
  return code !== undefined && WORD_CHAR.test(String.fromCodePoint(code));
}
// The start of a Python string literal with a prefix (`b'…'`, `rb'…'`), up to its quote.
const STRING_PREFIX = /(?:^|[^\w'])[bruf]{1,2}$/i;
const VALUE_CHAR = /[\w/]/;
// What follows a quote that closes a string, where no opening quote before it is known.
const AFTER_CLOSING_QUOTE = /[\s\\"')\]}>,;:\u0000]/;
// A header or field name (`Host:`, `Content-Type:`): the next line of an indented block, not a folded credential.
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9_-]*:$/;
// A parameter name before a quoted value (`username="…"`): the token stops at the quote.
const PARAM_NAME = /^[A-Za-z][\w-]*=$/;

/** The quotes open where a header starts. */
interface Quotes {
  /** Each double-quoted string the header is in, outermost first, as the spelling of its quotes (see `quoteLevel`). */
  double: number[];
  /** The spelling of the single quote open where the header starts, or null; an apostrophe (`it's`) opens none. */
  single: number | null;
}

interface Value {
  start: number;
  end: number;
  /** Where reading for keys goes on: glued text after a closing quote or bracket, or an unquoted value's start. */
  tail: number;
  quoted: boolean;
  bracketed: boolean;
  /** Where a single-quoted value's last closing quote ends (see `closingQuotes`). */
  last?: number;
  /** The earlier places a single-quoted value may end at, the first closing quote's first (see `closingQuotes`). */
  cuts?: number[];
  /**
   * For a value that closes in the text an apostrophe added to an earlier one (`token='a'b&password='it's&more'`): its
   * opening quote, where it first closes, and where that text ends. That text is hidden already; `keyFindings` reads
   * this value on past its own apostrophes up to the next such value's opening quote, so no two read the same (linear).
   */
  nested?: [quote: number, closed: number, to: number];
}

/** Whether a strong credential's value is short enough to be remembered whole. */
const rememberedWhole = (value: Value): boolean => !value.bracketed || value.end - value.start <= MAX_WHOLE_BRACKET;
/** Longest value read on past an apostrophe that is remembered as any other value is (see `Finding.long`). */
const MAX_SPELLED_APOSTROPHE = 4_096;
const isLong = (value: Value, end = value.end): boolean => value.cuts !== undefined && end - value.start > MAX_SPELLED_APOSTROPHE;
/** Most characters the ends between a value's first and last ones add to what is remembered (see `valueCuts`). */
const MAX_CUT_CHARS = MAX_SPELLED_APOSTROPHE;

const isSpace = (char: string): boolean => char === " " || char === "\t";
// What follows a quote that closes a value: a blank, another quote or a delimiter, also after a sentence's punctuation.
const AFTER_VALUE = /[.!]?(?:[\s\\"')\]}>,;:&#?|\u0000]|$)/y;

/** Whether a blank, a delimiter, sentence punctuation or the end follows the quote at `index`. */
function endsAfter(input: string, index: number): boolean {
  AFTER_VALUE.lastIndex = index + 1;
  return AFTER_VALUE.test(input);
}

/** Whether a word goes on at `index`, after an apostrophe: at a letter or digit, not at a `_`. */
const inWord = (input: string, index: number): boolean => input[index] !== "_" && wordCharAt(input, index);

/** The next single quote from `from`, before `to` and on the same line (written or escaped), or -1. */
function nextQuote(input: string, from: number, to: number, work: Work): number {
  let at = from;
  while (at < to && input[at] !== "'" && input[at] !== "\n" && input[at] !== "\r" && input[at] !== ESCAPED_SPACE) at += 1;
  work.step(at - from + 1);
  return at < to && input[at] === "'" ? at : -1;
}

/**
 * The closing quote of the separate string that the quote at `opener` opens (`user='bob'`, `''`, `'it''s'`), or -1 when
 * it opens none for sure: a quote that a blank or a delimiter follows may as well close a value (`'… x=' next`), and so
 * may one after which another quote opens first.
 */
function stringClose(input: string, opener: number, to: number, work: Work): number {
  let at = nextQuote(input, opener + 1, to, work);
  if (at >= 0 && input.slice(opener + 1, at).trim() === "") return endsAfter(input, at) ? at : -1;
  if (endsAfter(input, opener)) return -1;
  while (at >= 0) {
    const before = input[at - 1];
    if (inWord(input, at + 1)) {
      if (!WORD_CHAR.test(before)) return -1;
      at = nextQuote(input, at + 1, to, work);
    } else if (input[at + 1] === "'" && inWord(input, at + 2)) at = nextQuote(input, at + 2, to, work);
    else return isSpace(before) || (before === "=" && !endsAfter(input, at)) ? -1 : at;
  }
  return -1;
}

/** The rest of a line read last for a quote that closes no string of its own: where its strings end, and that quote. */
interface Strings {
  ends: Set<number>;
  stray: number;
}

/**
 * The next single quote from `from`, just after a quote that may close a value, that belongs to no separate string and
 * to no word (`isn't`), or -1: the value may as well run on to it (`'the users' words'`). `read` keeps the rest of the
 * line read last, so the later values on it do not read it again (linear).
 */
function strayQuote(input: string, from: number, to: number, work: Work, read: Strings): number {
  if (read.ends.has(from)) return read.stray;
  read.ends = new Set([from]);
  read.stray = -1;
  let at = nextQuote(input, from, to, work);
  while (at >= 0) {
    const word = WORD_CHAR.test(input[at - 1]);
    const glued = inWord(input, at + 1);
    if (word && !glued) break;
    let next = at + 1;
    if (!word) {
      const close = stringClose(input, at, to, work);
      if (close < 0) {
        // It opens no string, so it closes the value itself, or the next quote that no word character follows does.
        if (!glued && (!isSpace(input[at - 1]) || endsAfter(input, at))) break;
        do at = nextQuote(input, at + 1, to, work); while (at >= 0 && inWord(input, at + 1));
        break;
      }
      next = close + 1;
      read.ends.add(next);
    }
    at = nextQuote(input, next, to, work);
  }
  read.stray = at;
  return at;
}

/**
 * Every quote, in order, that may close a single-quoted value whose first closing quote is before `closed`, reading no
 * further than `to`. A quote closes the value without doubt only where a blank, a delimiter or the end follows it and
 * the later quotes on its line all belong to strings or words of their own. In any other case the value may run on to a
 * later quote (`'it's&more'`, `'the users' words'`), and it is hidden up to the last one: hiding text after the value
 * is safe, showing a part of it is not.
 */
function closingQuotes(input: string, closed: number, to: number, work: Work, read: Strings): number[] {
  const quotes = [closed - 1];
  for (let end = closed; ; ) {
    const next = endsAfter(input, end - 1) && input[end] !== "'" ? strayQuote(input, end, to, work, read) : nextQuote(input, end, to, work);
    if (next < 0) return quotes;
    quotes.push(next);
    end = next + 1;
  }
}

/**
 * The value `value` hidden up to the last quote that may close it (see `closingQuotes`), with the earlier ends to
 * remember it up to as well, since any of them may be the real one: the first, and of the others that no word character
 * follows the outermost two and, from the outside in, as many as fit a few times the value's own length.
 */
function valueCuts(input: string, value: Value, closed: number, to: number, work: Work, read: Strings): Value {
  const quotes = closingQuotes(input, closed, to, work, read);
  const last = quotes[quotes.length - 1];
  const end = Math.max(value.end, quotedEnd(input, last + 1, 0, work));
  const others = quotes.slice(1).filter((quote) => !inWord(input, quote + 1));
  work.step(quotes.length);
  const cuts = new Set(quotes.length > 1 ? [value.end, closed - 1] : []);
  // A long value is not remembered twice for a word's ending after its last quote (`it's`): that costs too much.
  if (!inWord(input, last + 1) || end - value.start <= MAX_SPELLED_APOSTROPHE) cuts.add(last);
  let left = Math.min(MAX_CUT_CHARS, 256 + 4 * (end - value.start));
  for (let first = 0, final = others.length - 1, turn = 0; first <= final; turn += 1) {
    const cut = turn % 2 === 0 ? others[final--] : others[first++];
    if (cut - value.start > left && turn > 1) continue;
    left -= cut - value.start;
    cuts.add(cut);
  }
  cuts.delete(end);
  return { ...value, end, last: last + 1, nested: undefined, ...(cuts.size > 0 ? { cuts: [...cuts] } : {}) };
}

/** The end of what a quoted value that closes at `close` hides, after `slashes` backslashes: text glued to it too. */
function quotedEnd(input: string, close: number, slashes: number, work: Work): number {
  const end = gluedEnd(input, close, work);
  return end > close ? end : close - slashes - 1;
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
    const value: Value = {
      start: position === start ? inner : start, end: closed < 0 ? tail : quotedEnd(input, tail, slashes, work), tail, quoted: true, bracketed: false,
    };
    // Only hiding reads on past an apostrophe; the value up to it is remembered as well.
    if (mode !== "hide" || quote !== "'" || slashes > 0 || closed < 0) return value;
    if (closed > run.added[0] && closed <= run.added[1]) return { ...value, nested: [position, closed, run.added[1]] };
    const whole = valueCuts(input, value, closed, input.length, work, run.strings);
    if (whole.last !== undefined && whole.last > closed) run.added = [closed, whole.last];
    return whole;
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

/** The last block of folded lines read: a line ending inside it ends where the block does, without reading it again. */
interface Fold {
  from: number;
  end: number;
  /** Where the cookies read last end, so a cookie header on a folded line of a block already read reads nothing again. */
  cookies: number;
  /**
   * The same for the reads on top of that: a cookie header later on another header's line, and the lines folded after
   * a type. They keep their own record, so a cookie header on a folded line still reads the whole block.
   */
  later: number;
}

/**
 * The end of the folded line after the line break at `end` (RFC 7230 obs-fold, as SearchFn reads it): blank lines are
 * skipped, and a line that begins with a space or tab continues the value; -1 when the next line starts in column 0
 * or there is none.
 */
function foldedLineEnd(input: string, end: number, work: Work): number {
  let index = end;
  while (index < input.length && (input[index] === "\n" || input[index] === "\r")) {
    index += input[index] === "\r" && input[index + 1] === "\n" ? 2 : 1;
    let content = index;
    while (content < input.length && (input[content] === " " || input[content] === "\t")) content += 1;
    work.step(content - index + 1);
    if (content === input.length) return -1;
    // A blank line is skipped; a line starting in column 0 ends the value.
    if (input[content] === "\n" || input[content] === "\r") index = content;
    else return content > index ? lineEnd(input, content, work) : -1;
  }
  return -1;
}

/**
 * The end of every folded line after the line that ends at `end` (see `foldedLineEnd`), or `end` when no line
 * continues it. A block is read once (see `Fold`), so every line ending inside it costs nothing more and the reading
 * stays linear.
 */
function foldedEnd(input: string, end: number, work: Work, fold: Fold): number {
  if (end >= fold.from && end < fold.end) return fold.end;
  let folded = end;
  for (let next = foldedLineEnd(input, end, work); next >= 0; next = foldedLineEnd(input, next, work)) folded = next;
  if (folded > end) [fold.from, fold.end] = [end, folded];
  return folded;
}

/**
 * What `keyFindings` reads for: `"hide"` finds every part to hide in place (an unquoted value up to the next
 * whitespace); `"learn"` reads unquoted values with boundaries and is used only for the values it captures, which are
 * remembered on top of what `"hide"` captures, so each credential glued into one run is remembered on its own.
 */
export type Mode = "hide" | "learn";

/**
 * The value of every credential-named assignment and every bearer token in the view, as input spans. `marker` is the
 * text the context writes in place of a hidden part, so a header it already cleaned is recognized.
 * An authorization header is read twice, the second time only to remember more (see `secondReading`). `twice` is there
 * for one test, `authorization-readings.test.ts`, which passes `false` to compare both readings with the first alone;
 * the engine never passes it.
 */
export function keyFindings(view: View, fields: FieldRules, work: Work, mode: Mode = "hide", marker = "", twice = true): Finding[] {
  const learning = mode === "learn";
  const input = view.text;
  // The same text with look-alike letters as written: folding them is for key names, not for schemes and credentials.
  const written = view.unfolded ?? input;
  const decoded: DecodedAt = view.origin ? (index) => isDecoded(view, index) : NOTHING_DECODED;
  const found: Finding[] = [];
  // Whether what is added is a header's credential (see `Finding.header`).
  let inHeader = false;
  const asHeader = (read: () => void) => {
    const outer = inHeader;
    inHeader = true;
    read();
    inHeader = outer;
  };
  const add = (start: number, end: number, capture: boolean, runs = false, long = false, header = inHeader) => {
    if (end <= start) return;
    const value = capture && view.origin ? decodedValue(view, start, end) : undefined;
    found.push({
      span: toInput(view, start, end),
      capture,
      ...(value && !value.includes(ESCAPED_SPACE) ? { decoded: value } : {}),
      ...(capture && runs ? { runs } : {}),
      ...(capture && long ? { long } : {}),
      ...(capture && header ? { header } : {}),
    });
  };
  // A strong credential's value is remembered whole (a bracketed one only up to MAX_WHOLE_BRACKET characters); these
  // remember its parts too. A bracketed value (`password={"k":"…"}`) is remembered without glued text, and the
  // credentials in it on their own (see `bracketParts`); a cookie value (`cookie="session=…; theme=…"`) per cookie.
  // Whether the view's ESCAPED_SPACE at `index` was an escaped line break (`\n`, `\r`), not an escaped tab.
  const escapedBreak = (index: number): boolean => {
    if (!view.origin) return false;
    const letter = view.source[view.origin[index + 1] - 1];
    return letter === "n" || letter === "r";
  };
  const learnParts = (key: string, value: Value) => {
    if (value.bracketed) {
      if (value.tail < value.end && value.tail - value.start <= MAX_WHOLE_BRACKET) add(value.start, value.tail, true);
      for (const [start, end] of bracketParts(input, value.start, value.tail, work, decoded, fields)) add(start, end, true);
    } else if (!learning && key.includes("cookie")) {
      learnCookies(value.start, value.end, key.startsWith("setcookie"));
      for (const cut of value.cuts ?? []) learnCookies(value.start, cut, key.startsWith("setcookie"));
    }
  };
  // The value last found in the text an apostrophe added to an earlier one, read on when the next one shows how far.
  let nested: { name: string; strong: boolean; value: Value } | null = null;
  const addNested = (before = input.length) => {
    if (!nested?.value.nested) return;
    const { name, strong, value } = nested;
    const [, closed, to] = nested.value.nested;
    nested = null;
    addValue(name, strong, valueCuts(input, value, closed, Math.min(before, to), work, { ends: new Set(), stray: -1 }), false);
  };
  /** Hides the value of the key `name`, and remembers it and its parts when it is a credential. */
  const addValue = (name: string, strong: boolean, value: Value, unquoted: boolean) => {
    const remembered = (end: number): boolean =>
      (strong && rememberedWhole(value)) || (!value.bracketed && learned(name, input.slice(value.start, end), unquoted));
    // Only the text up to the first place the value may end at is the credential for sure.
    const first = Math.min(value.end, value.quoted ? value.tail : value.end, ...(value.cuts ?? []));
    add(value.start, value.end, remembered(value.end), unquoted, isLong(value), inHeader && value.end === first);
    // Each earlier end may be the real one: learning does not read the value where the key is in another value.
    for (const cut of value.cuts ?? []) if (remembered(cut)) add(value.start, cut, true, false, isLong(value, cut), inHeader && cut === first);
    if (strong) learnParts(normalizeKey(name), value);
    if (!value.nested) return;
    addNested(value.nested[0]);
    nested = { name, strong, value };
  };
  // Classify cookie credentials and inspect folded cookie fields.
  const learnCookies = (from: number, to: number, first: boolean) => {
    for (const { name, span, folded } of cookieValues(input, from, to, first, work, isBreak)) {
      const value = input.slice(span[0], span[1]);
      if (folded && span[1] - span[0] === marker.length && markerAt(span[0])) continue;
      if ((folded && !LITERALS.has(value)) || isCredentialCookie(name, value, fields)) add(span[0], span[1], true, false, false, true);
    }
  };
  // The credential on an authorization line is the token after its scheme. A scheme the renderer does not know
  // (`token`, `Bot`, `DPoP`) is the first of several words; a single word is the credential itself. A parameter list
  // (Digest, AWS signatures) is parsed into individual parameters.
  // A line break, written or escaped, and a blank (a space, a tab or an escaped tab).
  const isBreak = (index: number): boolean =>
    input[index] === "\n" || input[index] === "\r" || (input[index] === ESCAPED_SPACE && escapedBreak(index));
  const isBlank = (index: number): boolean =>
    input[index] === " " || input[index] === "\t" || (input[index] === ESCAPED_SPACE && !escapedBreak(index));
  /** Whether the double quote at `index` is unescaped (an even backslash run before it): the end of a JSON string. */
  const closesString = (index: number): boolean => {
    if (input[index] !== '"') return false;
    let slashes = 0;
    while (input[index - 1 - slashes] === "\\") slashes += 1;
    work.step(slashes + 1);
    return slashes % 2 === 0;
  };
  /** How the quote at `index` is spelled: the backslashes before it, or -1 when it was decoded (`\u0022`). */
  const quoteLevel = (index: number): number => {
    if (decoded(index)) return -1;
    let slashes = 0;
    while (input[index - 1 - slashes] === "\\") slashes += 1;
    work.step(slashes + 1);
    return slashes;
  };
  // The quotes read last on a line, up to but not including `at`, so a later header on it reads on from there (linear).
  const quotesRead = { from: 0, at: -1, double: [] as number[], single: null as number | null };
  /** The quotes opened before `index` on its line; `sameLine` when the header read last is on that line too. */
  const quotesBefore = (index: number, sameLine = false): Quotes => {
    const resumed = sameLine && quotesRead.at >= 0 && quotesRead.at <= index;
    let from = resumed ? quotesRead.from : index;
    while (!resumed && from > 0 && input[from - 1] !== "\n" && input[from - 1] !== "\r") from -= 1;
    const readFrom = resumed ? quotesRead.at : from;
    work.step(2 * (index - readFrom) + 1);
    const double = resumed ? [...quotesRead.double] : [];
    let single = resumed ? quotesRead.single : null;
    if (!resumed) Object.assign(quotesRead, { from, at: from, double: [], single });
    for (let at = readFrom; at < index; at += 1) {
      // The character before the header is read again for a later one, since only this header reads it as its opener.
      if (at === index - 1) Object.assign(quotesRead, { from, at, double: [...double], single });
      if (input[at] !== '"' && input[at] !== "'") continue;
      const level = quoteLevel(at);
      // As for keys, at most seven backslashes: the list stays short, so reading it stays linear.
      if (level > 7) continue;
      if (input[at] === "'") {
        const before = at - Math.max(level, 0);
        const afterWord = before > from && WORD_CHAR.test(input[before - 1]) && !STRING_PREFIX.test(input.slice(Math.max(from, before - 3), before));
        // A quote directly before the header's name opens it. Of the others, one after a word is an apostrophe
        // (`it's`, `users'`) or closes the open quote, and one before a word opens.
        if (at === index - 1 || (!afterWord && (single === null || wordCharAt(input, at + 1)))) single = level;
        else if (!wordCharAt(input, at + 1)) single = null;
        continue;
      }
      // A quote spelled like an open one closes it and the strings nested in it.
      const open = double.indexOf(level);
      if (open < 0) double.push(level);
      else double.length = open;
    }
    return { double, single };
  };
  /** Whether a quote spelled like the one at `index` follows it on its line. */
  const quoteFollows = (index: number): boolean => {
    let at = index + 1;
    while (at < input.length && input[at] !== "\n" && input[at] !== "\r" && input[at] !== input[index]) at += 1;
    work.step(at - index);
    return input[at] === input[index];
  };
  /**
   * Where the line folded after the line break at `at` starts its content (RFC 7230 obs-fold, written or escaped in a
   * JSON string): blank lines are skipped, and the next line must begin with a blank; -1 when it starts in column 0.
   */
  const continuation = (at: number): number => {
    let index = at;
    while (index < input.length && isBreak(index)) {
      index += 1;
      let content = index;
      while (content < input.length && isBlank(content)) content += 1;
      work.step(content - index + 1);
      if (content === input.length) return -1;
      if (!isBreak(content)) return content > index ? content : -1;
      index = content;
    }
    return -1;
  };
  /** Where `mark`, a quote and the backslashes before it, first follows `from` `times` times in a row on its line, or -1. */
  const closingMarks = (from: number, mark: string, times: number): number => {
    let at = from;
    let count = 0;
    while (count < times && at < input.length && !isBreak(at)) {
      // With another backslash before it, it is a quote spelled another way.
      if ((count > 0 || input[at - 1] !== "\\") && input.startsWith(mark, at)) {
        count += 1;
        at += mark.length;
      } else {
        count = 0;
        at += 1;
      }
    }
    work.step(2 * (at - from) + mark.length);
    return count === times ? at - times * mark.length : -1;
  };
  /**
   * The credential at the start of the line folded after the line break at `at` (`Authorization: Bearer\n  <cred>`),
   * remembered up to where a credential ends and, so a quote or comma inside it cannot cut it, up to the next blank
   * as well. A header name there (`Host:`, the next line of an indented header block) is not a credential. Returns
   * where the credential ends (`at` when there is none). `content` is where the credential starts, when that is known.
   */
  const learnContinuation = (at: number, header: Quotes | null, content = continuation(at)): number => {
    if (content < 0) return at;
    // A quoted credential (`"…"`, `\"…\"` in a JSON string) is read from inside its quote. Its words up to the closing
    // quote (spelled with the same escaping, on its line) are one credential; since that quote mark may as well be part
    // of the credential (`'ab'cd'`, `"ab"cd`), the token read without it below is remembered and hidden too.
    let quotedEnd = at;
    let slashes = 0;
    while (input[content + slashes] === "\\") slashes += 1;
    const quote = input[content + slashes];
    if (quote === '"' || quote === "'") {
      // A quote written several times (`''…''`) opens the credential once.
      const mark = input.slice(content, content + slashes + 1);
      let inner = content + mark.length;
      while (input.startsWith(mark, inner)) inner += mark.length;
      let close = inner;
      let run = 0;
      for (; close < input.length && !isBreak(close); close += 1) {
        if (input[close] === quote && run === slashes) break;
        run = input[close] === "\\" ? run + 1 : 0;
      }
      const doubled = (inner - content) / mark.length;
      const doubledClose = doubled > 1 ? closingMarks(inner, mark, doubled) : -1;
      // The last such quote before the next blank, so a credential holding the quote mark is remembered whole too.
      let last = close;
      let read = close + 1;
      run = 0;
      for (; input[close] === quote && read < input.length && !VALUE_STOP.has(input[read]) && input[read] !== ESCAPED_SPACE; read += 1) {
        if (input[read] === quote && run === slashes) last = read;
        run = input[read] === "\\" ? run + 1 : 0;
      }
      work.step(read - content);
      if (input[close] === quote && close - slashes > inner) {
        add(inner, close - slashes, true);
        if (last > close) add(inner, last - slashes, true);
        // Without the other quotes of a closing one written several times.
        let bare = last - slashes;
        while (bare - mark.length > inner && input.startsWith(mark, bare - mark.length)) bare -= mark.length;
        work.step(last - bare);
        add(inner, bare, true);
        // An escaped closing quote that the JSON string's own quote follows is hidden with its last backslash.
        quotedEnd = Math.max(last - slashes, slashes > 0 && input[close + 1] === quote ? close + 1 - slashes : 0);
      }
      // A quote written several times closes the credential only where it is written as often: one before that is an
      // apostrophe (`''it's a phrase''`).
      if (doubledClose > inner) {
        add(inner, doubledClose, true);
        quotedEnd = Math.max(quotedEnd, doubledClose + doubled * mark.length);
      }
    }
    let start = content;
    while (start < input.length && (input[start] === "\\" || input[start] === '"' || input[start] === "'")) start += 1;
    let end = start;
    while (end < input.length && !CREDENTIAL_END.test(input[end])) end += 1;
    // Up to the next blank, and up to the next quote no backslash escapes (the end of a JSON string the credential is
    // written in, which is not part of it).
    let run = end;
    let quoted = -1;
    while (run < input.length && !VALUE_STOP.has(input[run]) && input[run] !== ESCAPED_SPACE) {
      if (quoted < 0 && closesString(run)) quoted = run;
      run += 1;
    }
    work.step(run - content + 1);
    if (end === start || HEADER_NAME.test(input.slice(start, end))) return quotedEnd;
    // On an authorization header a parameter (`username="…"`) is not one credential; after a credential's own name
    // (`api_key=basic\n  …`) the whole token is.
    if (header) learnCredential(-1, start, end, header);
    else add(start, end, true);
    // Up to the next blank it may hold text glued after the credential, so its length says nothing about one.
    if (run > end) add(start, run, true, false, false, false);
    if (quoted > end) add(start, quoted, true);
    return Math.max(end, quoted, quotedEnd);
  };
  /** Whether input[from, to) is one word (`Bearer`, a scheme of the caller's own), alone between blanks. */
  const wordAlone = (from: number, to: number): boolean => {
    let start = from;
    while (start < to && isBlank(start)) start += 1;
    let end = start;
    while (end < to && !isBlank(end)) end += 1;
    let after = end;
    while (after < to && isBlank(after)) after += 1;
    work.step(after - from + 1);
    return after === to && end > start;
  };
  /**
   * Whether the marker is at `index`, ending by `to`, as this engine writes it: its own text, not a look-alike or an
   * escape of it.
   */
  const markerAt = (index: number, to = input.length): boolean => {
    if (marker === "" || index + marker.length > to || !written.startsWith(marker, index)) return false;
    return view.source.slice(...toInput(view, index, index + marker.length)) === marker;
  };
  /** Whether input[from, to) is a type and nothing else. */
  const typeAlone = (from: number, to: number): boolean => {
    work.step(to - from + 1);
    TYPE_ANNOTATION.lastIndex = 0;
    const text = input.slice(from, to);
    return TYPE_ANNOTATION.exec(text)?.[0].length === text.length;
  };
  /** Whether the line starting at `content`, up to its line break (written or escaped), is source code (see `DECLARATION_LINE`). */
  const declares = (content: number): boolean => {
    let to = content;
    while (to < input.length && !isBreak(to)) to += 1;
    work.step(to - content + 1);
    DECLARATION_LINE.lastIndex = 0;
    return DECLARATION_LINE.test(`${input.slice(content, to)}\n`);
  };
  /** Remembers the credential on the line starting at `content`, folded after the break at `at` and a value that reads as a type. */
  const learnTypedFold = (at: number, content: number, quotes: Quotes): void => {
    let to = content;
    while (to < input.length && !isBreak(to)) to += 1;
    AUTH_SCHEME.lastIndex = content;
    const from = AUTH_SCHEME.exec(input) ? AUTH_SCHEME.lastIndex : content;
    // The credential after a scheme (`Bearer "…"`), also one the engine does not know, may be quoted.
    let word = from;
    if (from === content && !opensQuote(input, content, work)) {
      while (word < to && !headerBlank(input[word])) word += 1;
      // A parameter's quoted value (`realm= "…"`) is no credential.
      const parameter = input[word - 1] === "=";
      while (word < to && isBlank(word)) word += 1;
      if (parameter) word = content;
    }
    work.step(to - content + word - content + 1);
    if (wordAlone(content, to)) learnContinuation(isSchemeName(written.slice(content, to).trim()) ? to : at, quotes);
    else if (opensQuote(input, word, work)) learnContinuation(at, quotes, word);
    else learnCredential(content, from, to, quotes);
  };
  /** Where the word at `at` ends, and where the next one starts (`to` when there is none). */
  const wordAt = (at: number, to: number): [end: number, next: number] => {
    let end = at;
    while (end < to && !headerBlank(input[end])) end += 1;
    let next = end;
    while (next < to && headerBlank(input[next])) next += 1;
    work.step(next - at + 1);
    return [end, next];
  };
  /** Where the marker written at `index` ends in the view, also one holding a written escape, or -1. */
  const markerEnd = (index: number, to: number): number => {
    const source = (at: number): number => view.origin?.[at] ?? at;
    const close = source(index) + marker.length;
    if (marker === "" || view.source[source(index)] !== marker[0]) return -1;
    work.step(marker.length);
    if (!view.source.startsWith(marker, source(index))) return -1;
    let end = index;
    while (end < to && source(end) < close) end += 1;
    return source(end) === close && (end === to || headerBlank(input[end])) ? end : -1;
  };
  /** Where a placeholder another tool wrote, also one of several words, ends when it starts at `index`, or -1. */
  const placeholderEnd = (index: number, to: number): number => {
    const closer = PLACEHOLDER_END.get(input[index]);
    if (closer === undefined) return -1;
    let end = index + 1;
    while (end < to && input[end] !== closer) end += 1;
    work.step(end - index);
    if (end + 1 >= to || !headerBlank(input[end + 1])) return -1;
    // A date or a time in brackets starts a line of a log.
    work.step(end - index);
    return /\d[:-]\d/.test(input.slice(index, end)) ? -1 : end + 1;
  };
  /**
   * Whether what starts at `from` is quoted or looks generated, so prose after a word is not read as its credential.
   * After a word that names no scheme (`named`), a phrase in quotes is prose too, and without a marker before it
   * (`folded`) so is a quoted word of letters alone.
   */
  const credentialLike = (from: number, to: number, quotes: Quotes, named = false, folded = false): boolean => {
    const quoted = opensQuote(input, from, work);
    if (quoted && named) return true;
    let start = from;
    while (quoted && start < to && (input[start] === "\\" || input[start] === '"' || input[start] === "'")) start += 1;
    let end = start;
    while (end < to && !CREDENTIAL_END.test(input[end]) && !((quoted || quotes.single !== null) && input[end] === "'")) end += 1;
    work.step(2 * (end - from) + 1);
    const word = written.slice(start, end);
    if (!named && PLAIN_WORD.test(word)) return false;
    if (!quoted) return isOpaque(word);
    return !(end < to && headerBlank(input[end])) && !(folded && /^[A-Za-z]*$/.test(word));
  };
  /**
   * Remembers the credential at `at`, without the quotes before it, up to an apostrophe in it, which may close the
   * string the header is in. Returns where that part ends, or -1.
   */
  const learnBeforeQuote = (at: number, to: number, quotes: Quotes, whole = false): number => {
    if (quotes.single === null) return -1;
    let start = at;
    while (start < to && (input[start] === "\\" || input[start] === '"' || input[start] === "'")) start += 1;
    let end = start;
    while (end < to && input[end] !== "'" && !CREDENTIAL_END.test(input[end])) end += 1;
    work.step(end - at + 1);
    if (end === start || end === to || input[end] !== "'") return -1;
    learnToken(start, end, quotes, whole);
    return end;
  };
  /**
   * Remembers what the first reading leaves out of the credential at `start`, in the value at `from`: one it takes for a parameter, one inside
   * single quotes, and its part before an apostrophe.
   */
  const learnAgain = (from: number, start: number, to: number, quotes: Quotes, scheme: string, replaced: boolean): void => {
    let end = start;
    while (end < to && !CREDENTIAL_END.test(input[end])) end += 1;
    work.step(end - start + 1);
    const token = written.slice(start, end);
    if (!replaced && token !== "" && !token.includes("'")) return;
    const quote = learnBeforeQuote(start, to, quotes, scheme === "");
    // After a marker, a scheme that carries one credential has no parameters (`[REDACTED] Basic a=b`).
    if (replaced && TOKEN_SCHEMES.has(scheme) && AUTH_PARAMS.test(token)) {
      add(start, end, true);
      if (quote >= 0) add(start, quote, true);
    }
    // Double quotes are part of a value only on a line folded after a type, which is read whole; any other value ends
    // before them. The first reading has the ones after that line's first word.
    let mark = start;
    while (replaced && mark < to && input[mark] === "\\") mark += 1;
    work.step(mark - start);
    if (replaced && mark < to && input[mark] === '"' && wordAt(from, to)[1] !== start) learnContinuation(start, quotes, start);
    if (token[0] !== "'") return;
    let open = start;
    while (open < end && input[open] === "'") open += 1;
    let close = open;
    // After a word that names no scheme, a phrase in quotes is prose (`user 'first name' not found`).
    const phrase = scheme === "" || isSchemeName(scheme);
    while (close < to && input[close] !== "'" && (phrase || !headerBlank(input[close]))) close += 1;
    work.step(close - start + 1);
    if (open < end && close < to && input[close] === "'") add(open, close, true);
  };
  /**
   * Reads the authorization value in [from, to) a second time, for the credentials the first reading passes over: after
   * a marker or placeholder and a scheme, before prose, and after a second scheme on the line folded below when
   * `folds`. It reads the original text and only adds to what is remembered: nothing the first reading finds depends on
   * it. `closed` is where a single quote may have closed the value, up to which the first reading has read it as well.
   */
  const secondReading = (from: number, to: number, folds: boolean, quotes: Quotes, closed: number): void => {
    let start = from;
    while (start < to && headerBlank(input[start])) start += 1;
    let replaced = false;
    const skip = (end: number): boolean => {
      if (end < 0) return false;
      replaced = true;
      start = wordAt(end, to)[1];
      return true;
    };
    while (skip(markerEnd(start, to)) || skip(placeholderEnd(start, to)));
    if (start >= to) {
      if (folds) secondFold(from, to, wordAlone(from, to), false, quotes);
      return;
    }
    const [end, next] = wordAt(start, to);
    const first = written.slice(start, end);
    const named = isSchemeName(first);
    const outer = inHeader;
    inHeader = outer && closed === to;
    // A first word that names no scheme may be the credential itself, before prose.
    if (replaced || (next < to && TOKEN68.test(first) && !SCHEME_TOKEN.test(first) && !PLAIN_WORD.test(first))) learnToken(start, to, quotes, true);
    if (replaced || (closed === to && first.includes("'"))) learnAgain(from, start, to, quotes, "", replaced);
    if (next < to && (!replaced || named || (SCHEME_TOKEN.test(first) && !PLAIN_START.test(first) && credentialLike(next, to, quotes)))) {
      start = next;
      while (skip(markerEnd(start, to)));
      // The first reading has this word already unless a marker or placeholder came before it.
      if (replaced) learnToken(start, to, quotes, false);
      learnAgain(from, start, to, quotes, first.toLowerCase(), replaced);
    }
    inHeader = outer;
    if (folds) secondFold(from, to, next === to && !replaced, next === to && replaced && named, quotes);
  };
  /** Whether the line at `content` starts with a scheme and a credential the first reading has whole, and no marker. */
  const readWhole = (content: number): boolean => {
    QUOTED_CREDENTIAL.lastIndex = content;
    const [text, scheme] = QUOTED_CREDENTIAL.exec(input) ?? [""];
    work.step(text.length + 1);
    return text !== "" && isSchemeName(scheme) && markerEnd(content, input.length) < 0
      && markerEnd(content + text.indexOf("'"), input.length) < 0;
  };
  /**
   * The second reading of the line folded after the break at `at`, where the value from `from` ends: `alone` when that
   * is one word, `labels` when it ends in a scheme after a marker, which labels the credential on that line.
   */
  const secondFold = (from: number, at: number, alone: boolean, labels: boolean, quotes: Quotes): void => {
    const content = continuation(at);
    if (content < 0) return;
    if (typeAlone(from, at)) {
      if ((alone && readWhole(content)) || !secondTypedFold(content, quotes)) return;
      // The first word after a type may be the credential itself (`string | null\n <credential> rejected`).
      if (!alone) learnContinuation(at, quotes, content);
      return;
    }
    if (!alone && !labels) return;
    if (labels) learnContinuation(at, quotes, content);
    // The first reading has a credential in single quotes without them.
    if (input[content] !== "'") learnBeforeQuote(content, input.length, quotes);
    // That line may start with a scheme of its own, which a quoted word, a parameter or a stack frame's `at` is not. A
    // line of source code holds none.
    if (opensQuote(input, content, work)) return;
    let word = content;
    while (word < input.length && !headerBlank(input[word])) word += 1;
    let next = word;
    while (next < input.length && isBlank(next)) next += 1;
    work.step(next - content + 1);
    const scheme = written.slice(content, word);
    if (!SCHEME_TOKEN.test(scheme) || PLAIN_START.test(scheme)) return;
    if (!credentialLike(next, input.length, quotes, isSchemeName(scheme), !labels) || declares(content)) return;
    learnContinuation(at, quotes, next);
    learnBeforeQuote(next, input.length, quotes);
  };
  /**
   * The second reading of the line at `content`, folded after a type: it is read as a value of its own. Returns false,
   * having read nothing, when the line is source code (as `declares` tells, in the same pass).
   */
  const secondTypedFold = (content: number, quotes: Quotes): boolean => {
    let end = content;
    while (end < input.length && !isBreak(end)) end += 1;
    work.step(end - content + 1);
    DECLARATION_LINE.lastIndex = 0;
    if (DECLARATION_LINE.test(`${input.slice(content, end)}\n`)) return false;
    // Only a scheme alone on that line labels a credential on the next one.
    secondReading(content, end, isSchemeName(written.slice(content, end).trim()), quotes, end);
    return true;
  };
  const learnHeaderValue = (key: string, valueStart: number, from: number, lineTo: number, foldTo: number, quotes: Quotes, singleQuoted: boolean, record: "cookies" | "later" = "cookies") => {
    // The header is hidden in place to the end of its line, but what it holds ends earlier: at an escaped line break
    // (a header in a JSON string, `"Authorization: x\nHost: y"`), and for an authorization header at a double quote,
    // which closes the string it was written in (`"Authorization: x", "status": 401`); a Digest parameter's quoted
    // value is a parameter either way.
    const cookie = key === "cookie" || key === "setcookie";
    let to = from;
    while (to < lineTo && !(input[to] === ESCAPED_SPACE && escapedBreak(to)) && (cookie || input[to] !== '"')) to += 1;
    work.step(to - from + 1);
    if (cookie) {
      const first = key === "setcookie";
      let end = to;
      if (to < lineTo) {
        // In a JSON string: the header runs on over each escaped line break followed by a blank, up to the string's
        // end. Its line is read once (the scan goes on past it), so this stays linear.
        while (end < lineTo && isBreak(end)) {
          const next = continuation(end);
          if (next < 0) break;
          end = next;
          while (end < lineTo && !isBreak(end) && !closesString(end)) end += 1;
          work.step(end - next + 1);
        }
      } else if (foldTo > lineTo) {
        // Written folds. A Set-Cookie line holds one cookie, whose value may start on the next line; a Cookie line
        // reads its whole block, once: a Cookie header on a folded line of a block already read reads its own line
        // and the next folded one (where a value it opens may start), so each line is read a bounded number of times.
        if (first || fold[record] > lineTo) end = Math.max(lineTo, foldedLineEnd(input, lineTo, work));
        else end = fold[record] = foldTo;
      }
      learnCookies(from, end, first);
      return;
    }
    // When a single quote opens the header, the credential may end at the next one, so the length of the whole says
    // nothing about one (see below).
    let quote = from;
    while (singleQuoted && quote < to && input[quote] !== "'") quote += 1;
    if (singleQuoted) work.step(quote - from + 1);
    const outer = inHeader;
    inHeader = outer && !(singleQuoted && quote < to);
    learnCredential(valueStart, from, to, quotes);
    inHeader = outer;
    // In a JSON string a type (`"Authorization: string\n Bearer …"`) runs up to the escaped line break.
    if (to < lineTo && isBreak(to) && typeAlone(valueStart, to)) {
      const content = continuation(to);
      if (content >= 0 && !declares(content)) learnTypedFold(to, content, quotes);
    }
    // A word alone on the header's line may be its scheme (`Bearer`, or one the engine does not know), labelling the
    // credential folded onto the next line (written or escaped): that is remembered too.
    if (wordAlone(valueStart, to) && (to < lineTo ? isBreak(to) : foldTo > lineTo)) learnContinuation(to, quotes);
    // When a single quote opens the header (a Python repr's `'Authorization: x', 'status': 401`), the credential may
    // also end at the next single quote, which may close that string; but an apostrophe can as well be part of the
    // credential (`saw 'Authorization: x'y`), so the part up to it is remembered as well as the whole.
    if (singleQuoted && quote < to) learnCredential(valueStart, from, quote, quotes);
    if (twice) secondReading(valueStart, to, to < lineTo ? isBreak(to) : foldTo > lineTo, quotes, singleQuoted ? quote : to);
  };
  /**
   * Whether the quote at `index` opens a parameter's value (`username="…"`, `realm=""`) rather than closing the string
   * that a padded credential ends (`"Authorization: Basic …="`).
   */
  const opensParameter = (index: number, quotes: Quotes): boolean => {
    const next = input[index + 1];
    if (next === undefined) return false;
    let before = 0;
    while (input[index - 1 - before] === "\\") before += 1;
    let after = 0;
    while (input[index + 1 + after] === "\\") after += 1;
    work.step(before + after + 1);
    // No parameter name ends in two `=`: that is padding.
    if (input[index - 1 - before] === "=" && input[index - 2 - before] === "=") return false;
    // The same quote again, spelled the same way, is an empty value.
    if (input[index + 1 + after] === input[index]) return before === after;
    // Inside single quotes only a word character makes the quote an opening one (an apostrophe otherwise).
    if (input[index] === "'" && quotes.single !== null) return wordCharAt(input, index + 1);
    if (VALUE_CHAR.test(next)) return true;
    // A quote that can close a string the header is in does; without one, a quote that another follows opens a value
    // (`username=" Test User"`).
    if (input[index] === '"' && quotes.double.includes(quoteLevel(index))) return false;
    return !AFTER_CLOSING_QUOTE.test(next) || quoteFollows(index);
  };
  /**
   * Remembers the credential in [from, to). After the marker, or a placeholder another tool wrote, a scheme name is no
   * credential: the word after it is the one remembered, whatever it looks like.
   */
  const learnCredential = (valueStart: number, from: number, to: number, quotes: Quotes): void => {
    const wordEnd = (at: number): number => {
      let end = at;
      while (end < to && !headerBlank(input[end])) end += 1;
      work.step(end - at + 1);
      return end;
    };
    const skipBlanks = (at: number): number => {
      let next = at;
      while (next < to && headerBlank(input[next])) next += 1;
      work.step(next - at + 1);
      return next;
    };
    let start = from;
    if (start === valueStart) {
      const marked = markerAt(start, to) && (start + marker.length === to || headerBlank(input[start + marker.length]));
      const word = marked ? start + marker.length : wordEnd(start);
      const first = written.slice(start, word);
      let next = skipBlanks(word);
      if (marked && next >= to) return;
      if (next < to) {
        if (marked || PLACEHOLDER.test(first)) {
          const second = wordEnd(next);
          if (isSchemeName(written.slice(next, second))) next = skipBlanks(second);
          if (next >= to) return;
        }
        start = next;
      }
    }
    learnToken(start, to, quotes, start === valueStart);
  };
  /** Remembers the credential at `start`; `whole` when it is the header's first word, which may be a lone scheme. */
  const learnToken = (start: number, to: number, quotes: Quotes, whole: boolean): void => {
    let end = start;
    while (end < to && !CREDENTIAL_END.test(input[end])) end += 1;
    // Padding before a single quote that closes a string (`'… Authorization: Basic …='`) ends the credential there.
    const padded = input.slice(start, end).search(/='/);
    if (padded >= 0 && !opensParameter(start + padded + 1, quotes)) end = start + padded + 1;
    // A parameter (`username="…"`, `username = "…"`, `realm=\"…\"` in escaped JSON) is not a credential token.
    let after = end;
    while (after < to && (input[after] === " " || input[after] === "\t" || input[after] === "\\")) after += 1;
    work.step(after - start + 1);
    const token = written.slice(start, end);
    const parameter = AUTH_PARAMS.test(token) || input[after] === "="
      || (PARAM_NAME.test(token) && (input[after] === '"' || input[after] === "'") && opensParameter(after, quotes));
    // A scheme name that is the whole value (`Authorization: Bearer`) is not a credential either; after a scheme
    // (`ApiKey negotiate`) any word is.
    const loneScheme = whole && isSchemeName(token);
    if (!parameter && !loneScheme) add(start, end, true);
  };
  const run: Run = { from: 0, end: 0, added: [-1, -1], strings: { ends: new Set(), stray: -1 } };
  // The folded block last read in the current pass (see `Fold`).
  let fold: Fold = { from: -1, end: -1, cookies: -1, later: -1 };
  // The rest of the line of the header last read, hidden already: its line's end, the end of its folded lines, and
  // where reading for other keys goes on. Only further headers are read there, for what they hold.
  let rest = { lineTo: -1, folded: -1, end: -1 };
  // A further header on that line, remembered when the next one (or the line's end) shows where it ends, so each part
  // of the line is read for one further header only (linear).
  let further: { key: string; start: number; quotes: Quotes; singleQuoted: boolean } | null = null;
  // Where the value of a further header read last ends, when header-like text in it was read as the next header.
  let furtherValue = -1;
  const learnFurther = (to: number) => {
    if (!further) return;
    const { key, start, quotes, singleQuoted } = further;
    further = null;
    AUTH_SCHEME.lastIndex = start;
    const from = AUTH_SCHEME.exec(input) ? AUTH_SCHEME.lastIndex : start;
    if (from > to) return;
    asHeader(() => learnHeaderValue(key, start, from, to, to === rest.lineTo ? rest.folded : to, quotes, singleQuoted, "later"));
    // Header-like text inside a value (`sid=Cookie:…`) starts no header: the value is remembered up to its own end too,
    // once for each value, so the line is still read a bounded number of times.
    const ends = key.endsWith("cookie") ? COOKIE_VALUE_END : CREDENTIAL_END;
    if (to >= rest.lineTo || to < furtherValue || ends.test(input[to - 1])) return;
    let end = to;
    while (end < rest.lineTo && !ends.test(input[end])) end += 1;
    work.step(end - to + 1);
    furtherValue = end;
    asHeader(() => learnHeaderValue(key, start, from, end, end, quotes, singleQuoted));
  };
  /** What a header whose value reads as a type (`Authorization: string`) holds on the line folded after `at`. */
  const typedFold = (key: string, index: number, at: number) => {
    const content = continuation(at);
    if (content < 0) return;
    if (declares(content)) return;
    const folded = foldedEnd(input, at, work, fold);
    add(content, folded, false);
    if (key.endsWith("cookie")) {
      learnHeaderValue(key, at, at, at, folded, { double: [], single: null }, false, "later");
      return;
    }
    asHeader(() => learnTypedFold(at, content, quotesBefore(index)));
    if (twice) asHeader(() => secondTypedFold(content, quotesBefore(index)));
  };
  // The last unquoted value hidden: a key inside it whose unquoted value ends with it adds nothing, so reading the
  // keys inside a hidden run stays linear.
  const hidden = { start: -1, end: -1 };
  for (const separator of fields.separator ? [KEY_SEPARATOR, SPACED_KEY_SEPARATOR, fields.separator] : [KEY_SEPARATOR, SPACED_KEY_SEPARATOR]) {
    separator.lastIndex = 0;
    // Each pass reads the text from its start, so each pass keeps its own record of the folded block last read.
    fold = { from: -1, end: -1, cookies: -1, later: -1 };
    rest = { lineTo: -1, folded: -1, end: -1 };
    furtherValue = -1;
    let match: RegExpExecArray | null;
    while ((match = separator.exec(input)) !== null) {
      work.step(match[0].length);
      const valueStart = match.index + match[0].length;
      const kind = keyKind(match[2], fields);
      if (match.index < rest.end) {
        const key = normalizeKey(match[2]);
        if (match.index >= rest.lineTo) separator.lastIndex = rest.end;
        else if (kind !== "none" && match[3].includes(":") && LINE_KEYS.has(key) && valueStart <= rest.lineTo) {
          learnFurther(match.index);
          let start = valueStart;
          if (opensQuote(input, start, work)) while (input[start] === "\\" || input[start] === '"' || input[start] === "'") start += 1;
          work.step(start - valueStart);
          // A type is no credential, as for the first header on a line; one that ends the line may have one folded after it.
          TYPE_ANNOTATION.lastIndex = start;
          const typed = TYPE_ANNOTATION.exec(input);
          if (typed) {
            work.step(typed[0].length);
            const at = start + typed[0].length;
            if (at >= rest.lineTo) typedFold(key, match.index, at);
            continue;
          }
          further = { key, start, quotes: quotesBefore(match.index, true), singleQuoted: match[1] === "" && input[match.index - 1] === "'" };
        } else if (separator.lastIndex > rest.end) separator.lastIndex = rest.end;
        continue;
      }
      learnFurther(rest.lineTo);
      if (kind === "none") continue;
      let valueFrom = valueStart;
      if (match[3].includes(":")) {
        TYPE_ANNOTATION.lastIndex = valueStart;
        const typed = TYPE_ANNOTATION.exec(input);
        if (typed) {
          work.step(typed[0].length);
          separator.lastIndex = valueStart + typed[0].length;
          if (!typed[1]) {
            const key = normalizeKey(match[2]);
            // Learning adds nothing to what hiding remembers of a header.
            if (!learning && LINE_KEYS.has(key)) typedFold(key, match.index, separator.lastIndex);
            continue;
          }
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
        const lineTo = lineEnd(input, valueStart, work);
        const quotes = quotesBefore(match.index);
        // A header folded onto the lines after it (`Authorization: Bearer\n  <credential>`) runs on over them.
        const folded = foldedEnd(input, lineTo, work, fold);
        const end = Math.max(folded, value?.end ?? valueStart);
        // Locate the credential span using the scheme and its original spelling.
        AUTH_SCHEME.lastIndex = valueStart;
        const from = AUTH_SCHEME.exec(input) ? AUTH_SCHEME.lastIndex : valueStart;
        const hideFrom = written.slice(valueStart, from) === input.slice(valueStart, from) ? from : valueStart;
        // The rest of the line is hidden; the credentials in it are remembered on their own (each cookie's value, the
        // authorization credential), so a later echo of one is hidden too. Hiding learns once, so learning skips them.
        add(hideFrom, end, false);
        const [key, singleQuoted] = [normalizeKey(match[2]), match[1] === "" && input[match.index - 1] === "'"];
        if (!learning) asHeader(() => learnHeaderValue(key, valueStart, from, lineTo, folded, quotes, singleQuoted));
        // Keys on folded lines are still read, so a credential written there (`  password=…`) is remembered too.
        const next = Math.max(separator.lastIndex, lineTo, value?.end ?? valueStart);
        // The rest of the line is read for further headers, whose credentials are remembered too.
        if (learning || valueStart > lineTo) separator.lastIndex = next;
        else rest = { lineTo, folded, end: next };
        continue;
      }
      if (!value || value.end <= value.start) continue;
      const unquoted = !learning && !value.quoted && !value.bracketed;
      if (unquoted && value.start >= hidden.start && value.end <= hidden.end) continue;
      // Apply the minimum span length for this field classification.
      if (kind === "word" && !value.nested && value.end - value.start < 4) continue;
      const read = () => addValue(match![2], kind === "strong", value, unquoted);
      // A quoted authorization header, or another credential header (`X-Api-Key: …`). A cookie header holds several
      // credentials, each of which is marked on its own.
      if (kind === "strong" && match[3].includes(":") && HEADER_KEY.test(match[2])) asHeader(read);
      else read();
      if (unquoted) [hidden.start, hidden.end] = [value.start, value.end];
      // A scheme word alone at the end of its line (`api_key=Bearer\n  <credential>`) labels a credential folded onto
      // the lines after it: those lines are hidden too, and the credential on them is remembered.
      // In a JSON string the unquoted value runs on through an escaped line break (`bearer\n`), which ends the word. A
      // scheme name is at most nine letters, so only that many are read.
      let word = value.start;
      while (unquoted && word < value.end && word - value.start < 10 && /[A-Za-z]/.test(input[word])) word += 1;
      if (unquoted && (word === value.end || isBreak(word)) && SCHEME_NAMES.has(input.slice(value.start, word).toLowerCase())) {
        let blank = word;
        while (blank < input.length && isBlank(blank)) blank += 1;
        work.step(word - value.start + blank - word + 1);
        // A written fold runs over every folded line; an escaped one (in a JSON string) over the credential on it.
        const folded = input[blank] === "\n" || input[blank] === "\r" ? foldedEnd(input, blank, work, fold) : blank;
        const credential = isBreak(blank) ? learnContinuation(blank, null) : blank;
        if (Math.max(folded, credential) > blank) add(word, Math.max(folded, credential), false);
      }
      // Text glued to the value, and an unquoted value itself, is read again, so a credential key in it takes its
      // value in too.
      separator.lastIndex = Math.max(separator.lastIndex, value.tail < value.end ? value.tail : value.end);
    }
    learnFurther(rest.lineTo);
    addNested();
  }
  FLAG.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FLAG.exec(input)) !== null) {
    work.step(match[0].length);
    const kind = keyKind(match[1], fields);
    if (kind === "none") continue;
    const value = scanValue(input, match.index + match[0].length, work, decoded, run, mode);
    // Apply the field classification to command-line flags too.
    if (!value || value.end <= value.start || (kind === "word" && !value.nested && value.end - value.start < 4)) continue;
    const unquoted = !learning && !value.quoted && !value.bracketed;
    addValue(match[1], kind === "strong", value, unquoted);
    // A flag inside a quoted or bracketed value (or, when learning, any value) is part of it: reading on after it
    // keeps the scan linear. When hiding, a flag glued into an unquoted value is read, so its own value after the next
    // whitespace is hidden too.
    // The text an apostrophe added to a value is read too, for the credentials in it.
    const extended = value.last !== undefined && value.last > value.tail;
    if (learning || value.quoted || value.bracketed) FLAG.lastIndex = Math.max(FLAG.lastIndex, extended ? value.tail : value.end);
  }
  addNested();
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
    add(start, match.index! + match[0].length, true, false, false, true);
  }
  return found;
}
