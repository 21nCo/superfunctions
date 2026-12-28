import { KeyObject } from "node:crypto";
import { types } from "node:util";

import { digestJson } from "../canonical.js";
import { redactDisplayText } from "../redaction.js";
import type { ArtifactStore, Evidence, Finding } from "../types.js";
import { panelGateStructureIssues } from "./gate-policy.js";
import { verifyAndDeriveGateReceipt, type DisplayGateReceipt } from "./gate-receipt.js";
import type { PanelFindingSeverity, PanelGate } from "./types.js";

const MAX_DISPLAY_COMMAND_CHARS = 256;
const HEX_64 = /^[a-f0-9]{64}$/;
const COMMIT_HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getTypedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer")!.get!;
const getTypedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, "byteOffset")!.get!;
const getTypedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength")!.get!;

export type GateInfrastructureFailureReason =
  | "missing-executable"
  | "signal"
  | "timed-out"
  | "canceled"
  | "output-limited"
  | "malformed-proof"
  | "not-run"
  | "crashed"
  | "unsupported-format"
  | "unsupported-adapter"
  | "invalid-context";

export interface ExitCodeGateVerificationContext {
  readonly gate: PanelGate;
  readonly runId: string;
  readonly attemptId: string;
  readonly policyDigest: string;
  readonly commit: string;
  readonly receiptBindingKey: KeyObject;
  readonly maxOutputBytes: number;
  readonly secrets?: readonly string[];
}

export interface GateFinding extends Omit<Finding, "severity" | "anchor" | "basis"> {
  readonly gateId: string;
  readonly severity: PanelFindingSeverity;
  readonly basis: "reproduced";
  readonly receiptId: string;
  readonly exitCode: number;
  readonly ruleIds: readonly string[];
  readonly confidence: 1;
  readonly disposition: "reported";
}

export interface GatePassedOutcome {
  readonly gateId: string;
  readonly index: number;
  readonly status: "passed";
  readonly exitCode: 0;
  readonly receiptId: string;
  readonly receipt: DisplayGateReceipt;
}

export interface GateFailedOutcome {
  readonly gateId: string;
  readonly index: number;
  readonly status: "failed";
  readonly exitCode: number;
  readonly receiptId: string;
  readonly receipt: DisplayGateReceipt;
  readonly evidence: Evidence;
  readonly finding: GateFinding;
}

export interface GateIncompleteOutcome {
  readonly gateId: string;
  readonly index: number;
  readonly status: "incomplete";
  readonly reason: GateInfrastructureFailureReason;
  readonly coverageReason: string;
}

export type ExitCodeGateOutcome = GatePassedOutcome | GateFailedOutcome | GateIncompleteOutcome;

const COVERAGE_REASON_MESSAGES: Readonly<Record<GateInfrastructureFailureReason, (id: string) => string>> = Object.freeze({
  "missing-executable": id => `Gate ${id} did not run because its executable was not found.`,
  signal: id => `Gate ${id} crashed after being terminated by a signal.`,
  "timed-out": id => `Gate ${id} timed out before producing verified results.`,
  canceled: id => `Gate ${id} was canceled before producing verified results.`,
  "output-limited": id => `Gate ${id} exceeded the maximum output budget.`,
  "malformed-proof": id => `Gate ${id} produced a malformed or unverifiable execution proof.`,
  "not-run": id => `Gate ${id} did not run because isolated execution setup or launch failed.`,
  crashed: id => `Gate ${id} crashed before producing verified results.`,
  "unsupported-format": id => `Gate ${id} uses a format that the exit-code gate classifier does not support.`,
  "unsupported-adapter": id => `Gate ${id} did not run because the execution adapter cannot produce live gate proofs.`,
  "invalid-context": id => `Gate ${id} did not run because the gate verification context is invalid.`,
});

function safeGateId(gateId: unknown, secrets: readonly string[] = []): string {
  if (typeof gateId !== "string" || gateId.trim().length === 0) return "unknown-gate";
  return redactDisplayText(gateId, secrets);
}

