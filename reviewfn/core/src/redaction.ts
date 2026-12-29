import { createHmac, generateKeySync, type KeyObject } from "node:crypto";
import { addAbortListener } from "node:events";

import type { CodeAnchor, HarnessOutput, NormalizedRunEvent, SourceReference } from "./types.js";

const keyPattern = /(token|secret|password|authorization|api[-_]?key|cookie)/i;
const credentialMarker = /\b(?:Bearer|token)/;
const whitespaceAndValue = /\s+[A-Za-z0-9._~+\/-]{8,}/;
const textCredentialPattern = new RegExp(`(${credentialMarker.source})${whitespaceAndValue.source}`, "gi");
const displayCredentialPattern = new RegExp(`${credentialMarker.source}(?=(${whitespaceAndValue.source}))`, "gi");
// A scheme-prefixed value can contain spaces and multiple parameters. Hide the rest of the header line.
const authHeaderCredentialPattern = /((?:\b|(?<=_))(?:proxy-)?authorization[ \t]*[:=][ \t]*)[\w-]+[ \t]+[^\r\n]+/gi;
const authSchemePattern = /((?:\b|(?<=_))(?:proxy-)?authorization[ \t]*[:=][ \t]*)[\w-]+[ \t]+(?=\S)/gi;
const cookieHeaderCredentialPattern = /((?:\b|(?<=_))cookie[ \t]*:[ \t]*)[^ \t\r\n][^\r\n]*/gi;
const credentialAssignment = /(?:\b|(?<=_))(?:password|secret|(?:access[-_]?)?token|(?:proxy-)?authorization|api[-_]?key|cookie)[ \t]*[:=][ \t]*/gi;
// A flag name can have parts before the credential word. "--no-" and "--skip-" flags take no value.
const credentialFlag = /(?:--(?!(?:no|skip)-)|-)(?:[a-z0-9]+[-_.])*(?:(?:access[-_]?)?token|password|secret|authorization|api[-_]?key|cookie)/;
// In a shell command or a sentence the flag can follow an opening quote or bracket, and its name can end with a quote.
const flagCredentialPattern = new RegExp(String.raw`(?:^|(?<=[\s"'\x60([{]))${credentialFlag.source}(?:\\*["'])?([ \t]+)(?=\S)`, "gi");
const standaloneCredentialFlag = new RegExp(`^${credentialFlag.source}$`, "i");
const jsonEscapes: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const fullyRedactedValue = /^(?:\s*\[REDACTED\])+$/;
const skCredentialPattern = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const MAX_DISPLAY_SPANS = 65_536;

