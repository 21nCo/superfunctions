import { isDeepStrictEqual } from "node:util";

import { digestJson, sha256 } from "../canonical.js";
import type { ArtifactStore, ChangeSnapshot, ContextManifest, HarnessOutput, ReviewReport } from "../types.js";
import type { SlotRun } from "./types.js";

/** The sources a slot's output cites that the context does not have. Report assembly lists them in one uninspected entry. */
export function unknownSources(output: Pick<HarnessOutput, "requirements" | "evidence">, context: Pick<ContextManifest, "sources">): string[] {
  const known = new Set(context.sources.map(source => source.id));
  const cited = [
    ...output.requirements.flatMap(requirement => requirement.sources.map(source => source.sourceId)),
    ...output.evidence.flatMap(evidence => evidence.source ? [evidence.source.sourceId] : []),
  ];
  return [...new Set(cited)].filter(sourceId => !known.has(sourceId));
}

/** What a requirements artifact must belong to: one panel run, its change and context, and the run of its requirements slot. */
export interface RequirementsArtifactContext {
  readonly panelRunId: string;
  readonly change: ChangeSnapshot;
  readonly contextManifest: Pick<ContextManifest, "digest" | "sources">;
  readonly slotRun: SlotRun;
}

/** Names the stored requirements report of one completed requirements slot run. It is a claim until it is checked. */
export interface RequirementsArtifactBinding {
  readonly kind: "requirements-artifact";
  readonly slotId: string;
  readonly panelRunId: string;
  readonly changeDigest: string;
  /** Digest of the slot's stored output, which names the attempt: attempts of one panel run share its run ID. */
  readonly slotOutputDigest: string;
  readonly artifactId: string;
  readonly digest: string;
}

export type RequirementsBindingFailure =
  | "slot-not-completed"
  | "slot-output-missing"
  | "binding-mismatch"
  /** The store has no such report or slot output, or could not read it. Every other failure is a contradiction in what was read. */
  | "unavailable"
  | "digest-mismatch"
  | "invalid-report"
  /** The report or the slot output does not name its attempt, so nothing ties one to the other. */
  | "attempt-missing"
  | "report-mismatch";

export type RequirementsBindingResult =
  | { readonly status: "bound"; readonly binding: RequirementsArtifactBinding; readonly report: ReviewReport }
  | { readonly status: "failed"; readonly reason: RequirementsBindingFailure };

/** The requirements report's own run ID: the panel run plus the slot, the harness version and the prompt it ran with. */
export function requirementsRunId(input: { panelRunId: string; slotId: string; harnessVersion: string; promptDigest: string }): string {
  return digestJson({ kind: "reviewfn-panel-requirements", ...input });
}

const failed = (reason: RequirementsBindingFailure): RequirementsBindingResult => ({ status: "failed", reason });

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The binding a report stored as `artifact` must have in `context`, or why the slot run cannot have one. The store chooses
 * its IDs, so an ID only says where to read: the digest and the report's contents prove what is there.
 */
function expectedBinding({ panelRunId, change, slotRun }: RequirementsArtifactContext, artifact: { readonly id: string; readonly digest: string }): RequirementsArtifactBinding | RequirementsBindingFailure {
  if (slotRun.terminal !== "completed" && slotRun.terminal !== "collapsed") return "slot-not-completed";
  if (slotRun.outputArtifact === undefined || slotRun.outputDigest === undefined) return "slot-output-missing";
  return {
    kind: "requirements-artifact", slotId: slotRun.slotId, panelRunId, changeDigest: digestJson(change),
    slotOutputDigest: slotRun.outputDigest, artifactId: artifact.id, digest: artifact.digest,
  };
}

type ReadResult = { readonly value: Record<string, unknown> } | { readonly failure: "unavailable" | "digest-mismatch" | "invalid-report" };

/** Read a stored JSON object back and confirm its bytes are the ones `digest` names. */
async function readStored(id: string, digest: string, artifacts: Pick<ArtifactStore, "get">): Promise<ReadResult> {
  let bytes: Uint8Array | undefined;
  try { bytes = await artifacts.get(id); }
  catch { return { failure: "unavailable" }; }
  if (bytes === undefined) return { failure: "unavailable" };
  if (!(bytes instanceof Uint8Array) || sha256(bytes) !== digest) return { failure: "digest-mismatch" };
  try {
    const value = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return value ? { value } : { failure: "invalid-report" };
  } catch { return { failure: "invalid-report" }; }
}

/** Requirement IDs come from the stored report, so detached evidence resolves the same links as the inline report. */
function isRequirementsReport(report: Record<string, unknown>): boolean {
  return report.schemaVersion === 1 && typeof record(report.configuration)?.promptDigest === "string" && Array.isArray(report.requirements) &&
    report.requirements.every(requirement => typeof record(requirement)?.id === "string");
}

