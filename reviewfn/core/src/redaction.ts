import { createHmac, generateKeySync, type KeyObject } from "node:crypto";
import { addAbortListener } from "node:events";

import type { CodeAnchor, HarnessOutput, NormalizedRunEvent, SourceReference } from "./types.js";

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

function withoutSensitiveSymbol(anchor: CodeAnchor, secrets: readonly string[]): CodeAnchor | undefined {
  if (!changesUnderRedaction(anchor.symbol, secrets)) return anchor;
  if (!anchor.startLine) return undefined;
  const { symbol: _symbol, ...lineAnchor } = anchor;
  return lineAnchor;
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
  const checkAnchor = async (anchor: CodeAnchor) => {
    const key = anchorKey(anchor);
    const valid = verified.get(key) ?? await checked(checks.anchor, anchor);
    verified.set(key, valid);
    return valid;
  };
  for (const anchor of [...output.evidence.map(item => item.code), ...output.findings.map(finding => finding.anchor)]) {
    if (!anchor || ![anchor.path, anchor.commit, anchor.symbol].some(value => changesUnderRedaction(value, secrets))) continue;
    const publishableAnchor = withoutSensitiveSymbol(anchor, secrets);
    if (!publishableAnchor || !await checkAnchor(anchor)) continue;
    if (publishableAnchor !== anchor) await checkAnchor(publishableAnchor);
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
    if (typeof value.commit !== "string" || typeof value.path !== "string") return undefined;
    const anchor = value as unknown as CodeAnchor;
    const publishableAnchor = withoutSensitiveSymbol(anchor, secrets);
    if (publishableAnchor && known.codeAnchor?.(anchor) && (publishableAnchor === anchor || known.codeAnchor(publishableAnchor))) {
      return { record: { ...publishableAnchor }, identities: { commit: anchor.commit, path: anchor.path } };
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
