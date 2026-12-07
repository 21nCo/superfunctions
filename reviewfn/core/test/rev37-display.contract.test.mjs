import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

import { sha256 } from "../src/canonical.ts";
import { memoryGateProofFixture } from "./fixtures/rev37-gate-proof.mjs";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { checkDisplayGateReceipt, verifyAndDeriveGateReceipt } = await import("../src/panel/gate-receipt.ts");

async function fixture(argv) {
  const { expected, ...execution } = await memoryGateProofFixture(argv);
  return { expected: { ...expected, policyDigest: sha256("trusted fixture policy") }, ...execution };
}

const value = ["fixture", "credential"].join("-");
const skValue = ["sk", value].join("-");
const credentialCases = [
  { argv: [`Bearer ${value}`], hidden: value, shown: "Bearer [REDACTED]" },
  { argv: [`token\t${value}`], hidden: value, shown: "token [REDACTED]" },
  { argv: ["Bearer", value], hidden: value, shown: "Bearer [REDACTED]" },
  { argv: ["token", value], hidden: value, shown: "token [REDACTED]" },
  { argv: ["--token", value], hidden: value, shown: "--token [REDACTED]" },
  { argv: [skValue], hidden: skValue, shown: "[REDACTED]" },
];

test("only the redacted command is published, including credentials across argv boundaries", async () => {
  for (const { argv, hidden, shown } of credentialCases) {
    const command = ["fixture-lint", ...argv, "path with spaces"];
    const { expected, receipt, store } = await fixture(command);
    const result = await verifyAndDeriveGateReceipt(expected, receipt, store);
    assert.equal(result.status, "verified");
    assert.equal(result.receipt.command.join(" "), `fixture-lint ${shown} path with spaces`);
    assert.equal(JSON.stringify(result).includes(hidden), false);
    assert.deepEqual(receipt.argv, command);
    if (argv.length === 1) assert.equal(result.receipt.command.at(-1), "path with spaces");

    const malformed = { ...receipt, terminal: { status: "completed", exitCode: argv.join(" ") } };
    assert.deepEqual(await verifyAndDeriveGateReceipt(expected, malformed, store), {
      status: "failed", reason: "invalid-receipt",
    });
  }
});

test("a JSON round trip keeps exact bindings and the completed exit code", async () => {
  const { expected, receipt, store } = await fixture(["fixture-lint", "--token", value]);
  receipt.terminal.exitCode = 7;
  const result = await verifyAndDeriveGateReceipt(expected, receipt, store);
  assert.equal(result.status, "verified");
  const stored = JSON.parse(JSON.stringify(result.receipt));
  const { gateId, runId, attemptId, commit, terminal, stdout, stderr } = receipt;
  const { command, recordDigest, ...bindings } = stored;
  assert.deepEqual(bindings, {
    kind: "display-gate-receipt", gateId, runId, attemptId, policyDigest: expected.policyDigest, commit, terminal, stdout, stderr,
  });
  assert.match(recordDigest, /^[a-f0-9]{64}$/);
  assert.equal(await checkDisplayGateReceipt(stored, expected, receipt, store), true);
  for (const change of [
    { gateId: "other-gate" },
    { runId: "other-run" },
    { attemptId: "other-attempt" },
    { policyDigest: sha256("other fixture policy") },
    { commit: "a".repeat(40) },
    { stderr: stdout },
    { terminal: { ...terminal, exitCode: 0 } },
    { command: [...command, "other command"] },
    { argv: receipt.argv },
  ]) {
    assert.equal(await checkDisplayGateReceipt({ ...stored, ...change }, expected, receipt, store), false);
  }
  const otherPolicy = { ...expected, policyDigest: sha256("other fixture policy") };
  assert.equal(await checkDisplayGateReceipt(stored, otherPolicy, receipt, store), false);
});

test("distinct literal argv can look identical but cannot corroborate the same stored receipt", async () => {
  const first = await fixture(["fixture-lint", "--token", value]);
  const firstDisplay = (await verifyAndDeriveGateReceipt(first.expected, first.receipt, first.store)).receipt;
  for (const argv of [
    ["fixture-lint", "--token", ["fixture", "alternate"].join("-")],
    ["fixture-lint", `--token ${value}`],
  ]) {
    const other = await fixture(argv);
    const result = await verifyAndDeriveGateReceipt(other.expected, other.receipt, other.store);
    assert.equal(result.status, "verified");
    assert.equal(result.receipt.command.join(" "), firstDisplay.command.join(" "));
    assert.notEqual(result.receipt.recordDigest, firstDisplay.recordDigest);
    const copied = { ...firstDisplay, command: result.receipt.command };
    assert.equal(await checkDisplayGateReceipt(copied, other.expected, other.receipt, other.store), false);
  }
});

test("a copied receipt supplies no proof for an interrupted, retried or expired execution", async () => {
  const { expected, receipt, store, retained } = await fixture();
  const result = await verifyAndDeriveGateReceipt(expected, receipt, store);
  assert.equal(result.status, "verified");
  const copy = JSON.parse(JSON.stringify(result.receipt));
  const interrupted = { ...receipt, terminal: { status: "canceled", exitCode: 0 } };
  assert.equal(await checkDisplayGateReceipt(copy, expected, interrupted, store), false);
  assert.equal(await checkDisplayGateReceipt(copy, expected, copy, store), false);
  assert.equal(await checkDisplayGateReceipt(copy, { ...expected, attemptId: "later-attempt" }, receipt, store), false);
  retained.delete(receipt.stderr.id);
  assert.equal(await checkDisplayGateReceipt(copy, expected, receipt, store), false);
});

test("oversized approved argv fails before reading logs", async () => {
  for (const argv of [
    ["fixture-lint", `Bearer ${value.repeat(100)}`],
    ["fixture-lint", ...Array(64).fill("--check")],
  ]) {
    const { expected, receipt, store, reads } = await fixture(argv);
    assert.deepEqual(await verifyAndDeriveGateReceipt(expected, receipt, store), {
      status: "failed", reason: "invalid-context",
    });
    assert.deepEqual(reads, []);
  }
});