const namesAttempt = ({ attemptId }: Record<string, unknown>): boolean => typeof attemptId === "string" && attemptId !== "";

/**
 * Whether the report comes from the attempt that stored the slot output, and says what that output says. Attempts of one
 * panel run share its run ID, and what one of them met outside the slot, such as a failed test execution, shows only in
 * its report, so the attempt ID has to match. A caller that passes one attempt ID to several runs declares them the same
 * attempt: they are then told apart only by what the slot output says.
 *
 * The report adds how each requirement was extracted and, after what the slot left uninspected, one entry exactly when the
 * output cites sources the context does not have.
 */
function reportsSlotOutput(report: ReviewReport, slotOutput: Record<string, unknown>, { slotRun, contextManifest }: RequirementsArtifactContext): boolean {
  const output = record(slotOutput.output);
  if (slotOutput.slotId !== slotRun.slotId || report.attemptId !== slotOutput.attemptId || !output || !Array.isArray(output.requirements) || !Array.isArray(output.uninspected) || !Array.isArray(report.uninspected)) return false;
  const statements = (requirements: readonly unknown[]) => requirements.map(requirement => ({ ...record(requirement), extraction: undefined }));
  if (!isDeepStrictEqual(statements(report.requirements), statements(output.requirements)) ||
    !(["assessments", "evidence", "findings", "inspectedPaths"] as const).every(key => isDeepStrictEqual(report[key], output[key]))) return false;
  const listed = output.uninspected.length;
  let added: number;
  try { added = unknownSources(output as unknown as HarnessOutput, contextManifest).length ? 1 : 0; }
  catch { return false; } // The stored output has no readable requirement or evidence sources.
  return report.uninspected.length === listed + added && isDeepStrictEqual(report.uninspected.slice(0, listed), output.uninspected);
}

/**
 * Check a binding against the panel run it is presented for, then read the artifact back and check that its bytes match
 * the digest and that the report in them was produced by that slot run, with that output, for that change. The context and
 * `trustedDigest`, the digest the run got when it stored the report, come from the panel run, never from the binding: a
 * binding and a stored copy can agree with each other and still not be the run's report. A descriptor alone therefore
 * proves nothing. The report's contents still need the ordinary report validation.
 */
export async function checkRequirementsArtifact(binding: unknown, trustedDigest: string, context: RequirementsArtifactContext, artifacts: Pick<ArtifactStore, "get">): Promise<RequirementsBindingResult> {
  const id = record(binding)?.artifactId;
  if (typeof id !== "string" || id === "" || typeof trustedDigest !== "string" || !/^[a-f0-9]{64}$/.test(trustedDigest)) return failed("binding-mismatch");
  const expected = expectedBinding(context, { id, digest: trustedDigest });
  if (typeof expected === "string") return failed(expected);
  if (!isDeepStrictEqual(binding, expected)) return failed("binding-mismatch");

  const stored = await readStored(expected.artifactId, trustedDigest, artifacts);
  if ("failure" in stored) return failed(stored.failure);
  if (!isRequirementsReport(stored.value)) return failed("invalid-report");
  if (!namesAttempt(stored.value)) return failed("attempt-missing");
  const report = stored.value as unknown as ReviewReport;
  const { slotRun, panelRunId, change, contextManifest } = context;
  const runId = requirementsRunId({ panelRunId, slotId: slotRun.slotId, harnessVersion: slotRun.identity.harnessVersion, promptDigest: report.configuration.promptDigest });
  // Compare with the change as JSON stores it.
  if (report.execution !== "completed" || report.runId !== runId || report.contextManifestDigest !== contextManifest.digest || !isDeepStrictEqual(report.change, JSON.parse(JSON.stringify(change)))) return failed("report-mismatch");

  const slotOutput = await readStored(slotRun.outputArtifact!, expected.slotOutputDigest, artifacts);
  if ("failure" in slotOutput) return failed(slotOutput.failure);
  if (!namesAttempt(slotOutput.value)) return failed("attempt-missing");
  if (!reportsSlotOutput(report, slotOutput.value, context)) return failed("report-mismatch");
  return { status: "bound", binding: expected, report };
}

/** Bind the requirements report just stored as `artifact` to its run. The stored copy is read back before it is bound. */
export async function bindRequirementsArtifact(artifact: { readonly id: string; readonly digest: string }, context: RequirementsArtifactContext, artifacts: Pick<ArtifactStore, "get">): Promise<RequirementsBindingResult> {
  const binding = expectedBinding(context, artifact);
  return typeof binding === "string" ? failed(binding) : checkRequirementsArtifact(binding, artifact.digest, context, artifacts);
}
