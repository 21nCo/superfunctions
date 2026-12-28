import type { KeyObject } from "node:crypto";
import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";

import type { ArtifactStore, CoverageStatus, Evidence, ExecutionAdapter, ReviewPolicy } from "../types.js";
import { duplicatePanelGateIssues, panelGateStructureIssues } from "./gate-policy.js";
import type { DisplayGateReceipt } from "./gate-receipt.js";
import {
  classifyExitCodeGateResult,
  incompleteGateOutcome,
  isPositiveSafeInt,
  isValidCommitHash,
  isValidReceiptBindingKey,
  isValidSha256Hex,
  type ExitCodeGateOutcome,
  type GateFinding,
} from "./gates.js";
import { PANEL_CANCELED_REASON, type PanelGate } from "./types.js";

const DEFAULT_ABORT_GRACE_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface GateExecutionRequest {
  readonly root: string;
  readonly commit: string;
  readonly gate: { readonly id: string; readonly argv: readonly string[] };
  readonly runId: string;
  readonly attemptId: string;
  readonly policy: ReviewPolicy;
  readonly signal?: AbortSignal;
  readonly secrets?: readonly string[];
}

export type GateExecutionAdapter = ExecutionAdapter & {
  runGate?: (request: GateExecutionRequest) => Promise<unknown>;
};

export interface GateStageRequest {
  readonly root: string;
  readonly commit: string;
  readonly gates: readonly PanelGate[];
  readonly runId: string;
  readonly attemptId: string;
  readonly policyDigest: string;
  readonly receiptBindingKey: KeyObject;
  readonly policy: ReviewPolicy;
  readonly execution: GateExecutionAdapter;
  readonly artifacts: Pick<ArtifactStore, "get">;
  readonly signal?: AbortSignal;
  /** The values from `runSecrets`, hidden in the logs, receipts and findings. */
  readonly secrets?: readonly string[];
  readonly perGateTimeoutMs?: number;
  readonly abortGraceMs?: number;
  readonly verificationTimeoutMs?: number;
  readonly now?: () => number;
}

export interface GateStageResult {
  readonly coverage: CoverageStatus;
  readonly coverageReasons: readonly string[];
  readonly outcomes: readonly ExitCodeGateOutcome[];
  readonly receipts: readonly DisplayGateReceipt[];
  readonly evidence: readonly Evidence[];
  readonly findings: readonly GateFinding[];
  readonly canceled: boolean;
  readonly timedOut: boolean;
}

interface BoundedSignal {
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly dispose: () => void;
}

function isTimeoutBound(value: unknown): value is number {
  return isPositiveSafeInt(value) && value <= MAX_TIMEOUT_MS;
}

function isNonNegativeTimeoutBound(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMEOUT_MS;
}

// These two helpers stay apart from linkedSignal and settle in coordinator.ts, whose behavior slots rely on. A gate step
// starts its work lazily, checks its own deadline first, drops its parent listener when it ends, and gets no grace when
// it is canceled before it starts.
function boundedSignal(parent: AbortSignal | undefined, timeoutMs: number): BoundedSignal {
  const controller = new AbortController();
  let timedOut = false;
  let subscription: Disposable | undefined;
  if (parent?.aborted) {
    controller.abort(parent.reason);
  } else if (parent) {
    subscription = addAbortListener(parent, () => controller.abort(parent.reason));
  }
  const timer = controller.signal.aborted
    ? undefined
    : setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException("The gate step timed out.", "TimeoutError"));
      }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      if (timer) clearTimeout(timer);
      subscription?.[Symbol.dispose]();
    },
  };
}

function settleWithinGrace<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
  graceMs: number,
  isExpired: () => boolean,
): Promise<
  | { status: "resolved"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "abandoned" }
  | { status: "expired" }
