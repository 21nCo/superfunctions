import { createHash } from "node:crypto";
import { buildAutomaton, occurrencesOf, spansOf } from "../redaction/matcher.js";
import { MAX_REGISTRY_CHARS } from "../redaction/registry.js";
import { mergeSpans, type Span } from "../redaction/render.js";
import { privateKeyFindings } from "../redaction/rules/private-keys.js";
import { Work } from "../redaction/work.js";
import type { SecurityRuleMatch } from "../types.js";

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

const REDACTED = "[redacted]";
export const MIN_CAPTURE_LENGTH = 8;
const LONG_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]{65,}PRIVATE KEY(?: BLOCK)?-----/;

function privateKeySpans(content: string): Span[] {
  if (!LONG_PRIVATE_KEY_HEADER.test(content)) {
    return privateKeyFindings(content, new Work(Infinity)).map(({ span }) => span);
  }

  // The shared rule caps label prefixes at 64 characters. When a longer label
  // occurs, read both lengths in order so an open block owns its entire body.
  const armor = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;
  const spans: Span[] = [];
  let start = 0;
  let label: string | undefined;
  let depth = 0;
  for (let marker = armor.exec(content); marker !== null; marker = armor.exec(content)) {
    const [, kind, markerLabel] = marker;
    if (label === undefined && kind === "BEGIN") {
      start = marker.index;
      label = markerLabel;
      depth = 1;
      continue;
    }
    if (markerLabel === label) {
      depth += kind === "BEGIN" ? 1 : -1;
      if (depth !== 0) continue;
      spans.push([start, armor.lastIndex]);
      label = undefined;
    }
    // A closing footer or ignored marker can share its dashes with the next header.
    armor.lastIndex -= 5;
  }
  if (label !== undefined) spans.push([start, content.length]);
  return spans;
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
 * Redact private-key blocks, whole rule matches, and echoes of captured values
 * at least eight characters long. Explicit secrets and finding match values
 * are always masked.
 * Locate all spans in the original content so overlapping matches are hidden whole.
 */
export function redactSecrets(
  content: string,
  secrets: Iterable<string | { match?: string }>,
  rawMatches: Iterable<SecurityRuleMatch> = [],
): string {
  const spans = privateKeySpans(content);
  const values = new Set<string>();
  for (const secret of secrets) {
    const value = typeof secret === "string" ? secret : secret.match;
    if (value) values.add(value);
  }
  for (const { span, values: captures, outsideCaptureSpans } of rawMatches) {
    spans.push(span);
    for (const capture of outsideCaptureSpans ?? []) spans.push(capture);
    for (const value of captures) {
      if (value.length >= MIN_CAPTURE_LENGTH) values.add(value);
    }
  }

  const work = new Work(Infinity);
  const batch = new Map<string, boolean>();
  let chars = 0;
  function flushBatch() {
    if (batch.size === 0) return;
    const matches = batch.size === 1
      ? occurrencesOf(content, batch.keys().next().value!, work)
      : spansOf(content, buildAutomaton(batch), work);
    for (const span of matches) spans.push(span);
    batch.clear();
    chars = 0;
  }

  // The trie has at most one edge per character. Keep each batch within
  // the shared registry's capacity, and search oversized values separately.
  for (const value of values) {
    if (value.length > content.length) continue;
    if (value.length > MAX_REGISTRY_CHARS) {
      for (const span of occurrencesOf(content, value, work)) spans.push(span);
      continue;
    }
    if (chars + value.length > MAX_REGISTRY_CHARS) flushBatch();
    batch.set(value, false);
    chars += value.length;
  }
  flushBatch();
  return redactSpans(content, spans);
}
