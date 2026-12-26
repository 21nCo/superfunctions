import { sha256 } from "../../src/canonical.ts";
import { trusted } from "./rev37-gates.mjs";

export const gateLogs = { stdout: "Fixture diagnostics\n", stderr: "" };

/**
 * @param {import("../../src/types.js").ArtifactStore["put"]} put
 * @param {{ gate: { id: string, argv: readonly string[] }, commit: string, runId: string, attemptId: string }} expected
 * @returns {Promise<import("../../src/panel/gate-proof.js").LiveGateReceipt>}
 */
export async function completedGateReceipt(put, { gate, commit, runId, attemptId }, exitCode = 0, logs = gateLogs) {
  return {
    kind: "live-gate-receipt",
    gateId: gate.id,
    commit,
    runId,
    attemptId,
    argv: [...gate.argv],
    terminal: { status: "completed", exitCode },
    stdout: await put("test-stdout", logs.stdout, 1),
    stderr: await put("test-stderr", logs.stderr, 1),
  };
}

/**
 * @param {import("../../src/types.js").ArtifactStore["put"]} put
 * @param {string[]} argv
 */
export async function gateProofFixture(put, argv = [...trusted[0].argv, ["token", "fixture-first"].join(" ")]) {
  const gate = { ...trusted[0], argv };
  const expected = { gate, commit: "b".repeat(40), runId: "fixture-run", attemptId: "fixture-attempt" };
  return { expected, receipt: await completedGateReceipt(put, expected) };
}

export function memoryArtifactStore() {
  const retained = new Map();
  const reads = [];
  const store = {
    put: async (kind, content) => {
      const digest = sha256(content);
      const id = `${kind}-${digest}`;
      retained.set(id, Buffer.from(content));
      return { id, digest };
    },
    get: async id => { reads.push(id); return retained.get(id); },
  };
  return { store, reads, retained };
}

export async function memoryGateProofFixture(argv) {
  const { store, reads, retained } = memoryArtifactStore();
  const { expected, receipt } = await gateProofFixture(store.put, argv);
  return { expected, receipt, store, reads, retained };
}
