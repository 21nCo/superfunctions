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

/** Redact a validated harness payload and its telemetry before using either in a report. */
export function redactHarnessOutput(output: HarnessOutput, secrets: readonly string[]): HarnessOutput {
  return {
    terminal: isHarnessTerminal(output.terminal) ? output.terminal : redactJson(output.terminal, secrets),
    requirements: output.requirements.map(({ category, classification, ...fields }) => ({ ...redactStructuredValues(fields, secrets), category, classification })),
    assessments: output.assessments.map(({ status, ...fields }) => ({ ...redactStructuredValues(fields, secrets), status })),
    evidence: output.evidence.map(({ kind, ...fields }) => ({ ...redactStructuredValues(fields, secrets), kind })),
    findings: output.findings.map(({ severity, basis, lifecycle, ...fields }) => ({ ...redactStructuredValues(fields, secrets), severity, basis, lifecycle })),
    inspectedPaths: redactStructuredValues(output.inspectedPaths, secrets),
    uninspected: redactStructuredValues(output.uninspected, secrets),
    events: Array.isArray(output.events) ? output.events.map(event => redactEvent(event, secrets)) : [],
    ...(typeof output.transcript === "string" ? { transcript: redactText(output.transcript, secrets) } : {}),
    ...(typeof output.error === "string" ? { error: redactText(output.error, secrets) } : {}),
  };
}
