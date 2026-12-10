/** A run of plain text or inline code from a short Markdown label. */
export interface InlinePart {
  text: string;
  code: boolean;
}

/** ASCII punctuation, which a backslash escapes in Markdown. */
const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

function isEscapable(char: string | undefined): char is string {
  return char !== undefined && char.length === 1 && ASCII_PUNCTUATION.includes(char);
}

/** End of the backtick run that starts at `from`. */
function runEndAt(label: string, from: number): number {
  let end = from;
  while (label[end] === "`") end++;
  return end;
}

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
    const char = label[index];
    const next = label[index + 1];
    if (char === "\\" && isEscapable(next)) {
      text += next;
      index += 2;
      continue;
    }
    if (char !== "`") {
      text += char;
      index++;
      continue;
    }
    const span = readCodeSpan(label, index);
    if (!span) {
      const runEnd = runEndAt(label, index);
      text += label.slice(index, runEnd);
      index = runEnd;
      continue;
    }
    if (text) parts.push({ text, code: false });
    text = "";
    parts.push({ text: span.code, code: true });
    index = span.end;
  }
  if (text) parts.push({ text, code: false });
  return parts;
}

/** The code span whose opening backtick run starts at `start`, or undefined when the run never closes. */
function readCodeSpan(label: string, start: number): { code: string; end: number } | undefined {
  const runEnd = runEndAt(label, start);
  const length = runEnd - start;
  const close = findClosingRun(label, runEnd, length);
  if (close === -1) return undefined;
  let code = label.slice(runEnd, close);
  if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
  return { code, end: close + length };
}

/** Start of the next backtick run of exactly `length` at or after `from`, or -1. */
function findClosingRun(label: string, from: number, length: number): number {
  let index = from;
  while (index < label.length) {
    if (label[index] !== "`") {
      index++;
      continue;
    }
    const runEnd = runEndAt(label, index);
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
  return html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith("#")) {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

/** Collapses whitespace in prose but keeps each marked code span's text exactly as written. */
function squash(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf(CODE_OPEN, index);
    const close = open === -1 ? -1 : text.indexOf(CODE_CLOSE, open);
    if (close === -1) {
      out += collapse(text.slice(index));
      break;
    }
    out += collapse(text.slice(index, open)) + text.slice(open, close + 1).replaceAll("\r\n", " ").replaceAll("\n", " ");
    index = close + 1;
  }
  return out.trim();
}

function collapse(prose: string): string {
  return prose.replace(/\s+/g, " ");
}

/** The tag name inside `<…>`, lower-cased, with a leading "/" for a closing tag. */
function tagName(inner: string): string {
  const trimmed = inner.trim().toLowerCase();
  let end = trimmed.startsWith("/") ? 1 : 0;
  // Custom element names carry hyphens, so `code-note` is its own tag, not `code`.
  while (end < trimmed.length && /[a-z0-9._-]/.test(trimmed[end])) end++;
  return trimmed.slice(0, end);
}

/**
 * Compiled paragraph html as text: tags dropped, a code element's text wrapped in the code
 * markers (any tags inside it dropped too), and a line break outside code read as a space.
 * A code element with no closing tag is read as plain text.
 */
function markCode(html: string): string {
  const lower = html.toLowerCase();
  let out = "";
  let inCode = false;
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    const gt = lt === -1 ? -1 : html.indexOf(">", lt);
    if (gt === -1) {
      out += html.slice(index);
      break;
    }
    out += html.slice(index, lt);
    const name = tagName(html.slice(lt + 1, gt));
    if (name === "code" && !inCode && lower.includes("</code>", gt)) {
      out += CODE_OPEN;
      inCode = true;
    } else if (name === "/code" && inCode) {
      out += CODE_CLOSE;
      inCode = false;
    } else if (name === "br" && !inCode) {
      out += " ";
    }
    index = gt + 1;
  }
  return out;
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
  return squash(decodeEntities(markCode(first.html)));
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
  if (!lede.includes(CODE_OPEN)) return repeatsPlainDescription(opening, lede);
  if (opening === lede) return true;
  return /[.!?:]$/.test(lede) && opening.startsWith(`${lede} `);
}

/**
 * A description without code spans repeats the opening when it reads the same as the opening's
 * visible text, code formatting aside. Its closing punctuation has to sit outside any code span, so
 * "Run echo ready." doesn't match a paragraph whose code span is "echo ready. Then wait".
 */
function repeatsPlainDescription(opening: string, lede: string): boolean {
  let visible = "";
  let inCode = false;
  let codeAtLedeEnd = false;
  for (const char of opening) {
    if (char === CODE_OPEN || char === CODE_CLOSE) {
      inCode = char === CODE_OPEN;
      continue;
    }
    // Whitespace collapses as in the description, so positions line up with the lede's.
    const space = /\s/.test(char);
    if (space && (visible === "" || visible.endsWith(" "))) continue;
    visible += space ? " " : char;
    if (visible.length === lede.length) codeAtLedeEnd = inCode;
  }
  visible = visible.trim();
  if (visible === lede) return true;
  return /[.!?:]$/.test(lede) && !codeAtLedeEnd && visible.startsWith(`${lede} `);
}