// The line rules below add to the patterns above. Both read the original text, and every place either one finds is hidden.
const lineNames = String.raw`(?:password|passwd|passphrase|credentials|secret(?:[-_ ]?key)?|(?:private|access|api)[-_ ]?key|token|authorization|cookie)`;
const runSecretNames = new RegExp(lineNames, "i");
const lineFlagNames = lineNames.replaceAll("[-_ ]", "[-_]");
const lineAssignment = new RegExp(String.raw`(?:\b|(?<=_))[a-z0-9]*${lineNames}[ \t]*[:=][ \t]*`, "gi");
const lineFlag = new RegExp(String.raw`(?:--(?!(?:no|skip)-)|-(?!-))[a-z0-9._-]*${lineFlagNames}`);
const lineFlagValue = new RegExp(String.raw`(?:^|(?<=[\s"'\x60([{]))${lineFlag.source}(?:\\*["'])?([ \t]+)(?=\S)`, "gi");
const standaloneLineFlag = new RegExp(`^${lineFlag.source}$`, "i");
const lineHeader = /(?:authorization|cookie)[ \t]*[:=][ \t]*(?=\S)/gi;
const lineAuthScheme = /((?:\b|(?<=_))[a-z0-9]*authorization[ \t]*[:=][ \t]*)[\w-]+[ \t]+(?=\S)/gi;
const quotedName = new RegExp(String.raw`${lineNames}\\*["'][ \t]*:`, "i");
const opensDeeperLines = new RegExp(`(?:^|[{[]|${quotedName.source})$`, "i");
// A value that is not a port is a password up to the last @ of the address, because it can contain an @ or a / itself.
const addressPassword = /((?<=[a-z0-9+.-]):\/\/(?!\[)[^:/\s?#"<>]*:)(?!\d*\/|\d+[?#<>])(?:(?!:\/\/)[^\s"])+(?=@)/gi;
const keyMarker = /-----(BEGIN|END) ([^\r\n-]*)-----/g;
const privateKeyLabel = /PRIVATE KEY(?: BLOCK)?$/;
// A log can repeat a key with its line breaks, slashes, plus and equals signs written as JSON escapes.
const keyLineBreak = /\r\n?|\n|\\(?:[nr]|u000[aAdD])/;
const keyLine = new RegExp(String.raw`([^\r\n]*?)(?:${keyLineBreak.source}|$)`, "g");
const keyCharacter = String.raw`(?:[a-z0-9+/=]|\\{1,7}(?:/|u00(?:2[bf]|3d)))`;
const longKeyData = new RegExp(`${keyCharacter}{40,}`, "i");
const shortKeyData = new RegExp(String.raw`^["'\x60\\]*${keyCharacter}+(?:["'\x60\\].*|[,;)\]}]*)$`, "i");

function matchingValues(environment: NodeJS.ProcessEnv, names: RegExp, explicit: readonly string[]): string[] {
  const values = Object.entries(environment).filter(([key, value]) => names.test(key) && Boolean(value)).map(([, value]) => value as string);
  return [...new Set([...explicit, ...values])].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
}

export function collectSecrets(environment: NodeJS.ProcessEnv, explicit: readonly string[] = []): string[] {
  return matchingValues(environment, keyPattern, explicit);
}

/** Environment values under any credential name of the line rules, to hide in test output, gate logs and gate displays. */
export function collectRunSecrets(environment: NodeJS.ProcessEnv): string[] {
  return matchingValues(environment, runSecretNames, []);
}

export function redactText(input: string, secrets: readonly string[]): string {
  let output = input;
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) output = output.split(secret).join("[REDACTED]");
  output = output.replace(textCredentialPattern, "$1 [REDACTED]");
  output = output.replace(skCredentialPattern, "[REDACTED]");
  return output;
}

interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly prefixSpace: boolean;
}

function* credentialValueSpans(
  input: string,
  marker: RegExp,
  prefixSpace: boolean,
  argvEnds?: readonly number[],
): Generator<RedactionSpan> {
  const word = /\S+/y;
  const line = /[^\r\n]*/y;
  let argIndex = 0;
  let wordEnd = 0;
  let lastQuoteOrBackslash = -1;
  let lineEnd = 0;
  let previous: RedactionSpan | undefined;
  for (const match of input.matchAll(marker)) {
    const valueStart = match.index + match[0].length;
    if (valueStart === input.length) break;
    const start = prefixSpace ? valueStart - match[1].length : valueStart;
    if (valueStart >= wordEnd) {
      word.lastIndex = valueStart;
      wordEnd = valueStart + (word.exec(input)?.[0].length ?? 0);
      lastQuoteOrBackslash = -1;
      // Overlapping markers share this scan. The last position also describes every suffix of the run.
      for (let index = wordEnd - 1; index >= valueStart; index -= 1) {
        const character = input[index];
        if (character === '"' || character === "'" || character === "\\") {
          lastQuoteOrBackslash = index;
          break;
        }
      }
    }
    let end = wordEnd;
    if (lastQuoteOrBackslash >= valueStart) {
      // Multiline quoted values in published text are unsupported (REV-9).
      // Explicit secrets are still masked wherever they occur.
      if (argvEnds) {
        while (argvEnds[argIndex] <= valueStart) argIndex += 1;
        end = argvEnds[argIndex];
      } else {
        if (valueStart >= lineEnd) {
          line.lastIndex = valueStart;
          lineEnd = valueStart + (line.exec(input)?.[0].length ?? 0);
        }
        end = lineEnd;
      }
    }
    if (end <= start) continue;
    if (previous && start < previous.end) {
      if (end > previous.end) previous = { ...previous, end };
    } else {
      if (previous) yield previous;
      previous = { start, end, prefixSpace };
    }
  }
  if (previous) yield previous;
}

function* displaySpanCandidates(
  input: string,
  secrets: readonly string[],
  argvEnds?: readonly number[],
): Generator<RedactionSpan> {
  for (const match of input.matchAll(displayCredentialPattern)) {
    const start = match.index + match[0].length;
    yield { start, end: start + match[1].length, prefixSpace: true };
  }
  yield* credentialValueSpans(input, credentialAssignment, false, argvEnds);
  yield* credentialValueSpans(input, flagCredentialPattern, true, argvEnds);
  if (argvEnds) {
    yield* authSchemeSpans(input, authSchemePattern, argvEnds);
  } else {
    for (const pattern of [authHeaderCredentialPattern, cookieHeaderCredentialPattern]) {
      for (const match of input.matchAll(pattern)) {
        yield { start: match.index + match[1].length, end: match.index + match[0].length, prefixSpace: false };
      }
    }
  }
  for (const match of input.matchAll(skCredentialPattern)) {
    yield { start: match.index, end: match.index + match[0].length, prefixSpace: false };
  }
  for (const secret of explicitSecrets(secrets)) yield* secretSpans(input, secret);
}

function explicitSecrets(secrets: readonly string[]): string[] {
  return [...new Set(Array.isArray(secrets) ? secrets : [])].filter((s): s is string => typeof s === "string" && s.length > 0);
}

function* secretSpans(input: string, secret: string): Generator<RedactionSpan> {
  let start = input.indexOf(secret);
  while (start !== -1) {
    let end = start + secret.length;
    let next = input.indexOf(secret, start + 1);
    // Merge successive overlaps before allocating a span for this run.
    while (next !== -1 && next < end) {
      end = next + secret.length;
      next = input.indexOf(secret, next + 1);
    }
    yield { start, end, prefixSpace: false };
    start = next;
  }
}

function* authSchemeSpans(input: string, pattern: RegExp, argvEnds: readonly number[]): Generator<RedactionSpan> {
  let argIndex = 0;
  for (const match of input.matchAll(pattern)) {
    const valueStart = match.index + match[0].length;
    // For argv, finish the header at the end of the argument carrying the value.
    while (argvEnds[argIndex] <= valueStart) argIndex += 1;
    yield { start: match.index + match[1].length, end: argvEnds[argIndex], prefixSpace: false };
  }
}

/** The credential forms that are hidden line by line, and the known values that a log repeats with JSON escapes. */
function* lineSpanCandidates(input: string, secrets: readonly string[], argvEnds?: readonly number[]): Generator<RedactionSpan> {
  yield* quotedNameSpans(input);
  yield* credentialValueSpans(input, lineAssignment, false, argvEnds);
  yield* credentialValueSpans(input, lineFlagValue, true, argvEnds);
  if (argvEnds) {
    yield* authSchemeSpans(input, lineAuthScheme, argvEnds);
  } else {
    for (const line of input.matchAll(/[^\r\n]+/g)) {
      const header = line[0].matchAll(lineHeader).next().value;
      if (header) yield { start: line.index + header.index + header[0].length, end: line.index + line[0].length, prefixSpace: false };
    }
  }
  for (const match of input.matchAll(addressPassword)) {
    yield { start: match.index + match[1].length, end: match.index + match[0].length, prefixSpace: false };
  }
  yield* privateKeySpans(input, argvEnds);
  yield* escapedSecretSpans(input, explicitSecrets(secrets));
}

/**
 * A credential name that ends in a quote and a colon hides the rest of its line. When the value starts on the next line,
 * the lines that are indented deeper are hidden too. Only the indentation is compared.
 */
function* quotedNameSpans(input: string): Generator<RedactionSpan> {
  let deeper: { indent: number; start: number; end: number } | undefined;
  for (const { index, 1: indent, 2: content } of input.matchAll(/([ \t]*)([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const contentStart = index + indent.length;
    const end = contentStart + content.length;
    if (deeper) {
      if (!content) continue;
      if (indent.length > deeper.indent) {
        deeper.end = end;
        continue;
      }
      if (deeper.end > deeper.start) yield { ...deeper, prefixSpace: false };
      deeper = undefined;
    }
    const name = quotedName.exec(content);
    if (!name) continue;
    const value = content.slice(name.index + name[0].length);
    const start = end - value.trimStart().length;
    if (opensDeeperLines.test(value.trim())) deeper = { indent: indent.length, start, end };
    else yield { start, end, prefixSpace: false };
  }
  if (deeper && deeper.end > deeper.start) yield { ...deeper, prefixSpace: false };
}

/** A private key is one value, from its first marker to a last one with any label. Without the last one, only lines that look like key data are hidden. */
function* privateKeySpans(input: string, argvEnds?: readonly number[]): Generator<RedactionSpan> {
  const markers = [...input.matchAll(keyMarker)];
  // The end of an argument ends a line. A marker can still go over several arguments.
  const lines = argvEnds?.map((end, index) => input.slice(index && argvEnds[index - 1] + 1, end)).join("\n") ?? input;
  const wordsOf = (text: string) => text.split(/\s+/).filter(word => /[a-z0-9]/i.test(word));
  let open = 0;
  let from = 0;
  let firstLine: string[] = [];
  for (const [index, marker] of markers.entries()) {
    const begins = marker[1] === "BEGIN";
    const next = markers[index + 1];
    const before = lines.slice(from, marker.index).split(keyLineBreak).at(-1);
    from = marker.index + marker[0].length;
    const first = begins ? marker : markers[index - 1];
    if (privateKeyLabel.test(marker[2]) || (first?.[1] === "BEGIN" && privateKeyLabel.test(first[2]))) open = Math.max(0, open + (begins ? 1 : -1));
    else if (begins) continue;
    if (!open) continue;
    if (begins) firstLine = wordsOf(`${before}x`);
    if (begins && next?.[1] === "END") from = next.index + next[0].length;
    let afterData = false;
    let span = begins ? { start: marker.index, end: from, prefixSpace: false } : undefined;
    for (const { index: offset, 1: text } of lines.slice(from, next?.index).matchAll(keyLine)) {
      const words = wordsOf(text);
      if (!words.length) continue;
      const data = longKeyData.exec(text);
      // The last line of a key can be short. It directly follows key data, behind nothing or behind a prefix like the one of the first line.
      const [prefix, last] = [firstLine.at(-1)!, words.at(-1)!];
      const short = afterData && (words.length === 1 || words.length === firstLine.length)
        && [0, prefix.length - 1, last.lastIndexOf(prefix.at(-2)!) + 1].some(cut => shortKeyData.test(last.slice(cut)));
      afterData = Boolean(data);
      if (!data && !short && span) yield span;
      span = data || short ? { start: span?.start ?? from + offset + data!.index, end: from + offset + text.length, prefixSpace: false } : undefined;
    }
    if (span) yield span;
  }
}

/** Resolve JSON escapes up to twice, for JSON inside JSON, and map each found value back to its place in the original. */
function* escapedSecretSpans(input: string, secrets: readonly string[]): Generator<RedactionSpan> {
  let text = input;
  let places: Uint32Array | undefined;
  for (let level = 0; level < 2 && secrets.length && text.includes("\\"); level += 1) {
    const decoded: string[] = [];
    const next = new Uint32Array(text.length + 1);
    let length = 0;
    let cursor = 0;
    const copyUntil = (end: number) => {
      decoded.push(text.slice(cursor, end));
      for (; cursor < end; cursor += 1) next[length++] = places ? places[cursor] : cursor;
    };
    for (const match of text.matchAll(/\\(?:u([\da-f]{4})|([^\r\n]))/gi)) {
      copyUntil(match.index);
      decoded.push(match[1] ? String.fromCharCode(Number.parseInt(match[1], 16)) : jsonEscapes[match[2]] ?? match[2]);
      next[length++] = places ? places[cursor] : cursor;
      cursor += match[0].length;
    }
    copyUntil(text.length);
    next[length] = input.length;
    text = decoded.join("");
    places = next;
    for (const secret of secrets) {
      // A place without an escape has the length of the value, and the search for plain values has found it already.
      for (const span of secretSpans(text, secret)) if (next[span.end] - next[span.start] !== span.end - span.start) yield { ...span, start: next[span.start], end: next[span.end] };
    }
  }
}

/** Collect the spans to mask, or nothing when the patterns or the line rules find more than the limit. */
function boundedSpans(input: string, secrets: readonly string[], argvEnds?: readonly number[]): RedactionSpan[] | undefined {
  const spans: RedactionSpan[] = [];
  for (const candidates of [displaySpanCandidates, lineSpanCandidates]) {
    const limit = spans.length + MAX_DISPLAY_SPANS;
    for (const span of candidates(input, secrets, argvEnds)) {
      // Fail closed before sparse matches can build a large array or expand the output.
      if (spans.length === limit) return undefined;
      spans.push(span);
    }
  }
  return spans;
}

function displaySpans(input: string, secrets: readonly string[], argvEnds?: readonly number[]): RedactionSpan[] {
  return boundedSpans(input, secrets, argvEnds) ?? [{ start: 0, end: input.length, prefixSpace: false }];
}

function maskSpans(input: string, spans: RedactionSpan[]): string {
  if (spans.length === 0) return input;
  spans.sort((a, b) => a.start - b.start || Number(b.prefixSpace) - Number(a.prefixSpace));
  const merged: RedactionSpan[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start < prev.end) {
      if (span.end > prev.end) {
        merged[merged.length - 1] = { start: prev.start, end: span.end, prefixSpace: prev.prefixSpace };
      }
    } else {
      merged.push(span);
    }
  }

  let output = "";
  let cursor = 0;
  for (const span of merged) {
    output += input.slice(cursor, span.start) + (span.prefixSpace ? " [REDACTED]" : "[REDACTED]");
    cursor = span.end;
  }
  return output + input.slice(cursor);
}

/** Redact display text in one overlap-safe pass. Text with too many places to mask is masked whole. */
export function redactDisplayText(input: string): string;
export function redactDisplayText(input: string, secrets?: readonly string[]): string;
export function redactDisplayText(input: string, secrets: readonly string[] = []): string {
  return maskSpans(input, displaySpans(input, secrets));
}

/** Redact a retained log by the rules of display text. A log with too many places to mask has no usable result. */
export function redactRetainedLog(input: string, secrets: readonly string[] = []): string | undefined {
  const spans = boundedSpans(input, secrets);
  return spans && maskSpans(input, spans);
}

/** Display literal argv with the same credential patterns and explicit secrets as text, including across argument boundaries. */
export function redactArgv(argv: readonly string[]): string[];
export function redactArgv(argv: readonly string[], secrets?: readonly string[]): string[];
export function redactArgv(argv: readonly string[], secrets: readonly string[] = []): string[] {
  const joined = argv.join(" ");
  let offset = 0;
  const ends = argv.map(part => {
    const end = offset + part.length;
    offset = end + 1;
    return end;
  });
  const spans = displaySpans(joined, secrets, ends);
  const argumentsForDisplay = argv.map((part, index) => {
    const localSpans = displaySpans(part, secrets);
    // Literal argv gives the value an end even when it contains spaces or quotes.
    for (const pattern of [credentialAssignment, lineAssignment]) {
      const assignment = part.matchAll(pattern).next().value;
      const start = assignment ? assignment.index + assignment[0].length : part.length;
      if (start < part.length) {
        localSpans.push({ start, end: part.length, prefixSpace: false });
      } else if (assignment && argv[index + 1]?.length) {
        spans.push({ start: ends[index] + 1, end: ends[index + 1], prefixSpace: false });
      }
    }
    // What an argument hides on its own stays hidden in the command.
    for (const { start, end, prefixSpace } of localSpans) spans.push({ start: ends[index] - part.length + start, end: ends[index] - part.length + end, prefixSpace });
    return maskSpans(part, localSpans);
  });
  let boundaryMasked = false;
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (![standaloneCredentialFlag, standaloneLineFlag].some(flag => flag.test(argv[i])) || argv[i + 1].length === 0) continue;
    const pair = `${argv[i]} ${argv[i + 1]}`;
    // The text form of the pair can hide more than the command form, so both have to hide the whole argument.
    const [textHidden, commandHidden] = [undefined, [argv[i].length, pair.length]].map(pairEnds => {
      const redacted = maskSpans(pair, displaySpans(pair, secrets, pairEnds));
      return redacted.startsWith(argv[i]) && fullyRedactedValue.test(redacted.slice(argv[i].length));
    });
    if (!textHidden || !commandHidden) spans.push({ start: ends[i], end: ends[i + 1], prefixSpace: true });
    if (!textHidden) boundaryMasked = true;
  }
  const line = maskSpans(joined, spans);
  return !boundaryMasked && argumentsForDisplay.join(" ") === line ? argumentsForDisplay : [line];
}

/** Redact JSON values and keys without corrupting JSON syntax. Exact scalar credentials become redaction strings. */
export function redactJson<T>(input: T, secrets: readonly string[]): T {
  return redactValue(input, secrets, false);
}

/** Redact text in a structured record, keeping its field names and scalar types. */
export function redactStructuredValues<T>(input: T, secrets: readonly string[]): T {
  return redactValue(input, secrets, true);
}

function redactValue<T>(input: T, secrets: readonly string[], structured: boolean): T {
  if (!structured && (input === null || typeof input === "number" || typeof input === "boolean") && secrets.includes(String(input))) return "[REDACTED]" as T;
  if (typeof input === "string") return redactText(input, secrets) as T;
  if (Array.isArray(input)) return input.map(value => redactValue(value, secrets, structured)) as T;
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, value]) => [structured ? key : redactText(key, secrets), redactValue(value, secrets, structured)])) as T;
  return input;
}