function boundDisplayCommand(command: readonly string[]): string {
  const joined = command.join(" ");
  const chars = [...joined];
  return chars.length <= MAX_DISPLAY_COMMAND_CHARS
    ? joined
    : `${chars.slice(0, MAX_DISPLAY_COMMAND_CHARS - 3).join("")}...`;
}

const LIVE_RECEIPT_KEYS = ["kind", "gateId", "runId", "attemptId", "commit", "argv", "terminal", "stdout", "stderr"] as const;
const LIVE_TERMINAL_KEYS = ["status", "exitCode", "reason"] as const;

function snapshotLiveReceipt(liveReceipt: unknown): {
  readonly receipt: unknown;
  readonly terminalStatus: unknown;
  readonly terminalReason: unknown;
} {
  try {
    if (!liveReceipt || typeof liveReceipt !== "object" || Array.isArray(liveReceipt)) {
      return { receipt: liveReceipt, terminalStatus: undefined, terminalReason: undefined };
    }
    const raw = liveReceipt as Record<string, unknown>;
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of LIVE_RECEIPT_KEYS) {
      if (Object.hasOwn(raw, key)) copy[key] = raw[key];
    }
    const terminal = copy.terminal;
    if (!terminal || typeof terminal !== "object" || Array.isArray(terminal)) {
      return { receipt: Object.freeze(copy), terminalStatus: undefined, terminalReason: undefined };
    }
    const rawTerminal = terminal as Record<string, unknown>;
    const terminalCopy = Object.create(null) as Record<string, unknown>;
    for (const key of LIVE_TERMINAL_KEYS) {
      if (Object.hasOwn(rawTerminal, key)) terminalCopy[key] = rawTerminal[key];
    }
    if (terminalCopy.status === "completed") {
      const keys = Object.keys(rawTerminal);
      // The adapter reports a failed cleanup as a crash, so a completed receipt that carries one contradicts itself.
      if ("cleanup" in raw || keys.length !== 2 || !keys.includes("status") || !keys.includes("exitCode")) {
        return { receipt: undefined, terminalStatus: undefined, terminalReason: undefined };
      }
    }
    copy.terminal = Object.freeze(terminalCopy);
    return {
      receipt: Object.freeze(copy),
      terminalStatus: terminalCopy.status,
      terminalReason: terminalCopy.reason,
    };
  } catch {
    return { receipt: undefined, terminalStatus: undefined, terminalReason: undefined };
  }
}

function snapshotUint8Array(
  value: unknown,
  limit: number,
): { status: "ok"; bytes: Uint8Array } | { status: "overflow" } | { status: "invalid" } {
  if (!types.isUint8Array(value)) return { status: "invalid" };
  const byteLength = getTypedArrayByteLength.call(value) as number;
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) return { status: "invalid" };
  if (byteLength > limit) return { status: "overflow" };
  const buffer = getTypedArrayBuffer.call(value) as ArrayBufferLike;
  const byteOffset = getTypedArrayByteOffset.call(value) as number;
  const snapshot = new Uint8Array(byteLength);
  snapshot.set(new Uint8Array(buffer, byteOffset, byteLength));
  if (snapshot.byteLength > limit) return { status: "overflow" };
  return { status: "ok", bytes: snapshot };
}

export function isValidReceiptBindingKey(key: unknown): key is KeyObject {
  return key instanceof KeyObject && key.type === "secret" && (key.symmetricKeySize ?? 0) >= 32;
}

export function isValidCommitHash(commit: unknown): commit is string {
  return typeof commit === "string" && COMMIT_HEX.test(commit);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && HEX_64.test(value);
}

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function gateReceiptId(receipt: Pick<DisplayGateReceipt, "recordDigest">): string {
  return `gate-${receipt.recordDigest}`;
}