> {
  if (signal.aborted) return Promise.resolve({ status: "abandoned" });
  if (isExpired()) return Promise.resolve({ status: "expired" });
  return new Promise(resolve => {
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let subscription: Disposable | undefined;
    const finish = (
      result:
        | { status: "resolved"; value: T }
        | { status: "rejected"; error: unknown }
        | { status: "abandoned" }
        | { status: "expired" },
    ) => {
      if (done) return;
      done = true;
      if (grace) clearTimeout(grace);
      subscription?.[Symbol.dispose]();
      resolve(result);
    };
    subscription = addAbortListener(signal, () => {
      if (graceMs <= 0) finish({ status: "abandoned" });
      else grace = setTimeout(() => finish({ status: "abandoned" }), graceMs);
    });
    Promise.resolve()
      .then(() => {
        if (done || signal.aborted) {
          finish({ status: "abandoned" });
          return undefined as T;
        }
        if (isExpired()) {
          finish({ status: "expired" });
          return undefined as T;
        }
        return work();
      })
      .then(
        value => { if (!done) finish({ status: "resolved", value }); },
        error => finish({ status: "rejected", error }),
      );
  });
}

function cloneGate(gate: PanelGate): PanelGate {
  return Object.freeze({
    id: gate.id,
    argv: [...gate.argv],
    format: gate.format,
    category: gate.category,
    severity: gate.severity,
    scope: gate.scope,
  });
}

function clonePolicyForGate(policy: ReviewPolicy, timeoutMs: number, maxOutputBytes: number): ReviewPolicy {
  return {
    ...policy,
    requiredCategories: [...policy.requiredCategories],
    blockingSeverities: [...policy.blockingSeverities],
    sourceAuthority: {
      ...policy.sourceAuthority,
      acceptedTypes: [...policy.sourceAuthority.acceptedTypes],
      waiverAuthorities: [...policy.sourceAuthority.waiverAuthorities],
    },
    limits: { ...policy.limits, testTimeoutMs: timeoutMs, maxOutputBytes },
    retention: { ...policy.retention },
  };
}

function createMonotonicClock(now: () => number, startedAt: number): () => number {
  let highWater = startedAt;
  let broken = false;
  return () => {
    if (broken) return Number.NaN;
    const sample = now();
    if (!Number.isFinite(sample) || sample < highWater) {
      broken = true;
      return Number.NaN;
    }
    highWater = sample;
    return highWater;
  };
}

function remainingFrom(deadline: number, stageTimeoutMs: number, current: number): number {
  if (!Number.isFinite(current)) return 0;
  return Math.min(stageTimeoutMs, Math.max(0, deadline - current));
}

function splitStepBudget(remainingMs: number, capMs: number | undefined, graceCapMs: number): { limitMs: number; graceMs: number } {
  const graceMs = Math.min(graceCapMs, Math.floor(remainingMs / 2));
  const available = Math.max(1, remainingMs - graceMs);
  return { limitMs: capMs === undefined ? available : Math.min(capMs, available), graceMs };
}

function summarizeStage(
  outcomes: readonly ExitCodeGateOutcome[],
  extraReasons: readonly string[],
  canceled: boolean,
  timedOut: boolean,
): GateStageResult {
  const receipts: DisplayGateReceipt[] = [];
  const evidence: Evidence[] = [];
  const findings: GateFinding[] = [];
  const coverageReasons: string[] = [...extraReasons];
  for (const outcome of outcomes) {
    if (outcome.status === "passed") {
      receipts.push(outcome.receipt);
    } else if (outcome.status === "failed") {
      receipts.push(outcome.receipt);
      evidence.push(outcome.evidence);
      findings.push(outcome.finding);
    } else {
      coverageReasons.push(outcome.coverageReason);
    }
  }
  const coverage: CoverageStatus = coverageReasons.length === 0 && !canceled && !timedOut ? "complete" : "incomplete";
  return { coverage, coverageReasons, outcomes, receipts, evidence, findings, canceled, timedOut };
}

function validReviewPolicyShape(policy: unknown): policy is ReviewPolicy {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return false;
  const candidate = policy as Record<string, unknown>;
  const sourceAuthority = candidate.sourceAuthority as Record<string, unknown> | undefined;
  return Boolean(candidate.limits) && typeof candidate.limits === "object" && !Array.isArray(candidate.limits) &&
    Boolean(candidate.retention) && typeof candidate.retention === "object" && !Array.isArray(candidate.retention) &&
    Boolean(sourceAuthority) && typeof sourceAuthority === "object" && !Array.isArray(sourceAuthority) &&
    Array.isArray(sourceAuthority!.acceptedTypes) && Array.isArray(sourceAuthority!.waiverAuthorities) &&
    Array.isArray(candidate.requiredCategories) && Array.isArray(candidate.blockingSeverities);
}

