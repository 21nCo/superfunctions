/**
 * Rendering: replaces only the spans the identify pass found. Every span is located in the original input and the
 * overlapping or touching ones are merged before anything is replaced, so no fragment of either value survives
 * between or around them, whatever their order (SecFn's `redactSecrets` on `next`). Each line of a span becomes one
 * marker and line breaks are kept, so line numbers computed on the output still point at the input's lines.
 */

/** A [start, end) range of the original input. */
export type Span = [start: number, end: number];

export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Span[] = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const LINE_BREAK = /\r\n|\r|\n/g;

/** The text with each merged span replaced by the marker, one marker per line of the span. */
export function render(text: string, spans: readonly Span[], marker: string): string {
  let output = "";
  let cursor = 0;
  for (const [start, end] of mergeSpans(spans)) {
    output += text.slice(cursor, start);
    // A callback, so a marker such as `$&` is written as itself and never expands to the matched text.
    output += text.slice(start, end).replace(/[^\r\n]+/g, () => marker);
    cursor = end;
  }
  return output + text.slice(cursor);
}

/** The number of line breaks in text (a rendered text keeps its input's count). */
export const lineBreaks = (text: string): number => text.match(LINE_BREAK)?.length ?? 0;
