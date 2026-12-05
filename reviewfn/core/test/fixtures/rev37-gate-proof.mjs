import { trusted } from "./rev37-gates.mjs";

export const gateLogs = { stdout: "Fixture diagnostics\n", stderr: "" };

/** @param {import("../../src/types.js").ArtifactStore["put"]} put */
export async function gateProofFixture(put) {
  const gate = { ...trusted[0], argv: [...trusted[0].argv, "token fixture-first"] };
  const expected = { gate, commit: "b".repeat(40), runId: "fixture-run", attemptId: "fixture-attempt" };
  /** @type {import("../../src/panel/gate-proof.js").LiveGateReceipt} */
  const receipt = {
    kind: "live-gate-receipt",
    gateId: gate.id,
    commit: expected.commit,
    runId: expected.runId,
    attemptId: expected.attemptId,
    argv: [...gate.argv],
    terminal: { status: "completed", exitCode: 0 },
    stdout: await put("test-stdout", gateLogs.stdout, 1),
    stderr: await put("test-stderr", gateLogs.stderr, 1),
  };
  return { expected, receipt };
}