/** The terminal outcomes a harness may report. Panel-only outcomes are decided by the coordinator. */
const HARNESS_TERMINALS: ReadonlySet<string> = new Set<HarnessOutput["terminal"]>(["completed", "failed", "canceled", "quota_exhausted", "timed_out", "malformed"]);
const EVENT_TYPES: ReadonlySet<string> = new Set<NormalizedRunEvent["type"]>(["started", "message", "tool_started", "tool_finished", "usage", "warning", "error", "completed", "canceled"]);
type IdentitySource = "paths" | "scopes" | "receiptIds" | "artifactDigests" | "reference";
type ReferenceKind = "code" | "source";
type FieldPolicy =
  | "text" | "freeform" | "locatorText" | "slotId"
  | { enum: (value: unknown) => boolean }
  | { identity: IdentitySource }
  | { list: FieldPolicy; emptyIfMissing?: true }
  | { fields: FieldPolicies; reference?: ReferenceKind; freeformExtras?: true };
type FieldPolicies = Readonly<Record<string, FieldPolicy>>;

function allowed(values: ReadonlySet<string>): FieldPolicy {
  return { enum: value => typeof value === "string" && values.has(value) };
}

const sourcePolicy = {
  reference: "source",
  fields: { sourceId: { identity: "reference" }, anchor: { identity: "reference" }, excerpt: "locatorText" },
} satisfies FieldPolicy;
const codePolicy = {
  reference: "code",
  fields: { commit: { identity: "reference" }, path: { identity: "reference" }, symbol: "locatorText" },
} satisfies FieldPolicy;

