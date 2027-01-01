/**
 * The last step of redaction: sign-in data of an address that stands inside another address's path. It runs on the text
 * the engine gives back and only writes markers over it. What precedes the last @
 * after the inner address's // is masked: a password may hold any delimiter, so a path such as /@scope/name after an
 * inner address counts as sign-in data too. Linear in the text.
 */
import { Registry, redactTextIn, redactUrl, type Capture, type Context } from "./redact.js";
import { REDACTED, isParamName, isTextKeyword } from "./redact-keys.js";
import { emptyElementAttributes, urlTokens } from "./redact-scan.js";
import { STAND_IN_BASE, isRootedUrl, memberName, safe, setMember, urlText } from "./redact-syntax.js";
import { MARKERS, View, WITHHELD, applyEdits, applySpans, blankMarkers, mergeSpans, outsideTagLabels, partsOf } from "./redact-text.js";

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

function region(view: View, start: number, inner = true, queryAt = -1): Region {
  const at = view.text.lastIndexOf("@");
  const text = at < start ? "" : view.text.slice(start, at);
  // An encoded @ can still end the sign-in data after a written ? or #.
  const encodedAt = at < start && queryAt > start && /^[^:/\\]*:/.test(view.text.slice(start, queryAt)) ? view.text.lastIndexOf("%40") : -1;
  const endOfSignIn = Math.max(at, encodedAt >= queryAt ? encodedAt : -1);
  // A name the engine cut at its : or @ (name[REDACTED]) has no @ left: it ends where the text does.
  const cut = at < start && /^[^\\/?#]+\[REDACTED\]$/.test(view.text.slice(start));
  return { start: view.at(start), at: cut ? view.at(view.text.length) : endOfSignIn < start ? -1 : view.at(endOfSignIn), end: view.at(view.text.length), signs: /[\\/?#]|\[REDACTED/.test(text) ? text.split("@").length : 0, inner };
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
      if (inner) out.push(region(whole, inner.index + inner[0].length, true, part === path ? mark : -1));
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

const xmlRanges = (text: string, names: ReadonlySet<string>, confirmCut?: Parameters<typeof emptyElementAttributes>[2]) =>
  text.includes("<") ? emptyElementAttributes(text, (name) => isTextKeyword(name, names), confirmCut) : [];

export function captureXml(text: string, names: ReadonlySet<string>, capture: Capture): void {
  for (const [start, end, name] of xmlRanges(text, names)) {
    if (name === undefined) capture.unparsed();
    else if (end - start >= 4) capture.found(name, [text.slice(start, end)], "nested");
  }
}

/** Short values are kept as evidence for marking attributes whose tag boundary moved. */
export function xmlEvidence(texts: readonly string[], names: ReadonlySet<string>) {
  if (!texts.some((text) => text.includes("<"))) return undefined;
  const [keys, registry] = [new Set<string>(), new Registry(names)];
  const { capture } = registry.collecting();
  const unfinished = new Set<string>();
  for (const text of texts) for (const [start, end, name] of xmlRanges(text, names)) {
    if (name === undefined) unfinished.add(text);
    else {
      const value = text.slice(start, end);
      keys.add(`${name}\0${value}`);
      if (end - start >= 4) capture.found(name, [value], "nested");
    }
  }
  return { keys, registry, unfinished };
}

export function maskRendered(text: string, signs: number, names: ReadonlySet<string>, reading: Reading = "text", xml?: ReturnType<typeof xmlEvidence>, withholdUnfinished = true): string {
  const out = maskNested(text, signs, reading);
  if (xml?.registry.incomplete || (xml?.unfinished.size && withholdUnfinished)) return WITHHELD;
  const ranges = xmlRanges(out, names, (name, start, end) => xml?.keys.has(`${name}\0${out.slice(start, end)}`) ?? false);
  // If rendering produced an ambiguous cut, emit the same marker that a second pass would.
  if (ranges.some(([, , name]) => name === undefined)) return WITHHELD;
  const masked = applyEdits(out, ranges.filter(([start, end]) => !MARKERS.includes(out.slice(start, end)))
    .map(([start, end]) => [start, end, REDACTED]));
  const echoes = xml?.registry.spans(masked);
  if (!echoes?.length) return masked;
  const shown = applySpans(masked, outsideTagLabels(masked, echoes, names, true));
  // An echo can cover the end of an element.
  return xmlRanges(shown, names).some(([, , name]) => name === undefined) ? WITHHELD : shown;
}

/** Decide before the text pass can change the boundary, while still running its credential collection. */
export function redactJsonLeaf(text: string, ctx: Context): string {
  const unfinished = xmlRanges(text, ctx.names).some(([, , name]) => name === undefined);
  const out = redactTextIn(text, ctx);
  return unfinished ? WITHHELD : out;
}

const readKey = (key: string): string => /^[\0- ]*(?:https?|wss?|ftp):[\\/]?[^\\/?#]*@/i.test(key) ? redactUrl(key) : maskNested(key, 0);

/** Whether a key is an address that is, as a whole, the value of an XML attribute. Reading it as an address would keep parts of it. */
export const isXmlAddress = (key: string, xml?: Registry): boolean => xml !== undefined && readKey(key) !== key && xml.scrubAnyCase(key) === REDACTED;

const addressKey = (text: string): boolean => /^(?:(?:https?|wss?|ftp):|[a-z][a-z\d+.-]*:\/\/)/i.test(text) ? isRootedUrl(text) : /^[\\/]{2}[^\s\\/]/.test(text) && URL.canParse(text.replaceAll(REDACTED, "redacted"), STAND_IN_BASE);
const authority = /(\b(?:https?|wss?|ftp):[\\/]*|[\\/]{2})([^\\/?#]+)/gi;
function addressEcho(key: string, known: readonly Context["registry"][]): boolean {
  const decoded = View.of(key).decode().text;
  const dotted = decoded.replace(authority, (_part, lead, tail: string) => lead + tail.replace(/(^|@)([0-9][a-f0-9x.]*)(?=(?::\d*)?(?:[;\s]|$))(?=[^@]*$)/gi,
    (_match, prefix, host) => prefix + safe(() => new URL(`http://${host}/`).hostname, host)));
  return [key, decoded, dotted].some((text) => known.some((registry) =>
    registry instanceof Registry ? registry.inHost(blankMarkers(text), true) || registry.scrubAnyCase(text) !== text : registry.scrub(text) !== text));
}
function maskJsonKeys(holder: Record<string, unknown>, names: ReadonlySet<string>, known: readonly Context["registry"][], xml?: Registry): void {
  const keys = Object.keys(holder);
  if ((!xml || xml.empty) && !keys.some((key) => /[@%]|\[REDACTED\]$/.test(key) || addressKey(urlText(key)))) return;
  const [reserved, used] = [new Set(keys), { names: new Set<string>(), n: 1 }];
  const entries = keys.map((key) => {
    const masked = isXmlAddress(key, xml) ? REDACTED : readKey(key);
    // An address is written with a host in small letters, whatever the value's capitals.
    const scrubbed = (masked === key ? xml?.scrub(masked) : xml?.scrubAnyCase(masked)) ?? masked;
    const member = scrubbed === masked ? masked : readKey(scrubbed);
    // A renamed metadata key must not become a credential name on the next pass, whatever collision suffix it gets.
    const named = (text: string) => scrubbed !== masked && isParamName(text, names, true);
    const stable = [scrubbed, member].some((text) => named(text) || named(`${text} (2)`)) ? REDACTED : member;
    const name = memberName(key, (text) => text === key ? stable : named(text) ? REDACTED : text, reserved, used);
    // A masked name can be a credential name on the next pass: its value is masked now.
    const credential = name === key ? /^\[REDACTED\](?: \(\d+\))?$/.test(name) && names.has(name.toLowerCase()) : isParamName(name, names, true);
    return [name, credential ? REDACTED : holder[key]] as const;
  });
  const finished = new Set(entries.map(([key]) => key).concat(names.has(REDACTED.toLowerCase()) ? [REDACTED] : []));
  const added = { names: new Set<string>(), n: 1 };
  for (const key of keys) delete holder[key];
  for (const [i, [key, value]] of entries.entries()) setMember(holder,
    (addressKey(urlText(key)) || (!/^\[REDACTED\](?: \(\d+\))?$/.test(key) && addressKey(urlText(keys[i])))) && addressEcho(key, xml ? [xml, ...known] : known)
      ? memberName(key, (text) => text === key || names.has(text.toLowerCase()) ? REDACTED : text, finished, added) : key, value);
}

/** Each text in a JSON value, with a way to replace it (no recursion: a parsed body nests as deep as it was sent). */
function* leavesOf(root: unknown, objects?: Array<Record<string, unknown>>): Generator<[string, (text: string) => void]> {
  const pending = [root];
  while (pending.length > 0) {
    const holder = pending.pop() as Record<string, unknown>;
    if (holder === null || typeof holder !== "object") continue;
    if (!Array.isArray(holder)) objects?.push(holder);
    for (const key of Object.keys(holder)) {
      const value = holder[key];
      if (typeof value === "string") yield [value, (text) => setMember(holder, key, text)];
      else pending.push(value);
    }
  }
}

/** Add marks to each string value and address key in the engine's own copy of a JSON value. */
export function maskNestedValue(value: unknown, texts: string[], names: ReadonlySet<string>, registries: readonly Context["registry"][]): unknown {
  const root = [value];
  const objects: Array<Record<string, unknown>> = [];
  const leaves = [...leavesOf(root, objects)];
  const xml = xmlEvidence(texts, names);
  const lost = texts.reduce((n, text) => xml?.unfinished.has(text) ? n : n + signsIn(text), 0) > leaves.reduce((n, [text]) => n + signsIn(text), 0);
  for (const [text, replace] of leaves) replace(maskRendered(text, lost ? Infinity : 0, names, "text", xml, false));
  for (const holder of objects) maskJsonKeys(holder, names, registries, xml?.registry);
  return root[0];
}

/** Add marks to a body the engine gave back, as JSON when the body was. */
export function maskNestedBody(body: string, out: string, form: boolean, names: ReadonlySet<string>, known: readonly Context["registry"][]): string {
  const [input, output] = [body, out].map((text) => safe(() => ({ value: JSON.parse(text) as unknown }), undefined));
  // Written again only when the step may mask something.
  if (input) return output && /[<@%/\\]|\[REDACTED\]|(?:https?|wss?|ftp):/i.test(body + out) ? JSON.stringify(maskNestedValue(output.value, [...leavesOf([input.value])].map(([text]) => text), names, known), undefined, 2) : out;
  return maskRendered(out, signsIn(body, form ? "list" : "text"), names, form ? "list" : "text", xmlEvidence([body], names));
}
