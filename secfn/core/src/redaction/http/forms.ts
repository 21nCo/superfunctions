/**
 * Form bodies: `application/x-www-form-urlencoded` fields and the parts of a multipart body written in text. Started
 * from ApiFn's form reader and multipart rule (`apifn/core/src/redact.ts`, `redact-scan.ts`).
 */

import { keyKind, learned, LITERALS, type FieldRules, type Finding } from "../rules/keys.js";
import { registrable } from "../registry.js";
import { mergeSpans, type Span } from "../render.js";
import type { View } from "../rules/escapes.js";
import type { Work } from "../work.js";
import { encodedViews, fromView } from "./encoded.js";

const FORM_TYPE = "application/x-www-form-urlencoded";
// One media type of a Content-Type value: `type/subtype`, then parameters whose value is a token or a quoted string.
const TOKEN = String.raw`[\w!#$%&'*+.^\x60|~-]+`;
const MEDIA_TYPE = new RegExp(String.raw`[ \t]*(${TOKEN}\/${TOKEN})[ \t]*((?:;[ \t]*(?:${TOKEN}[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|${TOKEN}(?:\/${TOKEN})?)[ \t]*)?)*)(?:,\n?|$)`, "y");

const QUOTED_VALUE = /"((?:[^"\\]|\\.)*)"/g;
const LISTED_TYPE = new RegExp(String.raw`^\s*${TOKEN}\/${TOKEN}(?=[\s;]|$)`);

/** Whether a quoted parameter holds a media type of its own: a second field joined into the first one's open quote. */
const hidesType = (parameters: string): boolean =>
  [...parameters.matchAll(QUOTED_VALUE)].some(([, value]) => value.replace(/\\(.)/g, "$1").split(",").some((piece) => LISTED_TYPE.test(piece)));

/**
 * How a body is read by its Content-Type: as a form, as other text, or `ambiguous` when its fields name both a form and
 * something else, or cannot be parsed and may name a form. Without one, the caller says it is a form.
 */