// Unlisted fields in a typed record are text. Only telemetry allows free-form keys.
const HARNESS_FIELDS = {
  terminal: allowed(HARNESS_TERMINALS),
  requirements: { emptyIfMissing: true, list: { fields: {
    id: "slotId",
    dependencies: { list: "slotId" },
    sources: { list: sourcePolicy },
    category: allowed(new Set<HarnessOutput["requirements"][number]["category"]>(["behavior", "architecture", "compatibility", "test", "migration", "documentation", "non_goal", "other"])),
    classification: allowed(new Set<HarnessOutput["requirements"][number]["classification"]>(["mandatory", "advisory"])),
  } } },
  assessments: { emptyIfMissing: true, list: { fields: {
    requirementId: "slotId",
    evidenceIds: { list: "slotId" },
    waiverReference: sourcePolicy,
    status: allowed(new Set<HarnessOutput["assessments"][number]["status"]>(["implemented", "partial", "missing", "unverified", "not_applicable"])),
  } } },
  evidence: { emptyIfMissing: true, list: { fields: {
    id: "slotId",
    kind: allowed(new Set<HarnessOutput["evidence"][number]["kind"]>(["source", "code", "diff", "test", "artifact"])),
    source: sourcePolicy,
    code: codePolicy,
    receiptId: { identity: "receiptIds" },
    artifactDigest: { identity: "artifactDigests" },
  } } },
  findings: { emptyIfMissing: true, list: { fields: {
    fingerprint: "slotId",
    anchor: codePolicy,
    evidenceIds: { list: "slotId" },
    requirementIds: { list: "slotId" },
    severity: allowed(new Set<HarnessOutput["findings"][number]["severity"]>(["critical", "high", "medium", "low", "info"])),
    basis: allowed(new Set<HarnessOutput["findings"][number]["basis"]>(["reproduced", "inferred"])),
    lifecycle: allowed(new Set<HarnessOutput["findings"][number]["lifecycle"]>(["new", "still_valid", "resolved", "superseded", "needs_revalidation"])),
  } } },
  inspectedPaths: { emptyIfMissing: true, list: { identity: "paths" } },
  uninspected: { emptyIfMissing: true, list: { fields: { scope: { identity: "scopes" } } } },
  events: { emptyIfMissing: true, list: { freeformExtras: true, fields: {
    sequence: { enum: value => typeof value === "number" },
    type: allowed(EVENT_TYPES),
    at: "freeform",
    data: "freeform",
  } } },
  transcript: "text",
  error: "text",
} satisfies Record<keyof HarnessOutput, FieldPolicy>;

