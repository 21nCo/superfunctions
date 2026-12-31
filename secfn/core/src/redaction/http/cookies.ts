/**
 * Redacts `Cookie` and `Set-Cookie` values. A value whose quote is left open is hidden to the end of its field, and
 * a field that is no cookie is hidden whole. Started from ApiFn's cookie scanner
 * (`apifn/core/src/redact-cookie.ts`). Linear in the value.
 */

import { cookieJudge, LITERALS, type FieldRules, type Finding } from "../rules/keys.js";
import type { Work } from "../work.js";
import { decodedParts, laterCredentials } from "./authorization.js";
import { encodedViews, fromView } from "./encoded.js";

/** An RFC 6265 cookie name (an HTTP token). */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Patterns for identifying Set-Cookie attributes in a joined field.
const ATTRIBUTES = new Map<string, RegExp>([
  ["path", /^\/[^\s,;"?#=]*$/],
  ["domain", /^(?:localhost|\.?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/i],
  // An RFC 1123, RFC 850 or asctime date and nothing else.
  ["expires", /^(?:[A-Za-z]{3,9},? \d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4} \d{1,2}:\d{2}:\d{2}(?: GMT| UTC| [+-]\d{4})?|[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{1,2}:\d{2}:\d{2} \d{4})$/],
  ["max-age", /^-?\d{1,12}$/],
  ["samesite", /^(?:strict|lax|none)$/i],
  ["priority", /^(?:low|medium|high)$/i],
  ["secure", /^$/],
  ["httponly", /^$/],
  ["partitioned", /^$/],
]);

/** One part of a value. `first`: a cookie's own pair, not an attribute. `open`: it holds a quote that never closes. */
interface Part {
  start: number;
  end: number;
  first: boolean;
  open: boolean;
}

/** Most characters read past a comma, on its line, for the `name=` of a next cookie. */
const COMMA_LOOKAHEAD = 4_096;

/**
 * The fields of a value (a Cookie value is one; a Set-Cookie value one per cookie), each split at `;`. Set-Cookie fields
 * also start after a line break, or a comma before another `name=`. A quote still open at a delimiter runs to the end of
 * the value (Cookie) or line (Set-Cookie), so quoted text is never read as a name or an attribute.
 */
function cookieFields(value: string, setCookie: boolean, work: Work): Part[][] {
  const fields: Part[][] = [];
  let start = 0;
  let first = true;
  let quoted = false;
  const push = (end: number, open: boolean) => {
    const part = { start, end, first, open };
    if (first || fields.length === 0) fields.push([part]);
    else fields[fields.length - 1].push(part);
  };
  // Where the last look-ahead past a comma stopped, and whether it met a `=`: commas before it share its answer (linear).
  let ahead = { to: -1, pair: false };
  const nextPair = (from: number): boolean => {
    if (from <= ahead.to) return ahead.pair;
    let to = from;
    while (to < value.length && to - from < COMMA_LOOKAHEAD && !/[;,=\n]/.test(value[to])) to += 1;
    work.step(to - from + 1);
    ahead = { to, pair: value[to] === "=" };
    return ahead.pair;
  };
  work.step(2 * value.length + 1);
  for (let i = 0; i <= value.length; i += 1) {
    const char = value[i];
    // An escaped quote inside a quoted value does not close it.
    if (char === '"' && !(quoted && value[i - 1] === "\\")) quoted = !quoted;
    if (i < value.length && char !== ";" && !(setCookie && (char === "," || char === "\n"))) continue;
    if (quoted && char !== "\n") {
      const line = setCookie ? value.indexOf("\n", i) : -1;
      i = line < 0 ? value.length : line;
      push(i, true);
    } else {
      if (char === "," && !nextPair(i + 1)) continue;
      push(i, quoted);
    }
    first = setCookie && value[i] !== ";";
    start = i + 1;
    quoted = false;
  }
  return fields;
}

const VALUE_PIECE = /[^;,=\s"\\]+/g;

/**
 * What to hide in a `Cookie` (or, with `setCookie`, `Set-Cookie`) value, and which of it to remember. A
 * percent-encoded value is also read decoded, by the text rules (`inText`) too, for the credentials inside it.
 */
export function cookieFindings(
  value: string, setCookie: boolean, fields: FieldRules, marker: string, work: Work, inText: (text: string) => Finding[] = () => [],
): Finding[] {
  const found: Finding[] = [];
  const trimmed = (start: number, end: number): [number, number] => {
    let [from, to] = [start, end];
    while (from < to && /\s/.test(value[from])) from += 1;
    while (to > from && /\s/.test(value[to - 1])) to -= 1;
    return [from, to];
  };
  // Each name is read once, however many parts its value has.
  const judges = new Map<string, (text: string) => boolean>();
  const judgeOf = (name: string) => {
    let judge = judges.get(name);
    if (!judge) {
      work.step(name.length);
      judges.set(name, (judge = cookieJudge(name, fields)));
    }
    return judge;
  };
  const remember = (name: string, start: number, end: number, always = false) => {
    const text = value.slice(start, end);
    if (text !== marker && (always ? !LITERALS.has(text) : judgeOf(name)(text))) found.push({ span: [start, end], capture: true });
  };
  /** Hides value[from, to), the value of the cookie `name`, and remembers what a reader may take from it. */
  const hide = (name: string, from: number, to: number, always: boolean) => {
    const [start, end] = trimmed(from, to);
    if (start >= end) return;
    work.step(4 * (end - start));
    found.push({ span: [start, end], capture: false });
    remember(name, start, end, always);
    const text = value.slice(start, end);
    for (const view of encodedViews(value, start, end, false, work).views.slice(1)) {
      for (const finding of fromView(view, [...inText(view.text), ...decodedParts(name, view.text, marker, work, judgeOf(name))])) found.push(finding);
    }
    // Without its quotes, and each part between quotes, blanks and delimiters: readers stop at different ones.
    if (text.startsWith('"')) remember(name, start + 1, end - (text.length > 1 && text.endsWith('"') ? 1 : 0), always);
    if (!/[;,=\s"\\]/.test(text)) return;
    // A token after `Bearer` is a credential, whatever the cookie's name.
    if (/bearer/i.test(text)) {
      for (const { span, ...rest } of laterCredentials(text, marker, work)) found.push({ ...rest, span: [start + span[0], start + span[1]] });
    }
    let own = name;
    for (const piece of text.matchAll(VALUE_PIECE)) {
      const at = piece.index! + piece[0].length;
      // `theme="a; sid=V`: a piece before `=` names the next one.
      if (text[at] === "=" && COOKIE_NAME.test(piece[0]) && /[^=]/.test(text[at + 1] ?? "=")) {
        own = piece[0];
        continue;
      }
      if (!marker.includes(piece[0])) {
        remember(name, start + piece.index!, start + at);
        if (own !== name) remember(own, start + piece.index!, start + at);
      }
      own = name;
    }
  };
  for (const parts of cookieFields(value, setCookie, work)) {
    const pairs = parts.map((part) => {
      const text = value.slice(part.start, part.end);
      const equals = text.indexOf("=");
      return { ...part, text, equals, name: equals < 0 ? "" : text.slice(0, equals).trim() };
    });
    const owner = pairs[0];
    const isPair = ({ equals, name }: (typeof pairs)[number]) => equals >= 0 && COOKIE_NAME.test(name);
    // A Set-Cookie field whose first part is no pair, or with a quote in an attribute, is not read as a cookie at all.
    if (setCookie && (!isPair(owner) || pairs.some(({ text }, index) => index > 0 && text.includes('"')))) {
      if (owner.text.trim() === "" && pairs.length === 1) continue;
      hide(owner.name, isPair(owner) ? owner.start + owner.equals + 1 : owner.start, parts[parts.length - 1].end, true);
      continue;
    }
    for (const part of pairs) {
      if (part.text.trim() === "") continue;
      const attribute = setCookie && !part.first;
      if (attribute && !part.open) {
        const plain = ATTRIBUTES.get((part.equals < 0 ? part.text : part.name).trim().toLowerCase());
        if (plain?.test(part.equals < 0 ? "" : part.text.slice(part.equals + 1).trim())) continue;
      }
      // A part with no `=`, or whose name no cookie can have, is hidden with its name.
      if (!isPair(part)) hide("", part.start, part.end, true);
      else {
        hide(part.name, part.start + part.equals + 1, part.end, part.open);
        // After a cookie's own pair (`theme=blue; sid2=…`) the value may be the field's or a cookie of its own.
        // Classify the attribute value before registering it.
        const host = part.name.toLowerCase() === "domain" && /^\s*[A-Za-z]+\s*$/.test(part.text.slice(part.equals + 1));
        if (attribute && !host) remember(owner.name, ...trimmed(part.start + part.equals + 1, part.end));
      }
    }
  }
  return found;
}
