import assert from "node:assert/strict";
import { generateKeySync } from "node:crypto";
import { register } from "node:module";
import { test } from "node:test";

import { digestJson, sha256 } from "../src/canonical.ts";
import { redactText } from "../src/redaction.ts";
import { memoryGateProofFixture } from "./fixtures/rev37-gate-proof.mjs";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { checkDisplayGateReceipt, verifyAndDeriveGateReceipt } = await import("../src/panel/gate-receipt.ts");

const receiptBindingKey = generateKeySync("hmac", { length: 256 });

async function fixture(argv) {
  const { expected, ...execution } = await memoryGateProofFixture(argv);
  return { expected: { ...expected, policyDigest: sha256("trusted fixture policy"), receiptBindingKey }, ...execution };
}

async function deriveVerified(expected, receipt, store) {
  const result = await verifyAndDeriveGateReceipt(expected, receipt, store);
  assert.equal(result.status, "verified");
  return result;
}

async function verifiedDisplay(argv, exitCode = 0) {
  const execution = await fixture(argv);
  const { expected, receipt, store } = execution;
  receipt.terminal.exitCode = exitCode;
  const result = await deriveVerified(expected, receipt, store);
  return { ...execution, result, display: result.receipt };
}

async function assertInvalidContextWithoutReads(expected, receipt, store, reads) {
  assert.deepEqual(await verifyAndDeriveGateReceipt(expected, receipt, store), {
    status: "failed", reason: "invalid-context",
  });
  assert.deepEqual(reads, []);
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
  { argv: ["--token", `./Bearer ${value}`], hidden: value, shown: "--token [REDACTED] [REDACTED]" },
  { argv: ["token", `xx-Bearer\t${value}`], hidden: value, shown: "token [REDACTED] [REDACTED]" },
  { argv: ["Bearer", `abc/token ${value}`], hidden: value, shown: "Bearer [REDACTED] [REDACTED]" },
  { argv: ["--use-token", "--auth-token", value], hidden: value, shown: "--use-token [REDACTED] [REDACTED]" },
  { argv: [`--token ./Bearer ${value}`], hidden: value, shown: "--token [REDACTED] [REDACTED]" },
];

test("only the redacted command is published, including credentials across argv boundaries", async () => {
  for (const { argv, hidden, shown } of credentialCases) {
    const command = ["fixture-lint", ...argv, "path with spaces"];
    const { expected, receipt, store, result, display } = await verifiedDisplay(command);
    assert.equal(JSON.stringify(result).includes(hidden), false);
    assert.equal(display.command.join(" "), `fixture-lint ${shown} path with spaces`);
    assert.deepEqual(receipt.argv, command);
    if (argv.length === 1) assert.equal(display.command.at(-1), "path with spaces");

    const malformed = { ...receipt, terminal: { status: "completed", exitCode: argv.join(" ") } };
    assert.deepEqual(await verifyAndDeriveGateReceipt(expected, malformed, store), {
      status: "failed", reason: "invalid-receipt",
    });
  }
});

test("published identifiers redact overlapping credentials without losing live identity bindings", async () => {
  const { expected, receipt, store } = await fixture();
  const runId = `token ./Bearer ${value}`;
  const attemptId = `Bearer abc/token ${value}`;
  const context = { ...expected, gate: { ...expected.gate, id: skValue }, runId, attemptId };
  const live = { ...receipt, gateId: skValue, runId, attemptId };
  const result = await deriveVerified(context, live, store);
  assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(result.receipt.gateId, "[REDACTED]");
  assert.equal(result.receipt.runId, "token [REDACTED] [REDACTED]");
  assert.equal(result.receipt.attemptId, "Bearer [REDACTED] [REDACTED]");
  assert.equal(await checkDisplayGateReceipt(result.receipt, context, live, store), true);

  const retry = { attemptId: `Bearer abc/token ${["fixture", "alternate"].join("-")}` };
  const current = await deriveVerified({ ...context, ...retry }, { ...live, ...retry }, store);
  assert.equal(current.receipt.attemptId, result.receipt.attemptId);
  assert.notEqual(current.receipt.recordDigest, result.receipt.recordDigest);
});

test("hyphen-ended sk credentials are fully redacted in commands and identifiers", async () => {
  for (const body of ["example-", "fixture-credential--"]) {
    const credential = ["sk", body].join("-");
    const { expected, receipt, store } = await fixture(["fixture-lint", credential]);
    const runId = `(${credential})`;
    const attemptId = `${credential}.`;
    const context = { ...expected, gate: { ...expected.gate, id: credential }, runId, attemptId };
    const live = { ...receipt, gateId: credential, runId, attemptId };
    const result = await deriveVerified(context, live, store);
    assert.equal(JSON.stringify(result).includes(body), false);
    assert.deepEqual(result.receipt.command, ["fixture-lint", "[REDACTED]"]);
    assert.equal(result.receipt.gateId, "[REDACTED]");
    assert.equal(result.receipt.runId, "([REDACTED])");
    assert.equal(result.receipt.attemptId, "[REDACTED].");
    assert.equal(redactText(`(${credential})`, []), "([REDACTED])");

    const malformed = { ...live, terminal: { ...live.terminal, exitCode: credential } };
    const failure = await verifyAndDeriveGateReceipt(context, malformed, store);
    assert.equal(JSON.stringify(failure), '{"status":"failed","reason":"invalid-receipt"}');
  }
});

