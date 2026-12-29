import type { Span } from "../render.js";
import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const DASHES = 5;
const STANDARD_PREFIX_LIMIT = 64;
// Leave the closing dashes unconsumed so they can also open the next marker.
const ARMOR = /-----(BEGIN|END) (([A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

type Header = { start: number; standard: boolean; end?: number };

/** Pair PEM and PGP armor by label, closing the most recent header of each label first. */
export function privateKeySpans(
  text: string,
  work: Work,
  { preserveStandardTruncation = false }: { preserveStandardTruncation?: boolean } = {},
): Span[] {
  // Each label search stops at the first character outside the label alphabet, which excludes dashes.
  work.step(text.length);
  const headers: Header[] = [];
  const open = new Map<string, Header[]>();
  let headerEnd = 0;
  for (const { 0: marker, 1: kind, 2: label, 3: prefix, index } of text.matchAll(ARMOR)) {
    work.step();
    const end = index + marker.length + DASHES;
    const pending = open.get(label);
    if (kind === "BEGIN") {
      const header = { start: index, standard: prefix.length <= STANDARD_PREFIX_LIMIT };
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
  let topLevelStandardEnd = 0;
  // Headers are already in input order, even when their footers cross.
  for (const { start, standard, end } of headers) {
    work.step();
    if (end !== undefined) {
      spans.push([start, end]);
      closedEnd = Math.max(closedEnd, end);
      // The previous shared redactor resumed its header search after the full footer.
      // Crossing pairs and headers on that footer's dashes add spans without moving that search boundary.
      if (standard && start >= topLevelStandardEnd) topLevelStandardEnd = end;
      continue;
    }
    // The shared redactor previously recognized only standard labels. A long block cannot
    // shorten its masking of a truncated standard block. The scanner keeps its existing coverage.
    const coveringEnd = preserveStandardTruncation && standard ? topLevelStandardEnd : closedEnd;
    // A header starting on the closing dashes opens a new block.
    if (start >= coveringEnd - DASHES) {
      spans.push([start, text.length]);
      break;
    }
  }
  return spans;
}

export function privateKeyFindings(text: string, work: Work): Finding[] {
  // Block bodies are hidden in place. They are never values to remember for echoes.
  return privateKeySpans(text, work, { preserveStandardTruncation: true }).map((span) => ({ span, capture: false }));
}