export function isHarnessTerminal(value: unknown): value is HarnessOutput["terminal"] {
  return typeof value === "string" && HARNESS_TERMINALS.has(value);
}

function changesUnderRedaction(value: unknown, secrets: readonly string[]): value is string {
  return typeof value === "string" && redactText(value, secrets) !== value;
}

export type SlotIdDigest = (rawId: string) => string;

/** Share one digest across the run's slots. Only the digest can leave this closure. */
export function createSlotIdDigest(): SlotIdDigest {
  let key: KeyObject | undefined;
  return rawId => {
    key ??= generateKeySync("hmac", { length: 256 });
    return createHmac("sha256", key).update(JSON.stringify(rawId)).digest("hex");
  };
}

const REDACTED_ID_PREFIX = "[REDACTED]~";

function maskedId(value: string, digest: SlotIdDigest): string {
  return REDACTED_ID_PREFIX + digest(value);
}

/** An absolute placeholder cannot name a repository-relative path. */
function maskedPath(value: string, digest: SlotIdDigest): string {
  return `/${maskedId(value, digest)}`;
}

/** The same raw ID must resolve identically even in a slot that only references it. */
function redactId(value: unknown, secrets: readonly string[], slotIdDigest: SlotIdDigest): unknown {
  if (typeof value !== "string") return redactJson(value, secrets);
  // Reserve the encoded namespace so raw IDs cannot impersonate a redacted ID in another slot.
  if (!value.startsWith(REDACTED_ID_PREFIX) && !changesUnderRedaction(value, secrets)) return value;
  return maskedId(value, slotIdDigest);
}

