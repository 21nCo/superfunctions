/** A run of plain text or inline code from a short Markdown label. */
export interface InlinePart {
  text: string;
  code: boolean;
}

/**
 * Splits a plain label such as "Patching and `stop()`" into text and code runs, so a card
 * title shows `stop()` as code instead of raw backticks. A code span opens with a run of
 * backticks and closes at the next run of the same length, as in CommonMark, so ``a`b``
 * is one span; one space is trimmed from each end when both are present. An opening run
 * with no matching close stays as text.
 */
export function inlineCode(label: string): InlinePart[] {
  const parts: InlinePart[] = [];
  let text = "";
  let index = 0;
  while (index < label.length) {
    if (label[index] !== "`") {
      text += label[index];
      index++;
      continue;
    }
    let runEnd = index;
    while (label[runEnd] === "`") runEnd++;
    const fence = label.slice(index, runEnd);
    const close = findClosingRun(label, runEnd, fence.length);
    if (close === -1) {
      text += fence;
      index = runEnd;
      continue;
    }
    if (text) parts.push({ text, code: false });
    text = "";
    let code = label.slice(runEnd, close);
    if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
    parts.push({ text: code, code: true });
    index = close + fence.length;
  }
  if (text) parts.push({ text, code: false });
  return parts;
}

/** Start of the next backtick run of exactly `length` at or after `from`, or -1. */
function findClosingRun(label: string, from: number, length: number): number {
  let index = from;
  while (index < label.length) {
    if (label[index] !== "`") {
      index++;
      continue;
    }
    let runEnd = index;
    while (label[runEnd] === "`") runEnd++;
    if (runEnd - index === length) return index;
    index = runEnd;
  }
  return -1;
}

/**
 * Collapses whitespace and drops Markdown code and emphasis marks, for comparing prose.
 * Underscores count as emphasis only at a word edge, so identifiers such as FOO_BAR keep them.
 */
function plain(text: string): string {
  return text
    .replace(/`+/g, "")
    .replace(/\*+/g, "")
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=$|[^\p{L}\p{N}_])/gu, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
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

/**
 * Whether a page body opens with its own description, so a lede above it would repeat it.
 * The description has to be the whole first paragraph, or its first full sentence: the
 * match must end with sentence punctuation followed by a space, never inside a word.
 */
export function bodyRepeatsDescription(body: string, description: string | undefined): boolean {
  if (!description) return false;
  const lede = plain(description);
  if (lede.length === 0) return false;
  const opening = firstParagraph(body);
  if (opening === lede) return true;
  return /[.!?:]$/.test(lede) && opening.startsWith(`${lede} `);
}
