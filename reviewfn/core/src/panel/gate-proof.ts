import { createHash } from "node:crypto";

import type { ArtifactStore } from "../types.js";
import type { PanelGate } from "./types.js";

export interface GateLogReference {
  readonly id: string;
  readonly digest: string;
}

type CompletedExecution = { readonly status: "completed"; readonly exitCode: number };
type InterruptedExecution = "not-run" | "timed-out" | "canceled" | "crashed" | "output-limited";

/** Returned by the trusted execution adapter. A run ID identifies one execution attempt. */
export type LiveGateReceipt = {
  readonly kind: "live-gate-receipt";
  readonly gateId: string;
  readonly runId: string;
  readonly commit: string;
  readonly argv: readonly string[];
} & (
  | { readonly terminal: CompletedExecution; readonly stdout: GateLogReference; readonly stderr: GateLogReference }
  | { readonly terminal: { readonly status: InterruptedExecution; readonly exitCode?: number | null } }
);

type CompletedReceipt = Extract<LiveGateReceipt, { terminal: CompletedExecution }>;

/** Only the verifier can construct a proof. The raw arguments are available in memory for display conversion. */
class VerifiedGateProof {
  readonly #receipt: CompletedReceipt;

  constructor(receipt: CompletedReceipt) { this.#receipt = receipt; }

  get receipt(): CompletedReceipt { return this.#receipt; }

  toJSON(): never { throw new Error("A live gate proof cannot be serialized."); }
}

export type { VerifiedGateProof };

type GateProofFailure = InterruptedExecution | "missing-receipt" | "invalid-receipt" | "binding-mismatch" | "argv-mismatch" | "unverified-logs";
type GateProofResult = { status: "verified"; proof: VerifiedGateProof } | { status: "failed"; reason: GateProofFailure };

const failed = (reason: GateProofFailure): GateProofResult => ({ status: "failed", reason });

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function matchesArgv(value: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(value) || value.length !== expected.length) return false;
  // Walk the approved argv so even holes in the returned array must match a literal argument.
  return expected.every((argument, index) => Object.hasOwn(value, index) && value[index] === argument);
}

function logReference(value: unknown, kind: "test-stdout" | "test-stderr"): GateLogReference | undefined {
  const reference = record(value);
  const id = reference?.id;
  const digest = reference?.digest;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || id !== `${kind}-${digest}`) return undefined;
  return Object.freeze({ id, digest });
}

async function logMatches(store: Pick<ArtifactStore, "get">, reference: GateLogReference): Promise<boolean> {
  const bytes = await store.get(reference.id);
  return bytes instanceof Uint8Array && createHash("sha256").update(bytes).digest("hex") === reference.digest;
}

/** Verify a live adapter reply against the selected gate and current attempt before preparing any display receipt. */
export async function verifyLiveGateReceipt(
  expected: { gate: Pick<PanelGate, "id" | "argv">; commit: string; runId: string },
  result: unknown,
  artifacts: Pick<ArtifactStore, "get">,
): Promise<GateProofResult> {
  if (result === undefined) return failed("missing-receipt");
  const receipt = record(result);
  if (receipt?.kind !== "live-gate-receipt") return failed("invalid-receipt");

  const { gate, commit, runId } = expected;
  const gateId = gate.id;
  if (receipt.gateId !== gateId || receipt.commit !== commit || receipt.runId !== runId) return failed("binding-mismatch");
  const argv = Object.freeze([...gate.argv]);
  if (!matchesArgv(receipt.argv, argv)) return failed("argv-mismatch");

  const terminal = record(receipt.terminal);
  const exitCode = terminal?.exitCode;
  switch (terminal?.status) {
    case "not-run":
    case "timed-out":
    case "canceled":
    case "crashed":
    case "output-limited":
      return failed(terminal.status);
    case "completed":
      if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) || exitCode < 0 ||
          !Object.hasOwn(terminal, "status") || !Object.hasOwn(terminal, "exitCode") || Object.keys(terminal).length !== 2) {
        return failed("invalid-receipt");
      }
      break;
    default:
      return failed("invalid-receipt");
  }

  const stdout = logReference(receipt.stdout, "test-stdout");
  const stderr = logReference(receipt.stderr, "test-stderr");
  if (!stdout || !stderr) return failed("unverified-logs");
  try {
    if (!(await logMatches(artifacts, stdout)) || !(await logMatches(artifacts, stderr))) return failed("unverified-logs");
  } catch {
    return failed("unverified-logs");
  }

  return {
    status: "verified",
    proof: new VerifiedGateProof(Object.freeze({
      kind: "live-gate-receipt", gateId, argv, commit, runId, terminal: Object.freeze({ status: "completed", exitCode }), stdout, stderr,
    })),
  };
}