/** Keep a verified line anchor that covers the passage, or locate the first literal occurrence. */
function excerptLineAnchor(content: string | undefined, excerpt: string, verifiedAnchor?: string): string | undefined {
  if (content === undefined) return undefined;
  const index = content.indexOf(excerpt);
  if (index < 0) return undefined;
  if (verifiedAnchor) {
    const [first, last = first] = verifiedAnchor.slice(1).split(/-L?/).map(Number);
    const lines = content.split("\n");
    if (first > 0 && last >= first && last <= lines.length) {
      // Preserve the original line endings, including a newline at the end of the cited range.
      const passage = lines.slice(first - 1, last).join("\n") + (last < lines.length ? "\n" : "");
      if (passage.includes(excerpt)) return verifiedAnchor;
    }
  }
  const first = content.slice(0, index).split("\n").length;
  const last = first + excerpt.slice(0, -1).split("\n").length - 1;
  return first === last ? `L${first}` : `L${first}-L${last}`;
}

function anchorKey(anchor: CodeAnchor): string {
  return JSON.stringify([anchor.commit, anchor.path, anchor.startLine, anchor.endLine, anchor.symbol]);
}

/** Capture the anchors and inspected paths verified by the run's own source-control checks. */
export async function verifyHarnessReferences(
  output: HarnessOutput, secrets: readonly string[],
  checks: { anchor: (anchor: CodeAnchor) => Promise<boolean>; path: (path: string) => Promise<boolean> },
  signal?: AbortSignal,
): Promise<Pick<KnownHarnessReferences, "codeAnchor" | "paths">> {
  const paths = new Set<string>();
  const checked = async <T>(check: (value: T) => Promise<boolean>, value: T) => {
    if (signal?.aborted) return false;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
      if (!signal) return await check(value);
      const canceled = new Promise<false>(resolve => {
        listener = addAbortListener(signal, () => resolve(false));
      });
      return await Promise.race([canceled, check(value)]) && !signal.aborted;
    } catch {
      return false;
    } finally {
      listener?.[Symbol.dispose]();
    }
  };
  const verified = new Map<string, boolean>();
  for (const anchor of [...output.evidence.map(item => item.code), ...output.findings.map(finding => finding.anchor)]) {
    if (!anchor || changesUnderRedaction(anchor.symbol, secrets)
      || ![anchor.path, anchor.commit].some(value => changesUnderRedaction(value, secrets))) continue;
    const key = anchorKey(anchor);
    if (!verified.has(key)) verified.set(key, await checked(checks.anchor, anchor));
  }
  for (const path of new Set([...output.inspectedPaths, ...output.uninspected.map(item => item.scope)])) {
    if (changesUnderRedaction(path, secrets) && await checked(checks.path, path)) paths.add(path);
  }
  return { codeAnchor: anchor => verified.get(anchorKey(anchor)) === true, paths };
}