export function gateEvidenceId(receipt: Pick<DisplayGateReceipt, "recordDigest">): string {
  return `gate-evidence-${receipt.recordDigest}`;
}

export function gateCoverageReason(
  gateId: unknown,
  reason: GateInfrastructureFailureReason,
  secrets: readonly string[] = [],
): string {
  return COVERAGE_REASON_MESSAGES[reason](safeGateId(gateId, secrets));
}

export function incompleteGateOutcome(
  gateId: unknown,
  index: number,
  reason: GateInfrastructureFailureReason,
  secrets: readonly string[] = [],
): GateIncompleteOutcome {
  const id = safeGateId(gateId, secrets);
  return { gateId: id, index, status: "incomplete", reason, coverageReason: gateCoverageReason(id, reason, secrets) };
}

/** The outcome of a receipt the caller has verified, live or from storage. */
export function deriveVerifiedExitCodeOutcome(
  gate: PanelGate,
  receipt: DisplayGateReceipt,
  index: number,
  secrets: readonly string[],
): GatePassedOutcome | GateFailedOutcome {
  const receiptId = gateReceiptId(receipt);
  const exitCode = Math.abs(receipt.terminal.exitCode);
  if (exitCode === 0) {
    return { gateId: receipt.gateId, index, status: "passed", exitCode: 0, receiptId, receipt };
  }

  const category = redactDisplayText(gate.category, secrets).trim();
  const command = boundDisplayCommand(receipt.command);
  const evidence: Evidence = {
    id: gateEvidenceId(receipt),
    kind: "test",
    receiptId,
    description: `Exit-code gate ${receipt.gateId} exited with code ${exitCode} (${command}).`,
  };
  const fingerprint = digestJson({
    kind: "reviewfn-gate-finding",
    format: "exit-code",
    gateId: receipt.gateId,
    category,
    severity: gate.severity,
    exitCode,
    // Policy order distinguishes masked IDs across runs with the same gate ordering.
    ...(gate.id === receipt.gateId ? {} : { policyIndex: index }),
  });
  const finding: GateFinding = {
    fingerprint,
    gateId: receipt.gateId,
    severity: gate.severity,
    category,
    title: `Gate ${receipt.gateId} failed with exit code ${exitCode}`,
    trigger: `Isolated exit-code gate ${receipt.gateId} (${command}) exited with code ${exitCode} at ${receipt.commit}.`,
    impact: `The ${category} gate ${receipt.gateId} failed on the reviewed head.`,
    direction: `Inspect the retained logs (${receipt.stdout.id}, ${receipt.stderr.id}) and fix the cause of exit code ${exitCode}.`,
    evidenceIds: [evidence.id],
    basis: "reproduced",
    requirementIds: [],
    lifecycle: "new",
    receiptId,
    exitCode,
    ruleIds: [`gate:${receipt.gateId}`],
    confidence: 1,
    disposition: "reported",
  };
  return { gateId: receipt.gateId, index, status: "failed", exitCode, receiptId, receipt, evidence, finding };
}

