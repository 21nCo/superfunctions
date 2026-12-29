import type { Span } from "../render.js";
import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const DASHES = 5;
const STANDARD_PREFIX_LIMIT = 64;
// Leave the closing dashes unconsumed so they can also open the next marker.
const ARMOR = /-----(BEGIN|END) (([A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

type Header = {
  start: number;
  standard: boolean;
  end?: number;
  covered?: boolean;
  sharesCoveringFooter?: boolean;
};
type LabelState = { pending: Header[]; markerEnd: number; uncoveredCount: number };

/** Pair PEM and PGP armor by label, closing the most recent header of each label first. */
export function privateKeySpans(
  text: string,
  work: Work,
  { preserveStandardTruncation = false }: { preserveStandardTruncation?: boolean } = {},
): Span[] {
  // Each label search stops at the first character outside the label alphabet, which excludes dashes.
  work.step(text.length);
  const headers: Header[] = [];
  const labels = new Map<string, LabelState>();
  const coverageStack: { header: Header; state: LabelState }[] = [];
  let lastHeaderEnd = 0;
  let lastCoveringFooterEnd = 0;
  for (const { 0: marker, 1: kind, 2: label, 3: prefix, index } of text.matchAll(ARMOR)) {
    work.step();
    const end = index + marker.length + DASHES;
    const standard = prefix.length <= STANDARD_PREFIX_LIMIT;
    const useLabelBoundary = preserveStandardTruncation && standard;
    let state = labels.get(label);
    if (kind === "BEGIN") {
      lastHeaderEnd = end;
      // Inside an open standard block, an accepted marker consumes its own closing dashes.
      // Once the block closes, a new header can start on those dashes.
      if (useLabelBoundary && state && state.uncoveredCount > 0 && index < state.markerEnd) continue;
      if (!state) {
        state = { pending: [], markerEnd: 0, uncoveredCount: 0 };
        labels.set(label, state);
      }
      const header: Header = { start: index, standard };
      if (useLabelBoundary) {
        header.sharesCoveringFooter = index < lastCoveringFooterEnd;
        coverageStack.push({ header, state });
        state.uncoveredCount++;
      }
      headers.push(header);
      state.pending.push(header);
      state.markerEnd = end;
    } else if (state && index >= (useLabelBoundary ? state.markerEnd : lastHeaderEnd)) {
      // In the shared redactor, only a marker of this standard label can consume its footer's dashes.
      const header = state.pending.pop();
      if (header) {
        header.end = end;
        state.markerEnd = end;
        if (!useLabelBoundary || header.covered) continue;
        state.uncoveredCount--;
        // A pair starting on a covering footer's dashes cannot extend that footer's coverage.
        if (header.sharesCoveringFooter) continue;
        lastCoveringFooterEnd = end;
        // Keep covered headers available for pairing, but stop counting them as open for shared dashes.
        // Each standard header leaves this stack at most once.
        while (coverageStack.length > 0) {
          const nested = coverageStack[coverageStack.length - 1];
          if (nested.header.start < header.start) break;
          work.step();
          coverageStack.pop();
          if (nested.header.end === undefined) {
            nested.header.covered = true;
            nested.state.uncoveredCount--;
          }
        }
      }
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
