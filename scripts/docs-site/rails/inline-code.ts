/** A run of plain text or inline code from a short Markdown label. */
export interface InlinePart {
  text: string;
  code: boolean;
}

/**
 * Splits a plain label such as "Patching and `stop()`" into text and code runs, so a card
 * title shows `stop()` as code instead of raw backticks. Only single-backtick spans are
 * recognised; an unmatched backtick stays as text.
 */
export function inlineCode(label: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const pattern = /`([^`]+)`/g;
  let last = 0;
  for (const match of label.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: label.slice(last, start), code: false });
    parts.push({ text: match[1], code: true });
    last = start + match[0].length;
  }
  if (last < label.length) parts.push({ text: label.slice(last), code: false });
  return parts;
}

/** Collapses whitespace and drops Markdown emphasis and code marks, for comparing prose. */
function plain(text: string): string {
  return text.replace(/[`*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The first paragraph of a Markdown body (front matter already removed), as plain text. */
export function firstParagraph(body: string): string {
  const lines = body.replace(/^\s+/, "").split("\n");
  const paragraph: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") break;
    paragraph.push(line);
  }
  return plain(paragraph.join(" "));
}

/** Whether a page body opens with its own description, so a lede above it would repeat it. */
export function bodyRepeatsDescription(body: string, description: string | undefined): boolean {
  if (!description) return false;
  const lede = plain(description);
  return lede.length > 0 && firstParagraph(body).startsWith(lede);
}
