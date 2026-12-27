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

/** The context's fields, read once each through ordinary property access, so every check and binding uses the same values. */
function trustedContext(expected: GateReplayContext, artifacts: Pick<ArtifactStore, "get">): Required<GateReplayContext> | undefined {
  if (!expected || typeof artifacts?.get !== "function") return undefined;
  const { gates, runId, attemptId, commit, policyDigest, receiptBindingKey, maxOutputBytes, secrets } = expected;
  const valid = Array.isArray(gates) && panelGateStructureIssues(gates).length === 0 && duplicatePanelGateIssues(gates).length === 0 &&
    typeof runId === "string" && runId !== "" && typeof attemptId === "string" && attemptId !== "" &&
    isValidCommitHash(commit) && isValidSha256Hex(policyDigest) &&
    isValidReceiptBindingKey(receiptBindingKey) && isPositiveSafeInt(maxOutputBytes);
  if (!valid) return undefined;
  return {
    gates, runId, attemptId, commit, policyDigest, receiptBindingKey, maxOutputBytes,
    secrets: Array.isArray(secrets) ? secrets.filter((secret): secret is string => typeof secret === "string") : [],
  };
}

/**
 * The results as plain JSON data, so later changes to the caller's objects and accessors on them have no effect. Every
 * read of `stored` is inside the `try`, so an accessor that throws gives no results instead of an exception. A gate gives
 * at most one entry per list, so a list with more than `limit` entries fails before anything is copied.
 */
function snapshot(stored: unknown, limit: number): Record<keyof StoredGateResults, unknown[]> | GateReplayFailure {
  try {
    const { receipts, evidence, findings } = record(stored) ?? {};
    if (!Array.isArray(receipts) || !Array.isArray(evidence) || !Array.isArray(findings)) return "invalid-results";
    if (receipts.length > limit) return "unbound-receipt";
    if (evidence.length > limit || findings.length > limit) return "unbound-evidence";
    const copy = JSON.parse(JSON.stringify({ receipts, evidence, findings }));
    return [copy.receipts, copy.evidence, copy.findings].every(Array.isArray) ? copy : "invalid-results";
  } catch {
    return "invalid-results";
  }
}

/**
 * The receipt `gate` must have stored for the terminal and log references that `stored` claims, when `stored` is that
 * receipt. The record digest is keyed and covers the literal argv, so gates that look alike once redacted stay apart, and
 * no claimed field can be changed without the verifier's key.
 */
function boundReceipt(gate: PanelGate, stored: unknown, expected: GateReplayContext): DisplayGateReceipt | undefined {
  const claimed = record(stored);
  const terminal = completedExecution(claimed?.terminal);
  const stdout = logReference(claimed?.stdout, "test-stdout");
  const stderr = logReference(claimed?.stderr, "test-stderr");
  if (gate.format !== "exit-code" || !terminal || !stdout || !stderr) return undefined;
  const { commit, runId, attemptId } = expected;
  const receipt = bindDisplayGateReceipt(expected, { kind: "live-gate-receipt", gateId: gate.id, argv: gate.argv, commit, runId, attemptId, terminal, stdout, stderr });
  return isDeepStrictEqual(stored, receipt) ? receipt : undefined;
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
  const { gates, maxOutputBytes, secrets } = context;
  const results = snapshot(stored, gates.length);
  if (typeof results === "string") return failed(results);

  const outcomes: (GatePassedOutcome | GateFailedOutcome)[] = [];
  const missing: number[] = [];
  // The stage stores at most one receipt per gate, in policy order.
  let position = 0;
  for (const [index, gate] of gates.entries()) {
    const receipt = boundReceipt(gate, results.receipts[position], context);
    if (receipt) {
      outcomes.push(deriveVerifiedExitCodeOutcome(gate, receipt, index, secrets));
      position += 1;
    } else {
      missing.push(index);
    }
  }
  if (position !== results.receipts.length) return failed("unbound-receipt");

  const failures = outcomes.filter((outcome): outcome is GateFailedOutcome => outcome.status === "failed");
  if (!isDeepStrictEqual(results.evidence, failures.map(({ evidence }) => evidence)) ||
      !isDeepStrictEqual(results.findings, failures.map(({ finding }) => finding))) {
    return failed("unbound-evidence");
  }

  try {
    for (const { receipt } of outcomes) {
      const logs = meterGateLogs(artifacts, maxOutputBytes);
      if (!(await logMatches(logs, receipt.stdout)) || !(await logMatches(logs, receipt.stderr))) return failed("unverified-logs");
    }
  } catch {
    return failed("unverified-logs");
  }
  return { status: "replayed", outcomes, missing };
}