/** Run declared panel gates in policy order with closed terminal budgets and bounded abort handling. */
export async function runPanelGates(input: GateStageRequest): Promise<GateStageResult> {
  if (!input || typeof input !== "object") {
    return summarizeStage([], ["Gate stage verification context or terminal budgets are invalid."], false, false);
  }
  // Read the request once. A change to it during the run must not reach a later gate or its receipt.
  const request = { ...input };
  const { signal } = request;
  const secrets = Array.isArray(request.secrets) ? request.secrets.filter((s): s is string => typeof s === "string") : [];
  const externallyCanceled = Boolean(signal?.aborted);
  if (!Array.isArray(request.gates) || panelGateStructureIssues(request.gates).length > 0 ||
      duplicatePanelGateIssues(request.gates).length > 0) {
    return summarizeStage([], ["Gate policy declarations are invalid or contain duplicate gate IDs."], externallyCanceled, false);
  }
  const gates = request.gates.map(cloneGate);
  const policyValid = validReviewPolicyShape(request.policy);
  const limits = policyValid ? request.policy.limits : undefined;
  const stageTimeoutMs = limits?.testTimeoutMs;
  const maxOutputBytes = limits?.maxOutputBytes;
  const rawNow = request.now ?? (() => performance.now());
  const startedAt = typeof rawNow === "function" ? rawNow() : Number.NaN;
  const validContext = policyValid &&
    typeof request.root === "string" && request.root.trim().length > 0 && !request.root.includes("\0") &&
    isValidCommitHash(request.commit) && isValidSha256Hex(request.policyDigest) &&
    isValidReceiptBindingKey(request.receiptBindingKey) &&
    typeof request.artifacts?.get === "function" &&
    typeof request.runId === "string" && request.runId.length > 0 &&
    typeof request.attemptId === "string" && request.attemptId.length > 0 &&
    isTimeoutBound(stageTimeoutMs) && isPositiveSafeInt(maxOutputBytes) &&
    (request.perGateTimeoutMs === undefined || isTimeoutBound(request.perGateTimeoutMs)) &&
    (request.abortGraceMs === undefined || isNonNegativeTimeoutBound(request.abortGraceMs)) &&
    (request.verificationTimeoutMs === undefined || isTimeoutBound(request.verificationTimeoutMs)) &&
    Number.isFinite(startedAt);
  if (!validContext) {
    const outcomes = gates.map((gate, index) => incompleteGateOutcome(gate.id, index, "invalid-context", secrets));
    const extra = outcomes.length === 0 ? ["Gate stage verification context or terminal budgets are invalid."] : [];
    return summarizeStage(outcomes, extra, externallyCanceled, false);
  }

  if (gates.length === 0) {
    return summarizeStage([], externallyCanceled ? [PANEL_CANCELED_REASON] : [], externallyCanceled, false);
  }

  const stagePolicy = clonePolicyForGate(request.policy, stageTimeoutMs, maxOutputBytes);
  const now = createMonotonicClock(rawNow, startedAt);
  const deadline = startedAt + stageTimeoutMs;
  const configuredGrace = request.abortGraceMs ?? Math.min(DEFAULT_ABORT_GRACE_MS, Math.floor(stageTimeoutMs / 10));
  const runGate = typeof request.execution?.runGate === "function" ? request.execution.runGate.bind(request.execution) : undefined;
  const outcomes: ExitCodeGateOutcome[] = [];
  let canceled = externallyCanceled;
  let timedOut = false;
  let abandoned = false;

  for (const [index, gate] of gates.entries()) {
    if (signal?.aborted) {
      canceled = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "canceled", secrets));
      continue;
    }
    if (abandoned) {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (gate.format !== "exit-code") {
      outcomes.push(incompleteGateOutcome(gate.id, index, "unsupported-format", secrets));
      continue;
    }
    if (!runGate) {
      outcomes.push(incompleteGateOutcome(gate.id, index, "unsupported-adapter", secrets));
      continue;
    }

    const execStart = now();
    const execRemaining = remainingFrom(deadline, stageTimeoutMs, execStart);
    if (execRemaining <= 0) {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }

    const execBudget = splitStepBudget(execRemaining, request.perGateTimeoutMs, configuredGrace);
    const execStepDeadline = Math.min(deadline, execStart + execBudget.limitMs);
    const execBound = boundedSignal(signal, execBudget.limitMs);
    const gatePolicy = clonePolicyForGate(stagePolicy, execBudget.limitMs, maxOutputBytes);
    const gateInput = Object.freeze({ id: gate.id, argv: Object.freeze([...gate.argv]) });
    const execSecrets = Object.freeze([...secrets]);
    let execSettled: Awaited<ReturnType<typeof settleWithinGrace<unknown>>>;
    try {
      execSettled = await settleWithinGrace(
        () => runGate({
          root: request.root,
          commit: request.commit,
          gate: gateInput,
          runId: request.runId,
          attemptId: request.attemptId,
          policy: gatePolicy,
          signal: execBound.signal,
          secrets: execSecrets,
        }),
        execBound.signal,
        execBudget.graceMs,
        () => {
          const current = now();
          return !Number.isFinite(current) || current >= execStepDeadline;
        },
      );
    } finally {
      execBound.dispose();
    }

    if (signal?.aborted) {
      canceled = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "canceled", secrets));
      continue;
    }
    if (execSettled.status === "abandoned") {
      abandoned = true;
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (execSettled.status === "expired") {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    const postExecNow = now();
    if (!Number.isFinite(postExecNow) || postExecNow >= execStepDeadline || execBound.didTimeout()) {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (execSettled.status === "rejected") {
      outcomes.push(incompleteGateOutcome(gate.id, index, "crashed", secrets));
      continue;
    }

    const verifyStart = now();
    const verifyRemaining = remainingFrom(deadline, stageTimeoutMs, verifyStart);
    if (verifyRemaining <= 0) {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }

    const verifyBudget = splitStepBudget(verifyRemaining, request.verificationTimeoutMs, configuredGrace);
    const verifyStepDeadline = Math.min(deadline, verifyStart + verifyBudget.limitMs);
    const verifyBound = boundedSignal(signal, verifyBudget.limitMs);
    const verificationExpired = () => {
      const current = now();
      return !Number.isFinite(current) || current >= verifyStepDeadline;
    };
    let verifySettled: Awaited<ReturnType<typeof settleWithinGrace<ExitCodeGateOutcome>>>;
    try {
      verifySettled = await settleWithinGrace(
        () => classifyExitCodeGateResult(
          {
            gate,
            runId: request.runId,
            attemptId: request.attemptId,
            policyDigest: request.policyDigest,
            commit: request.commit,
            receiptBindingKey: request.receiptBindingKey,
            maxOutputBytes,
            secrets,
          },
          execSettled.value,
          { get: id => verificationExpired() ? Promise.resolve(undefined) : request.artifacts.get(id) },
          { index, signal: verifyBound.signal },
        ),
        verifyBound.signal,
        verifyBudget.graceMs,
        verificationExpired,
      );
    } finally {
      verifyBound.dispose();
    }

    if (signal?.aborted) {
      canceled = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "canceled", secrets));
      continue;
    }
    if (verifySettled.status === "abandoned") {
      abandoned = true;
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (verifySettled.status === "expired") {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (verificationExpired() || verifyBound.didTimeout()) {
      timedOut = true;
      outcomes.push(incompleteGateOutcome(gate.id, index, "timed-out", secrets));
      continue;
    }
    if (verifySettled.status === "rejected") {
      outcomes.push(incompleteGateOutcome(gate.id, index, "crashed", secrets));
      continue;
    }

    const outcome = verifySettled.value;
    if (outcome.status === "incomplete" && outcome.reason === "timed-out") timedOut = true;
    if (outcome.status === "incomplete" && outcome.reason === "canceled") canceled = true;
    outcomes.push(outcome);
  }

  return summarizeStage(outcomes, [], canceled, timedOut);
}
