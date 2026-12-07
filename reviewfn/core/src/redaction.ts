import type { HarnessOutput, NormalizedRunEvent } from "./types.js";

const keyPattern = /(token|secret|password|authorization|api[-_]?key|cookie)/i;
const credentialMarker = /\b(?:Bearer|token)/;
const whitespaceAndValue = /\s+[A-Za-z0-9._~+\/-]{8,}/;
const textCredentialPattern = new RegExp(`(${credentialMarker.source})${whitespaceAndValue.source}`, "gi");
const displayCredentialPattern = new RegExp(`${credentialMarker.source}(?=(${whitespaceAndValue.source}))`, "gi");
const skCredentialPattern = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

export function collectSecrets(environment: NodeJS.ProcessEnv, explicit: readonly string[] = []): string[] {
  const values = Object.entries(environment).filter(([key, value]) => keyPattern.test(key) && Boolean(value)).map(([, value]) => value as string);
  return [...new Set([...explicit, ...values])].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
}

export function redactText(input: string, secrets: readonly string[]): string {
  let output = input;
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) output = output.split(secret).join("[REDACTED]");
  output = output.replace(textCredentialPattern, "$1 [REDACTED]");
  output = output.replace(skCredentialPattern, "[REDACTED]");
  return output;
}

/** Redact the supported credential forms in public display text, including overlapping matches. */
export function redactDisplayText(input: string): string {
  let output = "";
  let cursor = 0;
  // A value can end with another credential marker. Match each marker in the original text
  // without consuming its value so it can still hide the value that follows it.
  for (const match of input.matchAll(displayCredentialPattern)) {
    const [marker, value] = match;
    const valueStart = match.index + marker.length;
    output += input.slice(cursor, valueStart) + " [REDACTED]";
    cursor = valueStart + value.length;
  }
  return (output + input.slice(cursor)).replace(skCredentialPattern, "[REDACTED]");
}

