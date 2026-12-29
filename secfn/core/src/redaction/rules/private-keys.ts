import type { Span } from "../render.js";
import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const DASHES = 5;
// Leave the closing dashes unconsumed so they can also open the next marker.
const ARMOR = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

type Header = { start: number; end?: number };

/** Pair PEM and PGP armor by label, closing the most recent header of each label first. */
export function privateKeySpans(text: string, work: Work): Span[] {
  // Each label search stops at the first character outside the label alphabet, which excludes dashes.
  work.step(text.length);
  const headers: Header[] = [];
  const open = new Map<string, Header[]>();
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
    } else if (index >= headerEnd) {
      // A footer sharing the preceding header's dashes cannot close a block.
      const header = pending?.pop();
      if (header) header.end = end;
    }
  }

  const spans: Span[] = [];
  let closedEnd = 0;
  // Headers are already in input order, even when their footers cross.
  for (const { start, end } of headers) {
    work.step();
    if (end !== undefined) {
      spans.push([start, end]);
      closedEnd = Math.max(closedEnd, end);
    } else if (start >= closedEnd - DASHES) {
      // Ignore an unpaired header inside a closed block. A header starting on its closing dashes opens a new block.
      spans.push([start, text.length]);
      break;
    }
  }
  return spans;
}

export function privateKeyFindings(text: string, work: Work): Finding[] {
  // Block bodies are hidden in place. They are never values to remember for echoes.
  return privateKeySpans(text, work).map((span) => ({ span, capture: false }));
}
