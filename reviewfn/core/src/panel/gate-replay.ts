import { isDeepStrictEqual } from "node:util";

import type { ArtifactStore } from "../types.js";
import { duplicatePanelGateIssues, panelGateStructureIssues } from "./gate-policy.js";
import { completedExecution, logMatches, logReference, record } from "./gate-proof.js";
import { bindDisplayGateReceipt, type DisplayGateReceipt } from "./gate-receipt.js";
import {
  deriveVerifiedExitCodeOutcome,
  isPositiveSafeInt,
  isValidCommitHash,
  isValidReceiptBindingKey,
  isValidSha256Hex,
  meterGateLogs,
  type ExitCodeGateVerificationContext,
  type GateFailedOutcome,
  type GatePassedOutcome,
} from "./gates.js";
import type { PanelGate } from "./types.js";

/**
 * The run the results are checked for, from the trusted policy and the verifier's own record of the attempt, never from
 * the stored results. `receiptBindingKey` and `secrets` are the ones the run used.
 */
export interface GateReplayContext extends Omit<ExitCodeGateVerificationContext, "gate"> {
  /** The trusted policy's gates, in policy order. */
  readonly gates: readonly PanelGate[];
}

/** What the gate stage returned, read back from storage. Untrusted. */
export interface StoredGateResults {
  readonly receipts: unknown;
  readonly evidence: unknown;
  readonly findings: unknown;
}

export type GateReplayFailure =
  | "invalid-context"
  | "invalid-results"
  /** A receipt that no declared gate of this run produced, or a second one for the same gate. */
  | "unbound-receipt"
  /** Evidence or findings other than the ones the receipts give. */
  | "unbound-evidence"
  | "unverified-logs";

export type GateReplayResult =
  | {
      readonly status: "replayed";
      /** In policy order, derived again from the receipts. */
      readonly outcomes: readonly (GatePassedOutcome | GateFailedOutcome)[];
      /** Positions in the policy of gates without a stored receipt. Nothing shows that they passed. */
      readonly missing: readonly number[];
    }
  | { readonly status: "failed"; readonly reason: GateReplayFailure };

const failed = (reason: GateReplayFailure): GateReplayResult => ({ status: "failed", reason });

/** A copy of the declared gates and their arguments. It copies malformed declarations too: the copy is what gets checked. */
function copyGates(declared: readonly PanelGate[]): PanelGate[] {
  return Array.from(declared, declaration => {
    const gate = { ...declaration };
    return Array.isArray(gate.argv) ? { ...gate, argv: [...gate.argv] } : gate;
  });
}

/**
 * The context's fields, read once each through ordinary property access, so every check and binding uses the same values.
 * The gates and secrets are copies, so nothing that runs while the stored results are read can change them.
 */
function trustedContext(expected: GateReplayContext, artifacts: Pick<ArtifactStore, "get">): Required<GateReplayContext> | undefined {
  if (!expected || typeof artifacts?.get !== "function") return undefined;
  const { gates: declared, runId, attemptId, commit, policyDigest, receiptBindingKey, maxOutputBytes, secrets } = expected;
  if (!Array.isArray(declared)) return undefined;
  const gates = copyGates(declared);
  const valid = panelGateStructureIssues(gates).length === 0 && duplicatePanelGateIssues(gates).length === 0 &&
    typeof runId === "string" && runId !== "" && typeof attemptId === "string" && attemptId !== "" &&
    isValidCommitHash(commit) && isValidSha256Hex(policyDigest) &&
    isValidReceiptBindingKey(receiptBindingKey) && isPositiveSafeInt(maxOutputBytes);
  if (!valid) return undefined;
  return {
    gates, runId, attemptId, commit, policyDigest, receiptBindingKey, maxOutputBytes,
    secrets: Array.isArray(secrets) ? secrets.filter((secret): secret is string => typeof secret === "string") : [],
  };
}

/** The entries of an untrusted list, or nothing when it has more than `limit`. The entries themselves are not looked at. */
function boundedEntries(list: readonly unknown[], limit: number): unknown[] | undefined {
  const { length } = list;
  return length > limit ? undefined : Array.from({ length }, (_, index) => list[index]);
}

