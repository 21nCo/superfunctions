import { createHmac, KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { stableStringify } from "../canonical.js";
import { redactArgv, redactDisplayText } from "../redaction.js";
import type { ArtifactStore } from "../types.js";
import { panelGateStructureIssues } from "./gate-policy.js";
import { verifyLiveGateReceipt, type CompletedReceipt, type GateLogReference } from "./gate-proof.js";
import type { PanelGate } from "./types.js";

export interface GateReceiptContext {
  readonly gate: PanelGate;
  readonly runId: string;
  readonly attemptId: string;
  readonly policyDigest: string;
  readonly commit: string;
  /** A private key with at least 32 random bytes, retained by the trusted verifier for later checks. */
  readonly receiptBindingKey: KeyObject;
  readonly secrets?: readonly string[];
}

export interface DisplayGateReceipt {
  readonly kind: "display-gate-receipt";
  readonly gateId: string;
  readonly runId: string;
  readonly attemptId: string;
  /** Keyed binding of the selected policy digest. */
  readonly policyDigest: string;
  readonly commit: string;
  readonly command: readonly string[];
  readonly terminal: { readonly status: "completed"; readonly exitCode: number };
  readonly stdout: GateLogReference;
  readonly stderr: GateLogReference;
  /** Binds this record to the exact live argv, execution and policy, independently of the redacted display. */
  readonly recordDigest: string;
}

function receiptBinding(key: KeyObject, domain: "policy" | "record", value: unknown): string {
  return createHmac("sha256", key).update(stableStringify(["reviewfn-gate-receipt-v1", domain, value])).digest("hex");
}

/**
 * The display receipt of `live` under the selected policy, bound with the verifier's key. This proves nothing by itself:
 * the caller has verified `live`, or compares the result with a stored receipt that only the key holder could have bound.
 */
export function bindDisplayGateReceipt(
  { receiptBindingKey, policyDigest, secrets: declaredSecrets }: Pick<GateReceiptContext, "receiptBindingKey" | "policyDigest" | "secrets">,
  live: CompletedReceipt,
): DisplayGateReceipt {
  const secrets = Array.isArray(declaredSecrets) ? declaredSecrets : [];
  return {
    kind: "display-gate-receipt",
    gateId: redactDisplayText(live.gateId, secrets),
    runId: redactDisplayText(live.runId, secrets),
    attemptId: redactDisplayText(live.attemptId, secrets),
    policyDigest: receiptBinding(receiptBindingKey, "policy", policyDigest),
    commit: live.commit,
    command: redactArgv(live.argv, secrets),
    // Match the representation JSON uses for a negative zero exit code.
    terminal: { status: "completed", exitCode: Math.abs(live.terminal.exitCode) },
    stdout: live.stdout,
    stderr: live.stderr,
    recordDigest: receiptBinding(receiptBindingKey, "record", { live, policyDigest }),
  };
}

/** The expected context comes from the selected policy and current attempt. Only live proof can produce a display receipt. */
export async function verifyAndDeriveGateReceipt(
  expected: GateReceiptContext,
  liveReceipt: unknown,
  artifacts: Pick<ArtifactStore, "get">,
) {
  // Read once, with the secrets copied: the receipt is bound with the values checked here, whatever happens to `expected`
  // or its secrets while logs are read.
  const { gate, runId, attemptId, policyDigest, commit, receiptBindingKey, secrets: declaredSecrets } = expected;
  const secrets = Array.isArray(declaredSecrets) ? [...declaredSecrets] : [];
  if (typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
      typeof policyDigest !== "string" || !/^[a-f0-9]{64}$/.test(policyDigest) ||
      !(receiptBindingKey instanceof KeyObject) || receiptBindingKey.type !== "secret" || (receiptBindingKey.symmetricKeySize ?? 0) < 32 ||
      panelGateStructureIssues([gate]).length > 0) {
    return { status: "failed", reason: "invalid-context" } as const;
  }
  const verified = await verifyLiveGateReceipt({ gate, commit, runId, attemptId }, liveReceipt, artifacts);
  if (verified.status === "failed") return verified;

  const receipt = bindDisplayGateReceipt({ receiptBindingKey, policyDigest, secrets }, verified.proof.receipt);
  return { status: "verified", receipt } as const;
}

/** A stored receipt is corroborated by the current execution and retained logs, even when it is an exact copy. */
export async function checkDisplayGateReceipt(
  storedReceipt: unknown,
  expected: GateReceiptContext,
  liveReceipt: unknown,
  artifacts: Pick<ArtifactStore, "get">,
): Promise<boolean> {
  const result = await verifyAndDeriveGateReceipt(expected, liveReceipt, artifacts);
  return result.status === "verified" && isDeepStrictEqual(storedReceipt, result.receipt);
}
