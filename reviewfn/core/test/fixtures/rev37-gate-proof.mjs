import { sha256 } from "../../src/canonical.ts";
import { trusted } from "./rev37-gates.mjs";

export const gateLogs = { stdout: "Fixture diagnostics\n", stderr: "" };

/**
 * @param {import("../../src/types.js").ArtifactStore["put"]} put
 * @param {string[]} argv
 */
export async function gateProofFixture(put, argv = [...trusted[0].argv, ["token", "fixture-first"].join(" ")]) {
  const gate = { ...trusted[0], argv };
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
