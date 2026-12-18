import { createHash } from "node:crypto";

export function calculateEntropy(value: string): number {
  if (!value) return 0;
  const symbols = [...value];
  const counts = new Map<string, number>();
  for (const char of symbols) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / symbols.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

export function redactSecret(value: string): string {
  if (value.length <= 8) return "[redacted]";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

export function fingerprintFinding(input: {
  ruleId: string;
  file: string;
  line: number;
  column: number;
  value: string;
}): string {
  return createHash("sha256")
    .update(`${input.ruleId}:${input.file}:${input.line}:${input.column}:${input.value}`)
    .digest("hex");
}

export function lineColumn(content: string, index: number): { line: number; column: number } {
  const before = content.slice(0, index);
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1,
  };
}

export function contextForLine(content: string, line: number, span = 2): string {
  const lines = content.split("\n");
  const start = Math.max(0, line - span - 1);
  const end = Math.min(lines.length, line + span);
  return lines.slice(start, end).join("\n");
}

// A PEM or PGP-armored private-key block from its BEGIN header through its
// END footer (PGP armor adds a " BLOCK" suffix). A block with no footer runs
// to the end of the content, so a truncated key still never leaks.
// `\n`-escaped single-line keys match the same way.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

const REDACTED = "[redacted]";

type Span = [start: number, end: number];

function privateKeySpans(content: string): Span[] {
  const spans: Span[] = [];
  for (const block of content.matchAll(PRIVATE_KEY_BLOCK)) {
    if (block.index !== undefined && block[0]) spans.push([block.index, block.index + block[0].length]);
  }
  return spans;
}

function occurrenceSpans(content: string, value: string): Span[] {
  const spans: Span[] = [];
  for (let index = content.indexOf(value); index !== -1; index = content.indexOf(value, index + 1)) {
    spans.push([index, index + value.length]);
  }
  return spans;
}

// Merge overlapping or touching spans so a redaction never leaves a fragment
// of either value between or around them.
function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

// Replace each span with a redaction that keeps its line count, so line
// numbers computed against the redacted content still point at the original
// lines.
function redactSpans(content: string, spans: Span[]): string {
  let output = "";
  let cursor = 0;
  for (const [start, end] of mergeSpans(spans)) {
    output += content.slice(cursor, start);
    output += content.slice(start, end).split("\n").map(() => REDACTED).join("\n");
    cursor = end;
  }
  return output + content.slice(cursor);
}

export function redactPrivateKeyBlocks(content: string): string {
  return redactSpans(content, privateKeySpans(content));
}

/**
 * Redact every private-key block and every occurrence of every given secret
 * value out of `content`. All spans are located in the original content and
 * merged before anything is replaced, so overlapping or adjacent matches are
 * redacted whole, whatever their lengths or order.
 */
export function redactSecrets(
  content: string,
  secrets: Iterable<{ match?: string }>,
): string {
  const spans = privateKeySpans(content);
  const values = new Set<string>();
  for (const { match } of secrets) {
    if (match) values.add(match);
  }
  for (const value of values) {
    for (const span of occurrenceSpans(content, value)) spans.push(span);
  }
  return redactSpans(content, spans);
}