/** Reads of one gate's retained logs, copied once each and held together to the output budget. */
export function meterGateLogs(
  artifacts: Pick<ArtifactStore, "get">,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Pick<ArtifactStore, "get"> & { readonly overflowed: () => boolean } {
  const snapshots = new Map<string, Uint8Array>();
  let totalStoredBytes = 0;
  let logOverflow = false;
  return {
    overflowed: () => logOverflow,
    async get(id) {
      if (signal?.aborted) return undefined;
      const cached = snapshots.get(id);
      if (cached) return cached;
      const raw = await artifacts.get(id);
      if (signal?.aborted) return undefined;
      const snapped = snapshotUint8Array(raw, maxOutputBytes - totalStoredBytes);
      if (snapped.status === "overflow") {
        logOverflow = true;
        return undefined;
      }
      if (snapped.status === "invalid") return undefined;
      snapshots.set(id, snapped.bytes);
      totalStoredBytes += snapped.bytes.byteLength;
      return snapped.bytes;
    },
  };
}

/** Verify a live gate receipt, enforce the retained output budget, and classify the exit-code result. */
export async function classifyExitCodeGateResult(
  expected: ExitCodeGateVerificationContext,
  liveReceipt: unknown,
  artifacts: Pick<ArtifactStore, "get">,
  options: { index?: number; signal?: AbortSignal } = {},
): Promise<ExitCodeGateOutcome> {
  const index = options.index ?? 0;
  const gate = expected?.gate;
  const secrets = Array.isArray(expected?.secrets) ? expected.secrets.filter((s): s is string => typeof s === "string") : [];
  if (!expected || panelGateStructureIssues([gate]).length > 0 || !isPositiveSafeInt(expected.maxOutputBytes) ||
      !isValidCommitHash(expected.commit) || !isValidSha256Hex(expected.policyDigest) ||
      !isValidReceiptBindingKey(expected.receiptBindingKey) ||
      typeof artifacts?.get !== "function" ||
      typeof expected.runId !== "string" || !expected.runId ||
      typeof expected.attemptId !== "string" || !expected.attemptId) {
    return incompleteGateOutcome(gate?.id, index, "invalid-context", secrets);
  }
  if (gate.format !== "exit-code") return incompleteGateOutcome(gate.id, index, "unsupported-format", secrets);
  if (options.signal?.aborted) return incompleteGateOutcome(gate.id, index, "canceled", secrets);

  const maxOutputBytes = expected.maxOutputBytes;
  const frozenGate: PanelGate = Object.freeze({
    id: gate.id,
    argv: [...gate.argv],
    format: gate.format,
    category: gate.category,
    severity: gate.severity,
    scope: gate.scope,
  });
  const frozenContext: ExitCodeGateVerificationContext = {
    gate: frozenGate,
    runId: expected.runId,
    attemptId: expected.attemptId,
    policyDigest: expected.policyDigest,
    commit: expected.commit,
    receiptBindingKey: expected.receiptBindingKey,
    maxOutputBytes,
    secrets,
  };
  const snapshot = snapshotLiveReceipt(liveReceipt);
  const metered = meterGateLogs(artifacts, maxOutputBytes, options.signal);

  const verified = await verifyAndDeriveGateReceipt(frozenContext, snapshot.receipt, metered);
  if (options.signal?.aborted) return incompleteGateOutcome(frozenGate.id, index, "canceled", secrets);
  if (verified.status === "failed") {
    switch (verified.reason) {
      case "invalid-context":
        return incompleteGateOutcome(frozenGate.id, index, "invalid-context", secrets);
      case "timed-out":
        return incompleteGateOutcome(frozenGate.id, index, "timed-out", secrets);
      case "canceled":
        return incompleteGateOutcome(frozenGate.id, index, "canceled", secrets);
      case "output-limited":
        return incompleteGateOutcome(frozenGate.id, index, "output-limited", secrets);
      case "not-run": {
        const detail = snapshot.terminalStatus === "not-run" && typeof snapshot.terminalReason === "string"
          ? snapshot.terminalReason
          : undefined;
        return incompleteGateOutcome(frozenGate.id, index, detail === "missing-command" ? "missing-executable" : "not-run", secrets);
      }
      case "crashed": {
        const detail = snapshot.terminalStatus === "crashed" && typeof snapshot.terminalReason === "string"
          ? snapshot.terminalReason
          : undefined;
        return incompleteGateOutcome(frozenGate.id, index, detail === "signal" ? "signal" : "crashed", secrets);
      }
      case "unverified-logs":
        return incompleteGateOutcome(frozenGate.id, index, metered.overflowed() ? "output-limited" : "malformed-proof", secrets);
      default:
        return incompleteGateOutcome(frozenGate.id, index, "malformed-proof", secrets);
    }
  }

  return deriveVerifiedExitCodeOutcome(frozenGate, verified.receipt, index, secrets);
}
