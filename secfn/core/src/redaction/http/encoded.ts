/**
 * Percent-encoded values (form fields, cookies, URL-valued headers) read as what they stand for. Each view keeps the
 * offsets of the text it was decoded from, so what the text rules find in it is hidden in place, as written.
 */

import type { Finding } from "../rules/keys.js";
import { toInput, type View } from "../rules/escapes.js";
import type { Work } from "../work.js";

/** Most encoding layers read (a URL in a parameter of a URL in a form field). */
const MAX_LAYERS = 3;
const ESCAPE = /%[0-9A-Fa-f]{2}/;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The bytes a UTF-8 sequence starting with `lead` takes; 1 for a byte that starts none. */
const sequenceLength = (lead: number): number => (lead >= 0xf0 && lead < 0xf8 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1);

/** One layer of `view` percent-decoded as URLSearchParams does (UTF-8, U+FFFD for bad bytes), `+` as a space in a form. */
function decodeLayer(view: View, form: boolean, work: Work): View {
  const { text } = view;
  const at = (index: number): number => (view.origin ? view.origin[index] : index);
  const out: string[] = [];
  const origin: number[] = [];
  work.step(text.length);
  for (let i = 0; i < text.length; ) {
    let next = i + 1;
    let decoded = form && text[i] === "+" ? " " : text[i];
    if (text[i] === "%" && ESCAPE.test(text.slice(i, i + 3))) {
      const bytes: number[] = [];
      const read = (index: number) => Number.parseInt(text.slice(index + 1, index + 3), 16);
      const length = sequenceLength(read(i));
      next = i;
      while (bytes.length < length && ESCAPE.test(text.slice(next, next + 3)) && (bytes.length === 0 || (read(next) & 0xc0) === 0x80)) {
        bytes.push(read(next));
        next += 3;
      }
      decoded = utf8.decode(Uint8Array.from(bytes));
    }
    for (const unit of decoded.split("")) {
      out.push(unit);
      origin.push(at(i));
    }
    i = next;
  }
  origin.push(at(text.length));
  return { text: out.join(""), source: view.source, origin: Int32Array.from(origin) };
}

/**
 * source[from, to) as written and with each of up to three encoding layers removed, outermost first. `deeper` is set
 * when the last one is still encoded, so its reader can fail closed.
 */
export function encodedViews(source: string, from: number, to: number, form: boolean, work: Work): { views: View[]; deeper: boolean } {
  const origin = from === 0 && to === source.length ? undefined : Int32Array.from({ length: to - from + 1 }, (_, index) => from + index);
  let view: View = { text: source.slice(from, to), source, ...(origin ? { origin } : {}) };
  const views = [view];
  work.step(to - from);
  for (let layer = 0; layer < MAX_LAYERS; layer += 1) {
    if (!ESCAPE.test(view.text) && !(form && layer === 0 && view.text.includes("+"))) return { views, deeper: false };
    // Only the form itself writes a space as `+`: the layers inside it keep theirs.
    view = decodeLayer(view, form && layer === 0, work);
    views.push(view);
  }
  return { views, deeper: ESCAPE.test(view.text) };
}

// `+`, `/` and `=` as serializers escape them, behind any backslash run: base64 itself never holds a backslash.
const BASE64_ESCAPE = /(?<!\\)\\+(?:\/|(?:u00|x)(2[bf]|3d))/gi;

/** The view with every escaped base64 character decoded (`\/`, `\u002B`), so an encoded credential reads as one run. */
export function base64View(view: View, work: Work): View {
  const { text } = view;
  if (!text.includes("\\")) return view;
  work.step(text.length);
  const out: string[] = [];
  const origin: number[] = [];
  let from = 0;
  const copy = (to: number) => {
    for (let index = from; index < to; index += 1) {
      out.push(text[index]);
      origin.push(toInput(view, index, index)[0]);
    }
  };
  for (const match of text.matchAll(BASE64_ESCAPE)) {
    copy(match.index!);
    out.push(match[1] === undefined ? "/" : String.fromCharCode(Number.parseInt(match[1], 16)));
    origin.push(toInput(view, match.index!, match.index!)[0]);
    from = match.index! + match[0].length;
  }
  if (from === 0) return view;
  copy(text.length);
  origin.push(toInput(view, text.length, text.length)[0]);
  return { text: out.join(""), source: view.source, origin: Int32Array.from(origin) };
}

/** What was found in a view's text, as findings of the text it was decoded from. */
export function fromView(view: View, findings: readonly Finding[]): Finding[] {
  if (!view.origin) return [...findings];
  return findings.map(({ span, decoded, ...rest }) => {
    const value = decoded ?? (rest.capture ? view.text.slice(span[0], span[1]) : undefined);
    return { ...rest, span: toInput(view, span[0], span[1]), ...(value === undefined ? {} : { decoded: value }) };
  });
}

/** The findings, and each value they capture once more with every encoding layer removed (`sid=ab%2Fcd` echoed as `ab/cd`). */
export function decodedCaptures(text: string, findings: readonly Finding[], work: Work): Finding[] {
  const found = [...findings];
  for (const finding of findings) {
    const { span, capture } = finding;
    if (!capture) continue;
    work.step(span[1] - span[0]);
    if (!ESCAPE.test(text.slice(span[0], span[1]))) continue;
    for (const { text: decoded } of encodedViews(text, span[0], span[1], false, work).views.slice(1)) found.push({ ...finding, decoded });
  }
  return found;
}

// The part of a URL's authority before its last `@`, after two or more slashes of either kind.
const USERINFO = /[\\/]{2}([^\\/?#\s]*)@/g;

/** The user name and password of each URL in a decoded value (a `next=` or `Location` address); the password is remembered. */
export function userinfoFindings(text: string, work: Work): Finding[] {
  const found: Finding[] = [];
  work.step(text.length);
  if (!text.includes("@")) return found;
  work.step(text.length);
  for (const match of text.matchAll(USERINFO)) {
    const colon = match[1].indexOf(":");
    if (colon < 0) continue;
    const start = match.index! + 2;
    const end = start + match[1].length;
    const password: Finding = { span: [start + colon + 1, end], capture: true };
    found.push({ span: [start, end], capture: false });
    // Decode the password after finding the authority, so its decoded slash cannot end the authority.
    for (const finding of decodedCaptures(text, [password], work)) found.push(finding);
  }
  return found;
}