export function formType(contentType: string | undefined): "form" | "text" | "ambiguous" {
  if (contentType === undefined) return "form";
  const mentions = /["\\]/.test(contentType) || contentType.toLowerCase().includes(FORM_TYPE);
  const types = new Set<boolean>();
  for (let at = 0; at < contentType.length; at = MEDIA_TYPE.lastIndex) {
    MEDIA_TYPE.lastIndex = at;
    const match = MEDIA_TYPE.exec(contentType);
    if (!match) return mentions ? "ambiguous" : "text";
    // A form type inside a parameter may be a second field joined into the first one's open quote.
    if (match[2].toLowerCase().includes(FORM_TYPE)) return "ambiguous";
    const form = match[1].toLowerCase() === FORM_TYPE;
    if (form && hidesType(match[2])) return "ambiguous";
    types.add(form);
  }
  if (types.size > 1) return "ambiguous";
  return types.has(true) ? "form" : "text";
}

/**
 * Redacts credentials in ampersand-delimited form fields. The text rules (`inText`) scan both written and decoded
 * values for credentials in nested URLs and queries.
 */
export function formFindings(body: string, fields: FieldRules, marker: string, work: Work, inText: (text: string) => Finding[]): Finding[] {
  const found: Finding[] = [];
  work.step(body.length);
  for (let start = 0; start <= body.length; ) {
    const next = body.indexOf("&", start);
    const end = next < 0 ? body.length : next;
    if (end === start) {
      work.step();
      start += 1;
      continue;
    }
    const equals = body.slice(start, end).indexOf("=");
    const from = equals < 0 ? start : start + equals + 1;
    const name = equals < 0 ? undefined : encodedViews(body, start, start + equals, true, work);
    const names = name?.views.map(({ text }) => text.trim()) ?? [];
    const { views, deeper } = encodedViews(body, from, end, true, work);
    const kinds = names.map((name) => { work.step(name.length); return keyKind(name, fields); });
    const withhold = name?.deeper === true || kinds.includes("strong");
    const word = names[kinds.indexOf("word")];
    const value = body.slice(from, end);
    if (value !== "" && value !== marker && (withhold || (word !== undefined && value.length >= 4))) {
      views.forEach((view, layer) => {
        const text = view.text.trim();
        const capture = !LITERALS.has(text) && (withhold || learned(word, text, false));
        found.push(...registrable([{ span: [from, end], capture, ...(capture && (layer > 0 || text !== value) ? { decoded: text } : {}) }]));
      });
    }
    if (value !== marker) {
      // Under a credential name too: the field is hidden, but a Basic or URL password inside it is still to be remembered.
      for (const view of views) for (const finding of fromView(view, inText(view.text))) found.push(finding);
      // Still encoded past the last layer read: what it holds is unknown, so it is hidden.
      if (deeper) found.push(...registrable([{ span: [from, end], capture: true, decoded: views[views.length - 1].text }]));
    }
    start = end + 1;
  }
  return found;
}

/** The value of each `name=value` field of a form body, in each of its decoded spellings. */
export function* formValues(body: string, work: Work): Generator<readonly View[]> {
  for (let start = 0; start <= body.length; ) {
    const next = body.indexOf("&", start);
    const end = next < 0 ? body.length : next;
    const equals = body.slice(start, end).indexOf("=");
    work.step(end - start + 1);
    if (equals >= 0) yield encodedViews(body, start + equals + 1, end, true, work).views;
    start = end + 1;
  }
}

const DISPOSITION = /^content-disposition:[ \t]*form-data[ \t]*;(.*)$/i;
const PART_NAME = /(?:^|;)[ \t]*name[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^\s;"]+))/i;
const PART_PARAMETER = /((?:[^";]|"(?:[^"\\]|\\.)*")*)(?:;|$)/y;
const ORDERED_PART_NAME = new RegExp(`^${PART_NAME.source}`, "i");

/** Reads disposition parameters in order, including quoted semicolons and quoted pairs. */
function partName(parameters: string): RegExpExecArray | null {
  let name: RegExpExecArray | null = null;
  for (let at = 0; at < parameters.length; at = PART_PARAMETER.lastIndex) {
    PART_PARAMETER.lastIndex = at;
    const match = PART_PARAMETER.exec(parameters);
    // An unreadable parameter can coexist with a usable name anywhere on the line.
    if (!match) return PART_NAME.exec(parameters);
    name ??= ORDERED_PART_NAME.exec(match[1]);
  }
  if (name?.[1] !== undefined) name[1] = name[1].replace(/\\(.)/g, "$1");
  return name;
}

/** "--" and a boundary of at most 70 characters (RFC 2046). */
const MAX_BOUNDARY_LINE = 72;

/**
 * The content of each multipart form part whose name is a credential name, up to the part's own boundary line, or to the
 * end of the text when none is known. Each line is read once.
 */
export function multipartFindings(text: string, fields: FieldRules, work: Work): Finding[] {
  if (!/form-data/i.test(text)) return [];
  const found: Finding[] = [];
  work.step(2 * text.length);
  // The boundary line that opened the part headers being read, and whether they name a credential.
  let boundary: string | undefined;
  let kind = "none";
  let part = "";
  // Where the content of a credential part starts, while in one.
  let content = -1;
  const hide = (to: number) => {
    let end = to;
    while (end > content && (text[end - 1] === "\n" || text[end - 1] === "\r")) end -= 1;
    if (end > content && (kind === "strong" || end - content >= 4)) {
      const value = text.slice(content, end).trim();
      const capture = !LITERALS.has(value) && (kind === "strong" || learned(part, value, false));
      found.push({ span: [content, end], capture, ...(capture && value.length < end - content ? { decoded: value } : {}) });
    }
    [content, kind] = [-1, "none"];
  };
  const lines = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    const line = match[1].trimEnd();
    const next = match.index + match[0].length;
    if (content >= 0) {
      if (boundary !== undefined && (line === boundary || line === `${boundary}--`)) hide(match.index);
    } else if (line === "") {
      if (kind !== "none") content = next;
      else boundary = undefined;
    } else if (line.startsWith("--") && line.length <= MAX_BOUNDARY_LINE && !/\s/.test(line)) {
      [boundary, kind] = [line, "none"];
    } else {
      const parameters = DISPOSITION.exec(line)?.[1];
      const name = parameters === undefined ? null : partName(parameters);
      if (name) {
        part = name[1] ?? name[2];
        kind = keyKind(part, fields);
      }
    }
    if (next >= text.length) break;
  }
  if (content >= 0) hide(text.length);
  return found;
}

const JSON_TOKEN = /"((?:[^"\\]|\\.)*)"|[^\s{}[\],:]+/gs;
const JSON_LINE_BREAK = /\\(?:[nr]|u000[ad])/i;

/** Multipart bodies held in JSON strings, mapped back to their serialized text. */
export function jsonMultipartFindings(text: string, fields: FieldRules, work: Work): Finding[] {
  if (!/^\s*["{[]/.test(text)) return [];
  work.step(3 * text.length);
  if (!/form-data/i.test(text) || !JSON_LINE_BREAK.test(text)) return [];
  try {
    JSON.parse(text);
  } catch {
    return [];
  }
  const found: Finding[] = [];
  for (const match of text.matchAll(JSON_TOKEN)) {
    const written = match[1];
    if (written === undefined || !/form-data/i.test(written) || !JSON_LINE_BREAK.test(written)) continue;
    const decoded: string = JSON.parse(match[0]);
    const parts = multipartFindings(decoded, fields, work);
    if (parts.length === 0) continue;
    const origin = new Int32Array(decoded.length + 1);
    let offset = 0;
    for (let index = 0; index < decoded.length; index += 1) {
      origin[index] = match.index! + 1 + offset;
      offset += written[offset] === "\\" ? (written[offset + 1] === "u" ? 6 : 2) : 1;
    }
    origin[decoded.length] = match.index! + 1 + written.length;
    for (const finding of fromView({ text: decoded, source: text, origin }, parts)) found.push(finding);
  }
  return found;
}

/** Writes markers within JSON strings or in place of whole JSON literals. */
export function renderMultipartJson(text: string, spans: Span[], marker: string, work: Work): string {
  const merged = mergeSpans(spans);
  const quoted = JSON.stringify(marker);
  const escaped = quoted.slice(1, -1);
  let at = 0;
  const overlaps = (start: number, end: number) => {
    while (at < merged.length && merged[at][1] <= start) at += 1;
    return at < merged.length && merged[at][0] < end;
  };
  work.step(2 * text.length);
  return text.replace(JSON_TOKEN, (token: string, string: string | undefined, start: number) => {
    if (!overlaps(start, start + token.length)) return token;
    if (string === undefined) return quoted;
    let inside = false;
    const cleaned = string.replace(/\\(?:u.{4}|.)|./gs, (unit, offset: number) => {
      const previous = inside;
      inside = overlaps(start + 1 + offset, start + 1 + offset + unit.length);
      return inside ? (previous ? "" : escaped) : unit;
    });
    return `"${cleaned}"`;
  });
}
