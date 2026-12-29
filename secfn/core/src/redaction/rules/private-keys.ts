/**
 * Private keys: a PEM or PGP-armored private-key block from its BEGIN header through its END footer, from SecFn's
 * block masking (`redactPrivateKeyBlocks` in `secfn/core/src/scanner/utils.ts`, ported from `next`). A block with no
 * footer runs to the end of the text, so a truncated key never leaks; a key written on one line with escaped line
 * breaks (`\n` in JSON or an environment file) matches the same way.
 */

import type { Span } from "../render.js";
import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

// The dashes that open and close every armor line. The lookahead leaves the closing ones for the next marker.
const DASHES = 5;
const ARMOR = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

/**
 * The one armor pairing the shared redactor and the scanner use. Each header is paired with the footer of its own
 * label, inner headers first, so blocks that nest, cross or share their dashes are each masked through their own
 * footers. The shared redactor masks every unclosed block through end of input and rejects footers on any earlier
 * marker's dashes. The scanner keeps text after a closed block that covers an unclosed header, except when the
 * unclosed header starts on the dashes of a footer that closed a block.
 */
export function privateKeySpans(text: string, work: Work, mode: "scanner" | "shared" = "scanner"): Span[] {
  // Each label search stops at the first character outside the label alphabet, which excludes dashes.
  work.step(text.length);
  const headers: { start: number; end?: number }[] = [];
  const open = new Map<string, { start: number; end?: number }[]>();
  const headersOnCompletedFooters = new Set<number>();
  const sharedRedactor = mode === "shared";
  let markerEnd = 0;
  let completedFooterEnd = 0;
  for (const { 0: marker, 1: kind, 2: label, index } of text.matchAll(ARMOR)) {
    work.step();
    const end = index + marker.length + DASHES;
    const pending = open.get(label);
    if (kind === "BEGIN") {
      const header = { start: index };
      headers.push(header);
      if (pending) pending.push(header);
      else open.set(label, [header]);
      if (index < completedFooterEnd) headersOnCompletedFooters.add(index);
    } else if (pending?.length && index >= markerEnd) {
      pending.pop()!.end = end;
      completedFooterEnd = end;
    }
    // The scanner only reserves a header's closing dashes against a footer.
    if (sharedRedactor || kind === "BEGIN") markerEnd = end;
  }

  const spans: Span[] = [];
  let closedEnd = 0;
  // Headers are in input order, even when their footers cross.
  for (const { start, end } of headers) {
    work.step();
    if (end !== undefined) {
      spans.push([start, end]);
      closedEnd = Math.max(closedEnd, end);
    } else if (sharedRedactor || start >= closedEnd - DASHES || headersOnCompletedFooters.has(start)) {
      spans.push([start, text.length]);
      break;
    }
  }
  return spans;
}

export function privateKeyFindings(text: string, work: Work): Finding[] {
  // The key body is never a value to remember (a later echo is another block).
  return privateKeySpans(text, work, "shared").map((span) => ({ span, capture: false }));
}
