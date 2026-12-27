import { isDeepStrictEqual } from "node:util";

import type { ArtifactStore } from "../types.js";
import { duplicatePanelGateIssues, panelGateStructureIssues } from "./gate-policy.js";
import { completedExecution, logMatches, logReference, record, type CompletedReceipt } from "./gate-proof.js";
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

export type GateReplayFailure =
  | "invalid-context"
  /** Not JSON text of the three lists, or longer than any results the declared gates can store. */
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

/**
 * The context's fields, read once each through ordinary property access, so every check and binding uses the same
 * values.
 */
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

type ReceiptContext = Omit<Required<GateReplayContext>, "gates">;

/** The receipt `gate` stores when it completes with `execution` in this run. */
function expectedReceipt(gate: PanelGate, execution: Pick<CompletedReceipt, "terminal" | "stdout" | "stderr">, context: ReceiptContext): DisplayGateReceipt {
  const { commit, runId, attemptId } = context;
  return bindDisplayGateReceipt(context, { kind: "live-gate-receipt", gateId: gate.id, argv: gate.argv, commit, runId, attemptId, ...execution });
}

/**
 * The length of the longest results this run can store: every exit-code gate failed, with the longest exit code. Digests
 * have a fixed length and everything else comes from the trusted context, so no real results are longer.
 */
function longestResults({ gates, ...context }: Required<GateReplayContext>): number {
  const digest = "0".repeat(64);
  const execution = {
    terminal: { status: "completed", exitCode: Number.MAX_SAFE_INTEGER },
    stdout: { id: `test-stdout-${digest}`, digest },
    stderr: { id: `test-stderr-${digest}`, digest },
  } as const;
  const outcomes = gates.flatMap((gate, index) => gate.format === "exit-code"
    ? [deriveVerifiedExitCodeOutcome(gate, expectedReceipt(gate, execution, context), index, context.secrets)]
    : []);
  return JSON.stringify(storedLists(outcomes)).length;
}

/** The lists the gate stage stores for `outcomes`. */
function storedLists(outcomes: readonly (GatePassedOutcome | GateFailedOutcome)[]) {
  const failures = outcomes.filter((outcome): outcome is GateFailedOutcome => outcome.status === "failed");
  return {
    receipts: outcomes.map(({ receipt }) => receipt),
    evidence: failures.map(({ evidence }) => evidence),
    findings: failures.map(({ finding }) => finding),
  };
}

/**
 * The receipt `gate` must have stored for the terminal and log references that `stored` claims, when `stored` is that
 * receipt. The record digest is keyed and covers the literal argv, so gates that look alike once redacted stay apart, and
 * no claimed field can be changed without the verifier's key.
 */
function boundReceipt(gate: PanelGate, stored: unknown, context: ReceiptContext): DisplayGateReceipt | undefined {
  const claimed = record(stored);
  const terminal = completedExecution(claimed?.terminal);
  const stdout = logReference(claimed?.stdout, "test-stdout");
  const stderr = logReference(claimed?.stderr, "test-stderr");
  if (gate.format !== "exit-code" || !terminal || !stdout || !stderr) return undefined;
  const receipt = expectedReceipt(gate, { terminal, stdout, stderr }, context);
  return isDeepStrictEqual(stored, receipt) ? receipt : undefined;
}

type BoundResults = Pick<Extract<GateReplayResult, { status: "replayed" }>, "outcomes" | "missing">;

/**
 * Bind every stored receipt, evidence item and finding to the run, without reading a log. The text is measured before it
 * is parsed, so the declared gates bound all the work that stored results can cause, whatever they hold.
 */
function bindResults({ gates, ...context }: Required<GateReplayContext>, stored: unknown): BoundResults | GateReplayFailure {
  if (typeof stored !== "string" || stored.length > longestResults({ gates, ...context })) return "invalid-results";
  const { receipts, evidence, findings } = record(JSON.parse(stored)) ?? {};
  if (!Array.isArray(receipts) || !Array.isArray(evidence) || !Array.isArray(findings)) return "invalid-results";
  // A gate gives at most one entry per list.
  if (receipts.length > gates.length) return "unbound-receipt";
  if (evidence.length > gates.length || findings.length > gates.length) return "unbound-evidence";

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

  const expected = storedLists(outcomes);
  return isDeepStrictEqual(evidence, expected.evidence) && isDeepStrictEqual(findings, expected.findings) ? { outcomes, missing } : "unbound-evidence";
}

/**
 * Check stored gate results against the run they are presented for and derive each gate's outcome again. This never makes
 * or accepts a live proof: it shows what the verifier recorded for one attempt, not that a gate ran now. One contradiction
 * fails all of the results. Logs are read only after every receipt, evidence item and finding is bound.
 *
 * `stored` is what the gate stage returned, as storage gives it back: the untrusted text that `JSON.stringify` wrote for
 * an object with its `receipts`, `evidence` and `findings`, without added whitespace.
 */
export async function replayPanelGates(
  expected: GateReplayContext,
  stored: string,
  artifacts: Pick<ArtifactStore, "get">,
): Promise<GateReplayResult> {
  const context = trustedContext(expected, artifacts);
  if (!context) return failed("invalid-context");
  let bound: BoundResults | GateReplayFailure;
  try {
    bound = bindResults(context, stored);
  } catch {
    // The text is not JSON, or it is nested too deeply to compare.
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