test("a JSON round trip keeps exact bindings and the completed exit code", async () => {
  const { expected, receipt, store, display } = await verifiedDisplay(["fixture-lint", "--token", value], 7);
  const stored = JSON.parse(JSON.stringify(display));
  const { gateId, runId, attemptId, commit, terminal, stdout, stderr } = receipt;
  const { command, policyDigest, recordDigest, ...bindings } = stored;
  assert.deepEqual(bindings, {
    kind: "display-gate-receipt", gateId, runId, attemptId, commit, terminal, stdout, stderr,
  });
  assert.match(policyDigest, /^[a-f0-9]{64}$/);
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
  const { receipt: otherDisplay } = await deriveVerified(otherPolicy, receipt, store);
  assert.notEqual(otherDisplay.policyDigest, policyDigest);
  assert.notEqual(otherDisplay.recordDigest, recordDigest);
  assert.equal(await checkDisplayGateReceipt(stored, otherPolicy, receipt, store), false);
});

test("public receipt bindings require the verifier's private key", async () => {
  const { expected, receipt, store } = await fixture(["fixture-lint", "--token", value]);
  const policyDigest = digestJson({ gates: [expected.gate] });
  const context = { ...expected, policyDigest };
  const { receipt: display } = await deriveVerified(context, receipt, store);
  assert.notEqual(display.policyDigest, policyDigest);
  assert.notEqual(display.recordDigest, digestJson({ live: receipt, policyDigest }));
  assert.notEqual(display.recordDigest, digestJson({ live: receipt, policyDigest: display.policyDigest }));

  const differentVerifier = { ...context, receiptBindingKey: generateKeySync("hmac", { length: 256 }) };
  const { receipt: otherDisplay } = await deriveVerified(differentVerifier, receipt, store);
  assert.notEqual(otherDisplay.policyDigest, display.policyDigest);
  assert.notEqual(otherDisplay.recordDigest, display.recordDigest);
  assert.equal(await checkDisplayGateReceipt(display, differentVerifier, receipt, store), false);
});

test("distinct literal argv can look identical but cannot corroborate the same stored receipt", async () => {
  const { display: firstDisplay } = await verifiedDisplay(["fixture-lint", "--token", value]);
  for (const argv of [
    ["fixture-lint", "--token", ["fixture", "alternate"].join("-")],
    ["fixture-lint", `--token ${value}`],
  ]) {
    const { expected, receipt, store, display } = await verifiedDisplay(argv);
    assert.equal(display.command.join(" "), firstDisplay.command.join(" "));
    assert.notEqual(display.recordDigest, firstDisplay.recordDigest);
    const copied = { ...firstDisplay, command: display.command };
    assert.equal(await checkDisplayGateReceipt(copied, expected, receipt, store), false);
  }
});

test("a copied receipt supplies no proof for an interrupted, retried or expired execution", async () => {
  const { expected, receipt, store, retained, display } = await verifiedDisplay();
  const copy = JSON.parse(JSON.stringify(display));
  const interrupted = { ...receipt, terminal: { status: "canceled", exitCode: 0 } };
  assert.equal(await checkDisplayGateReceipt(copy, expected, interrupted, store), false);
  const failed = { ...receipt, terminal: { status: "completed", exitCode: 1 } };
  assert.equal(await checkDisplayGateReceipt(copy, expected, failed, store), false);
  assert.equal(await checkDisplayGateReceipt(copy, expected, copy, store), false);
  assert.equal(await checkDisplayGateReceipt(copy, { ...expected, attemptId: "later-attempt" }, receipt, store), false);
  retained.delete(receipt.stderr.id);
  assert.equal(await checkDisplayGateReceipt(copy, expected, receipt, store), false);
});

test("a missing or inadequate private binding key fails before reading logs", async () => {
  const { expected, receipt, store, reads } = await fixture();
  for (const receiptBindingKey of [undefined, "fixture-key", generateKeySync("hmac", { length: 128 })]) {
    await assertInvalidContextWithoutReads({ ...expected, receiptBindingKey }, receipt, store, reads);
  }
});

test("a matching but malformed commit cannot bind a receipt", async () => {
  const { expected, receipt, store, reads } = await fixture();
  for (const commit of [undefined, 7, "", "abc123"]) {
    const context = { ...expected, commit };
    const live = { ...receipt, commit };
    await assertInvalidContextWithoutReads(context, live, store, reads);
    assert.equal(await checkDisplayGateReceipt({}, context, live, store), false);
  }
  assert.deepEqual(reads, []);
});

test("oversized approved argv fails before reading logs", async () => {
  for (const argv of [
    ["fixture-lint", `Bearer ${value.repeat(100)}`],
    ["fixture-lint", ...Array(64).fill("--check")],
  ]) {
    const { expected, receipt, store, reads } = await fixture(argv);
    await assertInvalidContextWithoutReads(expected, receipt, store, reads);
  }
});