/** Display literal argv with the same credential patterns as text, including across argument boundaries. */
export function redactArgv(argv: readonly string[]): string[] {
  const line = redactDisplayText(argv.join(" "));
  const argumentsForDisplay = argv.map(redactDisplayText);
  return argumentsForDisplay.join(" ") === line ? argumentsForDisplay : [line];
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
const STRUCTURED_ENUMS = {
  requirements: {
    category: new Set<HarnessOutput["requirements"][number]["category"]>(["behavior", "architecture", "compatibility", "test", "migration", "documentation", "non_goal", "other"]),
    classification: new Set<HarnessOutput["requirements"][number]["classification"]>(["mandatory", "advisory"]),
  },
  assessments: { status: new Set<HarnessOutput["assessments"][number]["status"]>(["implemented", "partial", "missing", "unverified", "not_applicable"]) },
  evidence: { kind: new Set<HarnessOutput["evidence"][number]["kind"]>(["source", "code", "diff", "test", "artifact"]) },
  findings: {
    severity: new Set<HarnessOutput["findings"][number]["severity"]>(["critical", "high", "medium", "low", "info"]),
    basis: new Set<HarnessOutput["findings"][number]["basis"]>(["reproduced", "inferred"]),
    lifecycle: new Set<HarnessOutput["findings"][number]["lifecycle"]>(["new", "still_valid", "resolved", "superseded", "needs_revalidation"]),
  },
};

export function isHarnessTerminal(value: unknown): value is HarnessOutput["terminal"] {
  return typeof value === "string" && HARNESS_TERMINALS.has(value);
}

function redactEvent(event: NormalizedRunEvent, secrets: readonly string[]): NormalizedRunEvent {
  // Telemetry has no payload-schema validation. Treat unexpected fields and values as free-form data.
  if (!event || typeof event !== "object" || Array.isArray(event)) return redactJson(event, secrets);
  const fields = Object.entries(event).map(([key, value]) => {
    if (key === "sequence" && typeof value === "number" || key === "type" && typeof value === "string" && EVENT_TYPES.has(value)) return [key, value];
    const field = key === "sequence" || key === "type" || key === "at" || key === "data" ? key : redactText(key, secrets);
    return [field, redactJson(value, secrets)];
  });
  return Object.fromEntries(fields) as unknown as NormalizedRunEvent;
}

export function redactHarnessEvents(events: readonly NormalizedRunEvent[], secrets: readonly string[]): NormalizedRunEvent[] {
  return Array.isArray(events) ? events.map(event => redactEvent(event, secrets)) : [];
}

type FieldRedactor = (value: unknown, record: Record<string, unknown>) => unknown;

function redactRecord<T>(item: T, secrets: readonly string[], enums: Readonly<Record<string, ReadonlySet<string>>> = {}, fields: Readonly<Record<string, FieldRedactor>> = {}): T {
  if (!item || typeof item !== "object" || Array.isArray(item)) return redactJson(item, secrets);
  return Object.fromEntries(Object.entries(item).map(([key, value]) => {
    if (Object.hasOwn(fields, key)) return [key, fields[key](value, item as Record<string, unknown>)];
    const allowed = Object.hasOwn(enums, key) ? enums[key] : undefined;
    if (!allowed) return [key, redactStructuredValues(value, secrets)];
    return [key, typeof value === "string" && allowed.has(value) ? value : redactJson(value, secrets)];
  })) as T;
}

function redactRecords<T>(items: readonly T[], secrets: readonly string[], enums?: Readonly<Record<string, ReadonlySet<string>>>, fields?: Readonly<Record<string, FieldRedactor>>): T[] {
  if (!Array.isArray(items)) return [];
  return items.map((item: T) => redactRecord(item, secrets, enums, fields));
}

/** References independently recorded by the run. Never populate these from the slot payload. */
export interface KnownHarnessReferences {
  paths?: ReadonlySet<string>;
  commits?: ReadonlySet<string>;
  sourceIds?: ReadonlySet<string>;
  sourceAnchor?: (sourceId: string, anchor: string) => boolean;
  receiptIds?: ReadonlySet<string>;
  artifactDigests?: ReadonlySet<string>;
}

/** Redact a validated harness payload and its telemetry before using either in a report. */
export function redactHarnessOutput(output: HarnessOutput, secrets: readonly string[], known: KnownHarnessReferences = {}): HarnessOutput {
  const reference = (values?: ReadonlySet<string>) => <T>(value: T): T =>
    typeof value === "string" && values?.has(value) ? value : redactJson(value, secrets);
  const path = reference(known.paths);
  const code = (value: unknown) => redactRecord(value, secrets, undefined, { path, commit: reference(known.commits) });
  const source = (value: unknown) => redactRecord(value, secrets, undefined, {
    sourceId: reference(known.sourceIds),
    anchor: (anchor, { sourceId }) => typeof sourceId === "string" && typeof anchor === "string" && known.sourceAnchor?.(sourceId, anchor)
      ? anchor : redactJson(anchor, secrets),
  });
  return {
    terminal: isHarnessTerminal(output.terminal) ? output.terminal : redactJson(output.terminal, secrets),
    requirements: redactRecords(output.requirements, secrets, STRUCTURED_ENUMS.requirements, {
      sources: value => Array.isArray(value) ? value.map(source) : redactJson(value, secrets),
    }),
    assessments: redactRecords(output.assessments, secrets, STRUCTURED_ENUMS.assessments, { waiverReference: source }),
    evidence: redactRecords(output.evidence, secrets, STRUCTURED_ENUMS.evidence, {
      source, code, receiptId: reference(known.receiptIds), artifactDigest: reference(known.artifactDigests),
    }),
    findings: redactRecords(output.findings, secrets, STRUCTURED_ENUMS.findings, { anchor: code }),
    inspectedPaths: Array.isArray(output.inspectedPaths) ? output.inspectedPaths.map(path) : [],
    uninspected: redactRecords(output.uninspected, secrets, undefined, { scope: path }),
    events: redactHarnessEvents(output.events, secrets),
    ...(typeof output.transcript === "string" ? { transcript: redactText(output.transcript, secrets) } : {}),
    ...(typeof output.error === "string" ? { error: redactText(output.error, secrets) } : {}),
  };
}
