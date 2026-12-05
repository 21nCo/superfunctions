import assert from "node:assert/strict";
import { test } from "node:test";

import { sha256 } from "../src/canonical.ts";
import { isVerifiedGateProof, verifyLiveGateReceipt } from "../src/panel/gate-proof.ts";
import { redactText } from "../src/redaction.ts";
import { gateProofFixture } from "./fixtures/rev37-gate-proof.mjs";

async function fixture() {
  const retained = new Map();
  const reads = [];
  const { expected, receipt } = await gateProofFixture(async (kind, content) => {
    const digest = sha256(content);
    const id = `${kind}-${digest}`;
    retained.set(id, Buffer.from(content));
    return { id, digest };
  });
  const store = { get: async id => { reads.push(id); return retained.get(id); } };
  return { expected, receipt, store, reads, retained };
}

test("only a completed exact execution with retained logs produces a live proof", async () => {
  const { expected, receipt, store } = await fixture();
  for (const exitCode of [0, 7]) {
    const live = { ...receipt, terminal: { status: "completed", exitCode } };
    const result = await verifyLiveGateReceipt(expected, live, store);
    assert.equal(result.status, "verified");
    assert.deepEqual(result.proof.receipt, live);
    assert.throws(() => JSON.stringify(result.proof), /cannot be serialized/);
  }
});

test("only the verifier can construct a proof", async () => {
  const { expected, receipt, store } = await fixture();
  const result = await verifyLiveGateReceipt(expected, receipt, store);
  assert.equal(result.status, "verified");
  assert.equal(isVerifiedGateProof(result.proof), true);

  const unchecked = { ...receipt, commit: "a".repeat(40) };
  assert.throws(() => new result.proof.constructor(unchecked), /Only the verifier/);
  assert.equal(isVerifiedGateProof(Object.create(Object.getPrototypeOf(result.proof))), false);
});

test("rejects replay, reordered or redaction-equivalent argv, and display receipts before reading logs", async () => {
  const { expected, receipt, store, reads } = await fixture();
  const display = argv => argv.map(part => redactText(part, []));
  const otherArgv = [...receipt.argv.slice(0, -1), "token fixture-other"];
  assert.deepEqual(display(otherArgv), display(receipt.argv));

  const runId = "same-deterministic-panel-run";
  const priorAttempt = { ...receipt, runId, attemptId: "earlier-attempt" };
  assert.deepEqual(await verifyLiveGateReceipt({ ...expected, runId }, priorAttempt, store), {
    status: "failed", reason: "binding-mismatch",
  });
  const { attemptId: _expectedAttempt, ...runOnlyExpected } = { ...expected, runId };
  const { attemptId: _receiptAttempt, ...runOnlyReceipt } = { ...receipt, runId };
  assert.deepEqual(await verifyLiveGateReceipt(runOnlyExpected, runOnlyReceipt, store), {
    status: "failed", reason: "binding-mismatch",
  });

  const cases = [
    [{ ...receipt, gateId: "other-gate" }, "binding-mismatch"],
    [{ ...receipt, commit: "a".repeat(40) }, "binding-mismatch"],
    [{ ...receipt, argv: otherArgv }, "argv-mismatch"],
    [{ ...receipt, argv: [...receipt.argv].reverse() }, "argv-mismatch"],
    [{ ...receipt, argv: new Array(receipt.argv.length) }, "argv-mismatch"],
    [{ ...receipt, kind: "display-gate-receipt" }, "invalid-receipt"],
    [{ command: [...receipt.argv], commit: receipt.commit, exitCode: 0 }, "invalid-receipt"],
  ];
  for (const [candidate, reason] of cases) {
    assert.deepEqual(await verifyLiveGateReceipt(expected, candidate, store), { status: "failed", reason });
  }
  assert.deepEqual(reads, []);
});

test("distinguishes interrupted execution from a completed nonzero exit", async () => {
  const { expected, receipt, store, reads } = await fixture();
  assert.deepEqual(await verifyLiveGateReceipt(expected, undefined, store), { status: "failed", reason: "missing-receipt" });
  for (const status of ["not-run", "timed-out", "canceled", "crashed", "output-limited"]) {
    const result = await verifyLiveGateReceipt(expected, { ...receipt, terminal: { status, exitCode: 0 } }, store);
    assert.deepEqual(result, { status: "failed", reason: status });
  }
  for (const terminal of [null, { status: "completed", exitCode: NaN }, { status: "completed", exitCode: 0, outputLimited: true }]) {
    assert.deepEqual(await verifyLiveGateReceipt(expected, { ...receipt, terminal }, store), { status: "failed", reason: "invalid-receipt" });
  }
  assert.deepEqual(reads, []);
});

test("requires both log references to agree with the stream, digest and retained bytes", async () => {
  const { expected, receipt, store, reads, retained } = await fixture();
  const failure = { status: "failed", reason: "unverified-logs" };
  for (const stdout of [undefined, receipt.stderr, { ...receipt.stdout, id: "../stdout" }, { ...receipt.stdout, digest: "0".repeat(64) }]) {
    assert.deepEqual(await verifyLiveGateReceipt(expected, { ...receipt, stdout }, store), failure);
  }
  assert.deepEqual(reads, []);

  retained.delete(receipt.stderr.id);
  assert.deepEqual(await verifyLiveGateReceipt(expected, receipt, store), failure);
  retained.set(receipt.stderr.id, Buffer.from("different retained bytes"));
  assert.deepEqual(await verifyLiveGateReceipt(expected, receipt, store), failure);
  const unavailable = { get: async () => { throw new Error("fixture store unavailable"); } };
  assert.deepEqual(await verifyLiveGateReceipt(expected, receipt, unavailable), failure);
});

test("an asynchronous read cannot replace the inputs the proof checked", async () => {
  const { expected, receipt, retained } = await fixture();
  const original = structuredClone(receipt);
  const store = { get: async id => {
    receipt.argv[0] = "other command";
    expected.gate.argv[0] = "also changed";
    receipt.terminal.exitCode = 12;
    receipt.stderr.id = "../stderr";
    return retained.get(id);
  } };
  const result = await verifyLiveGateReceipt(expected, receipt, store);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.proof.receipt, original);
  assert.throws(() => { result.proof.receipt.argv[0] = "changed proof"; }, TypeError);
});
