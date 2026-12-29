/**
 * Private keys: a PEM or PGP-armored private-key block from its BEGIN header through its END footer, from SecFn's
 * block masking (`redactPrivateKeyBlocks` in `secfn/core/src/scanner/utils.ts`, ported from `next`). A block with no
 * footer runs to the end of the text, so a truncated key never leaks; a key written on one line with escaped line
 * breaks (`\n` in JSON or an environment file) matches the same way.
 */

import type { Span } from "../render.js";
import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const BEGIN = /-----BEGIN ([A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?)-----/g;
// The dashes that open and close every armor line. The lookahead leaves the closing ones for the next marker.
const DASHES = 5;
const ARMOR = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

/**
 * The one armor pairing the shared redactor and the scanner use. Each header is paired with the footer of its own
 * label, inner headers first, so blocks that nest, cross or share their dashes are each masked through their own
 * footers. A header without a footer runs to the end of the text, unless it lies inside a closed block: the text after
 * that block stays readable.
 */
export function privateKeySpans(text: string, work: Work): Span[] {
  // Each label search stops at the first character outside the label alphabet, which excludes dashes.
  work.step(text.length);
  const headers: { start: number; end?: number }[] = [];
  const open = new Map<string, { start: number; end?: number }[]>();
  let headerEnd = 0;
  for (const { 0: marker, 1: kind, 2: label, index } of text.matchAll(ARMOR)) {
    work.step();
    const end = index + marker.length + DASHES;
    const pending = open.get(label);
    if (kind === "BEGIN") {
      const header = { start: index };
      headers.push(header);
      if (pending) pending.push(header);
      else open.set(label, [header]);
      headerEnd = end;
    } else if (pending?.length && index >= headerEnd) {
      // A footer that shares the dashes of the header before it closes nothing.
      pending.pop()!.end = end;
    }
  }

  const spans: Span[] = [];
  let closedEnd = 0;
  // Headers are in input order, even when their footers cross.
  for (const { start, end } of headers) {
    work.step();
    if (end !== undefined) {
      spans.push([start, end]);
      closedEnd = Math.max(closedEnd, end);
    } else if (start >= closedEnd - DASHES) {
      // A header that shares the closing dashes of a block lies after it.
      spans.push([start, text.length]);
      break;
    }
  }
  return spans;
}

/**
 * Every private-key block in text, headers included. Only the footer with the header's own label closes a block (an
 * `END EC PRIVATE KEY` line inside an RSA block does not), and a second header with the same label opens a nested block
 * that needs its own footer first, so in `BEGIN RSA … BEGIN RSA … END RSA … tail … END RSA` the tail is inside the
 * block. A block whose footers run out runs to the end of the text. Every character searched is charged, the gaps
 * between blocks and the search past the last one included, so the work count covers a whole pass.
 *
 * This scan is the least the shared redactor hides. The shared pairing adds the blocks it cannot see: those that cross
 * or start on another block's dashes. The spans may overlap; the renderer merges them.
 */
export function privateKeyFindings(text: string, work: Work): Finding[] {
  const found: Finding[] = privateKeySpans(text, work).map((span) => ({ span, capture: false }));
  BEGIN.lastIndex = 0;
  for (;;) {
    const from = BEGIN.lastIndex;
    const begin = BEGIN.exec(text);
    work.step((begin ? begin.index + begin[0].length : text.length) - from);
    if (begin === null) break;
    const label = begin[1];
    const armor = new RegExp(`-----(BEGIN|END) ${label}-----`, "g");
    armor.lastIndex = begin.index + begin[0].length;
    let depth = 1;
    let stop = text.length;
    for (let line = armor.exec(text); line !== null; line = armor.exec(text)) {
      depth += line[1] === "BEGIN" ? 1 : -1;
      if (depth === 0) {
        stop = line.index + line[0].length;
        break;
      }
    }
    // The block's search is charged once: it ends where the block ends, and the next search starts there.
    work.step(stop - begin.index);
    // The block is hidden whole; its body is never a value to remember (a later echo is another block).
    found.push({ span: [begin.index, stop], capture: false });
    if (stop >= text.length) break;
    BEGIN.lastIndex = stop;
  }
  return found;
}