/**
 * The receipt `gate` must have stored for the terminal and log references that `stored` claims, when `stored` is that
 * receipt. The record digest is keyed and covers the literal argv, so gates that look alike once redacted stay apart, and
 * no claimed field can be changed without the verifier's key.
 */
function boundReceipt(gate: PanelGate, stored: unknown, expected: Omit<GateReplayContext, "gates">): DisplayGateReceipt | undefined {
  const claimed = record(stored);
  const terminal = completedExecution(claimed?.terminal);
  const stdout = logReference(claimed?.stdout, "test-stdout");
  const stderr = logReference(claimed?.stderr, "test-stderr");
  if (gate.format !== "exit-code" || !terminal || !stdout || !stderr) return undefined;
  const { commit, runId, attemptId } = expected;
  const receipt = bindDisplayGateReceipt(expected, { kind: "live-gate-receipt", gateId: gate.id, argv: gate.argv, commit, runId, attemptId, terminal, stdout, stderr });
  return isDeepStrictEqual(stored, receipt) ? receipt : undefined;
}

type BoundResults = Pick<Extract<GateReplayResult, { status: "replayed" }>, "outcomes" | "missing">;

/**
 * Bind every stored receipt, evidence item and finding to the run, without reading a log. Stored values are only compared
 * with the expected ones, never copied or walked by themselves: a comparison stops at the first difference, so the work is
 * bounded by the gate list and not by what an entry holds.
 */
function bindResults({ gates, ...context }: Required<GateReplayContext>, stored: unknown): BoundResults | GateReplayFailure {
  const { receipts: storedReceipts, evidence: storedEvidence, findings: storedFindings } = record(stored) ?? {};
  if (!Array.isArray(storedReceipts) || !Array.isArray(storedEvidence) || !Array.isArray(storedFindings)) return "invalid-results";
  // A gate gives at most one entry per list.
  const receipts = boundedEntries(storedReceipts, gates.length);
  if (!receipts) return "unbound-receipt";
  const evidence = boundedEntries(storedEvidence, gates.length);
  const findings = boundedEntries(storedFindings, gates.length);
  if (!evidence || !findings) return "unbound-evidence";

  const outcomes: (GatePassedOutcome | GateFailedOutcome)[] = [];
  const missing: number[] = [];
  // The stage stores at most one receipt per gate, in policy order.
  let position = 0;
  for (const [index, gate] of gates.entries()) {
    const receipt = boundReceipt(gate, receipts[position], context);
    if (receipt) {
      outcomes.push(deriveVerifiedExitCodeOutcome(gate, receipt, index, context.secrets));
      position += 1;
    } else {
      missing.push(index);
    }
  }
  if (position !== receipts.length) return "unbound-receipt";

  const failures = outcomes.filter((outcome): outcome is GateFailedOutcome => outcome.status === "failed");
  const matches = isDeepStrictEqual(evidence, failures.map(outcome => outcome.evidence)) &&
    isDeepStrictEqual(findings, failures.map(outcome => outcome.finding));
  return matches ? { outcomes, missing } : "unbound-evidence";
}

/**
 * Check stored gate results against the run they are presented for and derive each gate's outcome again. This never makes
 * or accepts a live proof: it shows what the verifier recorded for one attempt, not that a gate ran now. One contradiction
 * fails all of the results. Logs are read only after every receipt, evidence item and finding is bound.
 */
export async function replayPanelGates(
  expected: GateReplayContext,
  stored: StoredGateResults,
  artifacts: Pick<ArtifactStore, "get">,
): Promise<GateReplayResult> {
  const context = trustedContext(expected, artifacts);
  if (!context) return failed("invalid-context");
  let bound: BoundResults | GateReplayFailure;
  try {
    bound = bindResults(context, stored);
  } catch {
    // An accessor on the stored results threw.
    return failed("invalid-results");
  }
  if (typeof bound === "string") return failed(bound);

  try {
    for (const { receipt } of bound.outcomes) {
      const logs = meterGateLogs(artifacts, context.maxOutputBytes);
      if (!(await logMatches(logs, receipt.stdout)) || !(await logMatches(logs, receipt.stderr))) return failed("unverified-logs");
    }
  } catch {
    return failed("unverified-logs");
  }
  return { status: "replayed", ...bound };
}