/** References independently recorded or verified by the run. */
export interface KnownHarnessReferences {
  paths?: ReadonlySet<string>;
  scopes?: ReadonlySet<string>;
  codeAnchor?: (anchor: CodeAnchor) => boolean;
  source?: (reference: SourceReference) => boolean;
  sourceContent?: (sourceId: string) => string | undefined;
  receiptIds?: ReadonlySet<string>;
  artifactDigests?: ReadonlySet<string>;
}

type ReferenceRecord = Record<string, unknown>;
interface VerifiedReference {
  record: ReferenceRecord;
  identities: Readonly<Partial<Record<string, string>>>;
}

/** Resolve sensitive locator text to a verified location before any identity fields are kept. */
function verifyReference(kind: ReferenceKind, value: ReferenceRecord, secrets: readonly string[], known: KnownHarnessReferences): VerifiedReference | undefined {
  if (kind === "code") {
    // A blob-wide symbol check cannot prove that the cited lines contain the symbol.
    if (typeof value.commit !== "string" || typeof value.path !== "string" || changesUnderRedaction(value.symbol, secrets)) return undefined;
    const anchor = value as unknown as CodeAnchor;
    if (known.codeAnchor?.(anchor)) {
      return { record: value, identities: { commit: anchor.commit, path: anchor.path } };
    }
    return undefined;
  }

  const { sourceId, anchor, excerpt, ...rest } = value;
  const check = known.source;
  if (typeof sourceId !== "string" || typeof anchor !== "string" || (excerpt !== undefined && typeof excerpt !== "string")
    || !check?.({ sourceId, anchor, excerpt })) return undefined;
  const anchorValid = check({ sourceId, anchor });
  if (changesUnderRedaction(excerpt, secrets)) {
    const locator = excerptLineAnchor(known.sourceContent?.(sourceId), excerpt, anchorValid ? anchor : undefined);
    if (!locator || !check({ sourceId, anchor: locator })) return undefined;
    return { record: { ...rest, sourceId, anchor: locator }, identities: { sourceId, anchor: locator } };
  }
  // An excerpt can verify a reference even if its unused anchor is arbitrary text.
  return { record: value, identities: anchorValid ? { sourceId, anchor } : { sourceId } };
}

