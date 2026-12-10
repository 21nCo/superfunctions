/** A run of plain text or inline code from a short Markdown label. */
export interface InlinePart {
  text: string;
  code: boolean;
}

/** ASCII punctuation, which a backslash escapes in Markdown. */
const ASCII_PUNCTUATION = /^[!-\/:-@[-`{-~]$/;

/**
 * Splits a plain label such as "Patching and `stop()`" into text and code runs, so a card
 * title shows `stop()` as code instead of raw backticks. A code span opens with a run of
 * backticks and closes at the next run of the same length, as in CommonMark, so ``a`b``
 * is one span; one space is trimmed from each end when both are present. An opening run
 * with no matching close stays as text. Outside code, a backslash before ASCII punctuation
 * makes that character literal, so an escaped backtick never opens a span.
 */
export function inlineCode(label: string): InlinePart[] {
  const parts: InlinePart[] = [];
  let text = "";
  let index = 0;
  while (index < label.length) {
    if (label[index] === "\\" && ASCII_PUNCTUATION.test(label[index + 1] ?? "")) {
      text += label[index + 1];
      index += 2;
      continue;
    }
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

/** Drops asterisk emphasis from prose. Underscores stay: they are too often part of a name. */
function stripEmphasis(text: string): string {
  return text.replace(/\*+/g, "");
}

/**
 * Markdown prose as plain text, for comparing a description with a paragraph: code spans keep
 * their literal text without the backticks, asterisk emphasis goes, and whitespace collapses.
 * Anything else must match exactly, so a lede is only ever hidden when the body repeats it.
 */
function plain(text: string): string {
  return inlineCode(text)
    .map((part) => (part.code ? part.text : stripEmphasis(part.text)))
    .join("")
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
