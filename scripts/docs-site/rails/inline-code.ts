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

/** A short Markdown label as the text a reader sees: code spans without their backticks, escapes resolved. */
export function visibleText(label: string): string {
  return inlineCode(label).map((part) => part.text).join("").replace(/\s+/g, " ").trim();
}

/** Code spans in compared text are wrapped in these markers, so text never matches across a code boundary. */
const CODE_OPEN = "\u0001";
const CODE_CLOSE = "\u0002";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(html: string): string {
  return html.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

/** Collapses whitespace in prose but keeps each marked code span's text exactly as written. */
function squash(text: string): string {
  return text
    .split(/(\u0001[^\u0002]*\u0002)/)
    .map((piece) => (piece.startsWith(CODE_OPEN) ? piece.replace(/\r?\n/g, " ") : piece.replace(/\s+/g, " ")))
    .join("")
    .trim();
}

/** A short Markdown label as compared text: visible text with its code spans marked. */
function markedText(label: string): string {
  return squash(inlineCode(label).map((part) => (part.code ? CODE_OPEN + part.text + CODE_CLOSE : part.text)).join(""));
}

/**
 * The first block of compiled page content as compared text (visible text, code spans marked),
 * when it is a single plain paragraph. A paragraph with an image has none (its text includes alt
 * text the reader doesn't see as text), and neither does a block with paragraphs or other blocks
 * inside it.
 */
export function openingParagraph(blocks: ReadonlyArray<{ type: string; text?: string; html?: string; level?: number }> | undefined): string | undefined {
  const first = blocks?.find((block) => !(block.type === "heading" && block.level === 1));
  if (first?.type !== "paragraph" || typeof first.text !== "string") return undefined;
  if (typeof first.html !== "string") return squash(first.text);
  if (/<img\b/i.test(first.html)) return undefined;
  // A block holding several paragraphs (DocsFn compiles a blockquote as one) is not an opening paragraph.
  if (/<(?:p|blockquote|div|ul|ol|li|h[1-6]|table|pre|hr)\b/i.test(first.html)) return undefined;
  const marked = first.html
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_match, inner: string) => CODE_OPEN + inner.replace(/<[^>]*>/g, "") + CODE_CLOSE)
    .replace(/<br\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "");
  return squash(decodeEntities(marked));
}

/**
 * Whether a page opens by repeating its own description, so a lede above it would say the same
 * thing twice. `opening` is the page's first paragraph from `openingParagraph` (links and
 * emphasis read as they render; code spans stay marked). The description has to be that whole
 * paragraph, or its first full sentence: ending in sentence punctuation outside code, followed by
 * a space. Code spans must line up, so text inside a different code span never counts as a match.
 */
export function repeatsDescription(opening: string | undefined, description: string | undefined): boolean {
  if (!opening || !description) return false;
  const lede = markedText(description);
  if (lede.length === 0) return false;
  if (opening === lede) return true;
  return /[.!?:]$/.test(lede) && opening.startsWith(`${lede} `);
}