interface FieldRedactionContext {
  secrets: readonly string[];
  known: KnownHarnessReferences;
  slotIdDigest: SlotIdDigest;
}

/** A spelling produced by redaction is not evidence, even when it occurs literally in the reviewed input. */
function maskRejectedReference(kind: ReferenceKind, raw: ReferenceRecord, redacted: ReferenceRecord, digest: SlotIdDigest): ReferenceRecord {
  if (kind === "source") {
    if (typeof raw.sourceId !== "string" || (raw.sourceId === redacted.sourceId && raw.anchor === redacted.anchor && raw.excerpt === redacted.excerpt)) return redacted;
    // Excerpts can verify independently of the line anchor, so remove the excerpt and invalidate the anchor.
    const { excerpt: _excerpt, ...rest } = redacted;
    return { ...rest, sourceId: maskedId(raw.sourceId, digest), anchor: "[REDACTED]" };
  }
  if (typeof raw.commit !== "string" || typeof raw.path !== "string" || (raw.commit === redacted.commit && raw.path === redacted.path && raw.symbol === redacted.symbol)) return redacted;
  return { ...redacted, commit: maskedId(raw.commit, digest), path: raw.path === redacted.path ? raw.path : maskedPath(raw.path, digest) };
}

function redactField(value: unknown, policy: FieldPolicy, context: FieldRedactionContext, verifiedIdentity?: string): unknown {
  const { secrets, known, slotIdDigest } = context;
  if (policy === "slotId") return redactId(value, secrets, slotIdDigest);
  if (policy === "freeform" || policy === "locatorText") return redactJson(value, secrets);
  if (policy === "text") return redactStructuredValues(value, secrets);
  if ("enum" in policy) return policy.enum(value) ? value : redactJson(value, secrets);
  if ("identity" in policy) {
    const source = policy.identity;
    const keep = typeof value === "string" && (source === "reference" ? value === verifiedIdentity
      : known[source]?.has(value) || (source === "scopes" && known.paths?.has(value)));
    if (keep) return value;
    if (source === "reference" || !changesUnderRedaction(value, secrets)) return redactJson(value, secrets);
    return source === "paths" || source === "scopes" ? maskedPath(value, slotIdDigest) : maskedId(value, slotIdDigest);
  }
  if ("list" in policy) {
    if (Array.isArray(value)) return value.map(item => redactField(item, policy.list, context));
    return policy.emptyIfMissing ? [] : redactJson(value, secrets);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return redactJson(value, secrets);
  const record = value as ReferenceRecord;
  const verified = policy.reference ? verifyReference(policy.reference, record, secrets, known) : undefined;
  const redacted = Object.fromEntries(Object.entries(verified?.record ?? record).map(([key, field]) => {
    const fieldPolicy = Object.hasOwn(policy.fields, key) ? policy.fields[key] : undefined;
    const extra = !fieldPolicy && policy.freeformExtras;
    return [
      extra ? redactText(key, secrets) : key,
      redactField(field, fieldPolicy ?? (extra ? "freeform" : "text"), context, verified?.identities[key]),
    ];
  }));
  return policy.reference && !verified ? maskRejectedReference(policy.reference, record, redacted, slotIdDigest) : redacted;
}

export function redactHarnessEvents(events: readonly NormalizedRunEvent[], secrets: readonly string[]): NormalizedRunEvent[] {
  return redactField(events, HARNESS_FIELDS.events, { secrets, known: {}, slotIdDigest: createSlotIdDigest() }) as NormalizedRunEvent[];
}

/** Redact a validated harness payload and its telemetry before using either in a report. */
export function redactHarnessOutput(
  output: HarnessOutput, secrets: readonly string[], known: KnownHarnessReferences = {}, slotIdDigest = createSlotIdDigest(),
): HarnessOutput {
  const context = { secrets, known, slotIdDigest };
  const fields = Object.keys(HARNESS_FIELDS) as Array<keyof HarnessOutput>;
  return Object.fromEntries(fields
    .filter(key => (key !== "transcript" && key !== "error") || typeof output[key] === "string")
    .map(key => [key, redactField(output[key], HARNESS_FIELDS[key], context)])) as unknown as HarnessOutput;
}
