/**
 * The last step of redaction: sign-in data of an address that stands inside another address's path. It runs on the text
 * the engine gives back and only writes markers over it. What precedes the last @
 * after the inner address's // is masked: a password may hold any delimiter, so a path such as /@scope/name after an
 * inner address counts as sign-in data too. Linear in the text.
 */
import { REDACTED } from "./redact-keys.js";
import { urlTokens } from "./redact-scan.js";
import { safe, setMember } from "./redact-syntax.js";
import { View, applyEdits, mergeSpans, partsOf } from "./redact-text.js";

/** How a text is read: one reference, a parameter list, or free text that holds addresses. */
export type Reading = "url" | "list" | "text";

/** Sign-in data [start, at) of an address that ends at end; at is -1 with no @. signs: the @ in it when its end is unclear. */
interface Region { start: number; at: number; end: number; signs: number; inner: boolean }

/** What precedes a reference's path: opaque schemes (view-source:), read one at a time, then its scheme, slashes and authority. */
const OPAQUE = /[a-z][a-z\d+.-]*:(?![\t\r\n]*[\\/])/iy;
const LEAD = /(?:(?:[a-z][a-z\d+.-]*:)?[\\/][\t\r\n]*[\\/][\\/\t\r\n]*([^\\/?#]*)|[a-z][a-z\d+.-]*:)?/iy;
/** Where an inner address's authority starts: after two slashes, or after a special scheme however many follow it. */
const INNER = /(?:[\\/][\t\r\n]*[\\/]|(?<![a-z\d+.-])(?:https?|wss?|ftp):(?![;%?#]|$))[\\/\t\r\n]*/i;
const ROOTED = /^[\0- ]*(?:[a-z][a-z\d+.-]*:)?[\\/.]/i;
const MAX_DEPTH = 3;

function region(view: View, start: number, inner = true): Region {
  const at = view.text.lastIndexOf("@");
  const text = at < start ? "" : view.text.slice(start, at);
  // A name the engine cut at its : or @ (name[REDACTED]) has no @ left: it ends where the text does.
  const cut = at < start && /^[^\\/?#]+\[REDACTED\]$/.test(view.text.slice(start));
  return { start: view.at(start), at: cut ? view.at(view.text.length) : at < start ? -1 : view.at(at), end: view.at(view.text.length), signs: /[\\/?#]|\[REDACTED/.test(text) ? text.split("@").length : 0, inner };
}

function read(view: View, out: Region[], list: boolean, depth = 0): void {
  let from = 0;
  if (!list) {
    LEAD.lastIndex = OPAQUE.lastIndex = view.text.search(/[^\0- ]|$/);
    while (OPAQUE.test(view.text)) LEAD.lastIndex = OPAQUE.lastIndex;
    const authority = LEAD.exec(view.text)![1] ?? "";
    const lead = view.text.slice(0, LEAD.lastIndex);
    if (authority.includes("@") && !/^[\0- ]*file:/i.test(lead)) out.push(region(view.slice(0, lead.length), lead.length - authority.length, false));
    const mark = view.text.slice(lead.length).search(/[?#]/);
    from = mark < 0 ? view.text.length : lead.length + mark;
    const path = view.slice(lead.length, from);
    const decoded = path.decode();
    // As written, a password may run on past a ? or #; decoded, the path ends where it is written.
    for (const [part, whole] of decoded === path ? [[path, view.slice(lead.length)]] : [[path, view.slice(lead.length)], [decoded, decoded]]) {
      const inner = INNER.exec(part.text);
      if (inner) out.push(region(whole, inner.index + inner[0].length));
    }
  }
  if (depth >= MAX_DEPTH) return;
  for (const part of partsOf(view.slice(from), "?#&")) {
    const value = part.slice(part.text.indexOf("=") + 1).decode(true);
    if (ROOTED.test(value.text)) read(value, out, false, depth + 1);
  }
}

/** Where an address in quotes ends: at the quote that closes them, when the character before it opens some. */
function closed(address: string, before = ""): number {
  const close = before === '"' ? address.search(/(?<!\\)"/) : before === "'" ? address.search(/(?<!\\)'/) : -1;
  return close < 0 ? address.length : close;
}

function regionsOf(text: string, reading: Reading): Region[] {
  const out: Region[] = [];
  const view = View.of(text);
  if (reading !== "text") read(view, out, reading === "list");
  else for (const { start, end } of urlTokens(text)) read(view.slice(start, start + closed(text.slice(start, end), text[start - 1])), out, false);
  return out;
}

/** The @ in sign-in data with an unclear end: when the engine's text holds fewer than its input, that end is lost. */
export const signsIn = (text: string, reading: Reading = "text"): number => /[@%]/.test(text) ? regionsOf(text, reading).reduce((n, { signs }) => n + signs, 0) : 0;

/** The engine's text with the sign-in data in it masked; with more signs in its input, each inner address is masked to its end. */
export function maskNested(text: string, signs: number, reading: Reading = "text"): string {
  if (signs === 0 && !/[@%]|\[REDACTED\]$/.test(text)) return text;
  const regions = regionsOf(text, reading);
  const lost = signs > regions.reduce((n, found) => n + found.signs, 0);
  const spans = regions.map(({ start, at, end, inner }): [number, number] => [start, lost && inner ? end : at]);
  // Text that holds only markers stays as it is.
  return applyEdits(text, mergeSpans(spans).filter(([start, end]) => !/^(?:\[REDACTED\][\\/]*)+$/.test(text.slice(start, end))).map(([start, end]) => [start, end, REDACTED]));
}

/** Each text in a JSON value, with a way to replace it (no recursion: a parsed body nests as deep as it was sent). */
function* leavesOf(root: unknown): Generator<[string, (text: string) => void]> {
  const pending = [root];
  while (pending.length > 0) {
    const holder = pending.pop() as Record<string, unknown>;
    if (holder === null || typeof holder !== "object") continue;
    for (const key of Object.keys(holder)) {
      const value = holder[key];
      if (typeof value === "string") yield [value, (text) => setMember(holder, key, text)];
      else pending.push(value);
    }
  }
}

export const signsInValue = (value: unknown): number => [...leavesOf([value])].reduce((n, [text]) => n + signsIn(text), 0);

/** maskNested over each text of the engine's own copy of a JSON value. */
export function maskNestedValue(value: unknown, signs: number): unknown {
  const root = [value];
  const leaves = [...leavesOf(root)];
  const lost = signs > leaves.reduce((n, [text]) => n + signsIn(text), 0);
  for (const [text, replace] of leaves) replace(maskNested(text, lost ? Infinity : 0));
  return root[0];
}

/** maskNested over a body the engine gave back, as JSON when the body was. */
export function maskNestedBody(body: string, out: string, form: boolean): string {
  const [input, output] = [body, out].map((text) => safe(() => ({ value: JSON.parse(text) as unknown }), undefined));
  const signs = input ? signsInValue(input.value) : 0;
  // Written again only when the step may mask something.
  if (input) return output && (signs > 0 || /[@%]|\[REDACTED\]/.test(out)) ? JSON.stringify(maskNestedValue(output.value, signs), undefined, 2) : out;
  return maskNested(out, signsIn(body, form ? "list" : "text"), form ? "list" : "text");
}
