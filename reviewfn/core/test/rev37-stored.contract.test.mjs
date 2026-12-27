import assert from "node:assert/strict";
import { generateKeySync } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

import { sha256 } from "../src/canonical.ts";
import { verifyLiveGateReceipt } from "../src/panel/gate-proof.ts";
import { completedGateReceipt, memoryArtifactStore, memoryGateProofFixture } from "./fixtures/rev37-gate-proof.mjs";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { DEFAULT_POLICY } = await import("../src/defaults.ts");
const { verifyAndDeriveGateReceipt } = await import("../src/panel/gate-receipt.ts");
const { replayPanelGates } = await import("../src/panel/gate-replay.ts");
const { runPanelGates } = await import("../src/panel/gate-runner.ts");
const { classifyExitCodeGateResult } = await import("../src/panel/gates.ts");

const fixture = JSON.parse(readFileSync(new URL("./fixtures/rev37-exit-gates.json", import.meta.url), "utf8"));
const [types, contracts, audit] = fixture.gates;
const receiptBindingKey = generateKeySync("hmac", { length: 256 });
const failure = reason => ({ status: "failed", reason });
const clone = value => JSON.parse(JSON.stringify(value));

/** Run the gate stage with a fake adapter and return its results as storage gives them back. `contracts` fails by default. */
async function storedRun({ exitCodes = { contracts: 2 }, gates = fixture.gates, ...overrides } = {}) {
  const { store, reads, retained } = memoryArtifactStore();
  const expected = {
    gates, runId: fixture.runId, attemptId: fixture.attemptId, commit: fixture.commit,
    policyDigest: sha256("trusted stored-gate fixture policy"), receiptBindingKey, maxOutputBytes: 4_096, ...overrides,
  };
  const live = [];
  const stage = await runPanelGates({
    ...expected,
    root: "/fixture",
    policy: { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: expected.maxOutputBytes } },
    artifacts: store,
    execution: {
      id: "fixture",
      run: async () => { throw new Error("unexpected legacy run"); },
      runGate: async request => {
        const exitCode = exitCodes[request.gate.id] ?? 0;
        if (exitCode === "timed-out") return { kind: "live-gate-receipt", ...request, gateId: request.gate.id, argv: request.gate.argv, terminal: { status: "timed-out" } };
        live.push(await completedGateReceipt(store.put, request, exitCode, { stdout: `${request.gate.id} output\n`, stderr: "" }));
        return live.at(-1);
      },
    },
  });
  const { receipts, evidence, findings } = stage;
  reads.length = 0;
  return { expected, stage, live, store, reads, retained, stored: clone({ receipts, evidence, findings }) };
}

/** Replay `stored` after `change` and require a failure that read no log. */
async function assertRejected(run, change, reason) {
  const stored = clone(run.stored);
  const context = { ...run.expected, ...change(stored) };
  assert.deepEqual(await replayPanelGates(context, stored, run.store), failure(reason), String(change));
  assert.deepEqual(run.reads, [], String(change));
}

test("a stored round trip keeps every gate result", async () => {
  const { expected, stage, stored, store, reads } = await storedRun();
  assert.equal(stage.coverage, "complete");
  const result = await replayPanelGates(expected, stored, store);
  assert.deepEqual(result, { status: "replayed", outcomes: stage.outcomes, missing: [] });
  assert.deepEqual(result.outcomes.map(({ gateId, status }) => [gateId, status]), [["types", "passed"], ["contracts", "failed"], ["audit", "passed"]]);
  assert.equal(new Set(reads).size, 4);
});

test("a forged policy, head, run or key fails before any log is read", async () => {
  const run = await storedRun();
  const [first, second, third] = run.expected.gates;
  for (const change of [
    () => ({ policyDigest: sha256("other fixture policy") }),
    () => ({ commit: "a".repeat(40) }),
    () => ({ runId: "other-run" }),
    () => ({ attemptId: "later-attempt" }),
    () => ({ receiptBindingKey: generateKeySync("hmac", { length: 256 }) }),
    () => ({ gates: [first, { ...second, argv: [...second.argv, "--quiet"] }, third] }),
    () => ({ gates: [first, { ...second, id: "other" }, third] }),
    () => ({ gates: [first, { ...second, format: "sarif" }, third] }),
    () => ({ gates: [first, third] }),
    () => ({ gates: [second, first, third] }),
    stored => { stored.receipts[1].commit = "a".repeat(40); },
    stored => { stored.receipts[1].policyDigest = sha256("other fixture policy"); },
  ]) await assertRejected(run, change, "unbound-receipt");
  await assertRejected(run, () => ({ gates: [first, { ...second, severity: "low" }, third] }), "unbound-evidence");
});

test("forged terminal fields and log references fail", async () => {
  const run = await storedRun();
  for (const change of [
    ({ receipts }) => { receipts[1].terminal.exitCode = 0; },
    ({ receipts }) => { receipts[1].terminal.exitCode = 3; },
    ({ receipts }) => { receipts[1].terminal.exitCode = "2"; },
    ({ receipts }) => { receipts[1].terminal.exitCode = null; },
    ({ receipts }) => { receipts[1].terminal.exitCode = -2; },
    ({ receipts }) => { receipts[1].terminal.signal = "SIGTERM"; },
    ({ receipts }) => { receipts[1].terminal = { status: "timed-out" }; },
    ({ receipts }) => { delete receipts[1].terminal; },
    ({ receipts }) => { receipts[1].stdout = receipts[0].stdout; },
    ({ receipts }) => { receipts[1].stdout.digest = "0".repeat(64); },
    ({ receipts }) => { receipts[1].stdout.id = "test-stdout-other"; },
    ({ receipts }) => { receipts[1].recordDigest = receipts[0].recordDigest; },
    ({ receipts }) => { receipts[1].command = ["fixture-contracts"]; },
    ({ receipts }) => { receipts[1].note = "extra"; },
    ({ receipts }) => { receipts[1] = null; },
  ]) await assertRejected(run, change, "unbound-receipt");
});

test("evidence and findings must be the ones their own gate's receipt gives", async () => {
  const run = await storedRun({ exitCodes: { contracts: 2, audit: 1 } });
  for (const change of [
    ({ evidence, receipts }) => { evidence[0].receiptId = `gate-${receipts[0].recordDigest}`; },
    ({ evidence }) => { evidence[0].receiptId = evidence[1].receiptId; },
    ({ evidence }) => { evidence[0].description = "unrelated"; },
    ({ evidence }) => { evidence.reverse(); },
    ({ evidence }) => { evidence.push({ id: "unrelated", kind: "test", description: "unrelated", receiptId: evidence[0].receiptId }); },
    ({ evidence }) => { evidence.pop(); },
    ({ findings }) => { findings[0].evidenceIds = findings[1].evidenceIds; },
    ({ findings }) => { findings[0].severity = "low"; },
    ({ findings }) => { findings[0].exitCode = 1; },
    ({ findings }) => { findings.pop(); },
    ({ evidence, findings }) => { evidence.length = 0; findings.length = 0; },
  ]) await assertRejected(run, change, "unbound-evidence");
});

test("a failed gate's receipt cannot be replayed as another result", async () => {
  const failed = await storedRun();
  const passed = await storedRun({ exitCodes: {}, attemptId: "later-attempt" });
  // Into a later attempt that passed, into another gate's place, and as a second receipt of its own gate.
  await assertRejected(passed, ({ receipts }) => { receipts[1] = failed.stored.receipts[1]; }, "unbound-receipt");
  await assertRejected(failed, ({ receipts }) => { receipts[0] = receipts[1]; }, "unbound-receipt");
  await assertRejected(failed, ({ receipts }) => { receipts.push(receipts[1]); }, "unbound-receipt");
  // A passing receipt from another attempt does not replace the failure either.
  await assertRejected(failed, stored => { stored.receipts[1] = passed.stored.receipts[1]; stored.evidence = []; stored.findings = []; }, "unbound-receipt");

  // Left out altogether, the failure shows up as a gate without a result.
  const { receipts: [first, , third] } = failed.stored;
  const result = await replayPanelGates(failed.expected, { receipts: [first, third], evidence: [], findings: [] }, failed.store);
  assert.equal(result.status, "replayed");
  assert.deepEqual(result.missing, [1]);
  assert.deepEqual(result.outcomes.map(({ gateId }) => gateId), ["types", "audit"]);
});

test("conflicting copies fail even when the gates display the same command", async () => {
  const hidden = ["fixture-first", "fixture-other"];
  const gates = hidden.map((value, index) => ({ ...types, id: `types-${index}`, argv: ["fixture-types", "--token", value] }));
  const run = await storedRun({ gates, exitCodes: { "types-1": 1 } });
  const { receipts } = run.stored;
  assert.deepEqual(receipts[0].command, receipts[1].command);
  assert.equal(hidden.some(value => JSON.stringify(run.stored).includes(value)), false);
  assert.deepEqual(await replayPanelGates(run.expected, run.stored, run.store), { status: "replayed", outcomes: run.stage.outcomes, missing: [] });
  run.reads.length = 0;

  await assertRejected(run, stored => { stored.receipts.reverse(); }, "unbound-receipt");
  await assertRejected(run, stored => { stored.receipts.push(stored.receipts[0]); }, "unbound-receipt");
  await assertRejected(run, stored => { stored.receipts.splice(1, 0, { ...stored.receipts[1], terminal: { status: "completed", exitCode: 0 } }); }, "unbound-receipt");
  await assertRejected(run, stored => { stored.receipts[1] = { ...stored.receipts[0], gateId: "types-1" }; }, "unbound-receipt");
  await assertRejected(run, stored => { stored.evidence[0].receiptId = `gate-${stored.receipts[0].recordDigest}`; }, "unbound-evidence");
});

test("gates masked to one displayed ID and command keep their own results", async () => {
  const secrets = ["fixture-alpha", "fixture-omega"];
  const gates = secrets.map(id => ({ ...types, id, argv: ["fixture-types", id] }));
  const run = await storedRun({ gates, secrets, exitCodes: { "fixture-omega": 1 } });
  assert.deepEqual(run.stored.receipts.map(({ gateId }) => gateId), ["[REDACTED]", "[REDACTED]"]);
  assert.deepEqual(await replayPanelGates(run.expected, run.stored, run.store), { status: "replayed", outcomes: run.stage.outcomes, missing: [] });
  run.reads.length = 0;
  await assertRejected(run, stored => { stored.receipts.reverse(); }, "unbound-receipt");
  await assertRejected(run, () => ({ secrets: [] }), "unbound-receipt");
});

test("a gate that stored no receipt is reported as missing, not as passed", async () => {
  const run = await storedRun({ exitCodes: { types: "timed-out", contracts: 2 } });
  assert.equal(run.stage.coverage, "incomplete");
  const result = await replayPanelGates(run.expected, run.stored, run.store);
  assert.deepEqual(result, { status: "replayed", outcomes: run.stage.outcomes.slice(1), missing: [0] });
  assert.deepEqual(await replayPanelGates(run.expected, { receipts: [], evidence: [], findings: [] }, run.store), { status: "replayed", outcomes: [], missing: [0, 1, 2] });
});

test("retained logs must still match their digests and fit the output budget", async () => {
  for (const change of [
    ({ retained }, { stdout }) => { retained.delete(stdout.id); },
    ({ retained }, { stdout }) => { retained.set(stdout.id, Buffer.from("other output")); },
    ({ retained }, { stdout }) => { retained.set(stdout.id, "contracts output\n"); },
    ({ store }) => { store.get = async () => { throw new Error("unavailable"); }; },
    ({ expected }) => { expected.maxOutputBytes = 1; },
  ]) {
    const run = await storedRun();
    change(run, run.stored.receipts[1]);
    assert.deepEqual(await replayPanelGates(run.expected, run.stored, run.store), failure("unverified-logs"), String(change));
  }
});

test("stored receipts and replayed results cannot enter the live checker", async () => {
  const run = await storedRun({ gates: [contracts] });
  const { stored: { receipts: [receipt] }, expected, store, live } = run;
  const replayed = await replayPanelGates(expected, run.stored, store);
  const context = { ...expected, gate: contracts };
  assert.equal((await verifyLiveGateReceipt(context, live[0], store)).status, "verified");
  for (const [candidate, reason] of [
    [receipt, "invalid-receipt"],
    [replayed, "invalid-receipt"],
    [replayed.outcomes[0], "invalid-receipt"],
    [replayed.outcomes[0].receipt, "invalid-receipt"],
    [{ ...receipt, kind: "live-gate-receipt" }, "argv-mismatch"],
  ]) {
    assert.deepEqual(await verifyLiveGateReceipt(context, candidate, store), failure(reason));
    const outcome = await classifyExitCodeGateResult(context, candidate, store);
    assert.equal(outcome.reason, "malformed-proof");
  }
  // The separation holds in the other direction as well.
  assert.deepEqual(await replayPanelGates(expected, { ...run.stored, receipts: clone(live) }, store), failure("unbound-receipt"));
});

test("a receipt is bound with the context checked before its logs were read", async () => {
  const { expected, receipt, store } = await memoryGateProofFixture();
  const context = { ...expected, policyDigest: sha256("trusted stored-gate fixture policy"), receiptBindingKey, secrets: [expected.gate.id] };
  const unchanged = await verifyAndDeriveGateReceipt({ ...context }, receipt, store);
  assert.equal(unchanged.status, "verified");
  const get = async id => {
    Object.assign(context, { policyDigest: sha256("other fixture policy"), receiptBindingKey: generateKeySync("hmac", { length: 256 }), secrets: [] });
    return store.get(id);
  };
  assert.deepEqual(await verifyAndDeriveGateReceipt(context, receipt, { get }), unchanged);
});

test("a receipt keeps the secrets hidden that its caller declared before its logs were read", async () => {
  const { expected, receipt, store } = await memoryGateProofFixture();
  const secrets = [expected.gate.id];
  const context = { ...expected, policyDigest: sha256("trusted stored-gate fixture policy"), receiptBindingKey, secrets };
  const get = async id => { secrets.length = 0; return store.get(id); };
  const result = await verifyAndDeriveGateReceipt(context, receipt, { get });
  assert.equal(result.status, "verified");
  assert.equal(result.receipt.gateId, "[REDACTED]");
});

test("a context that exposes its fields through class getters replays like a plain one", async () => {
  const run = await storedRun({ secrets: ["fixture-alpha"] });
  class Context {}
  for (const [field, value] of Object.entries(run.expected)) Object.defineProperty(Context.prototype, field, { get: () => value });
  assert.deepEqual(await replayPanelGates(new Context(), run.stored, run.store), { status: "replayed", outcomes: run.stage.outcomes, missing: [] });
});

test("lists longer than the gate list fail before their entries are read", async () => {
  const run = await storedRun();
  let entriesRead = 0;
  const entry = Object.defineProperty({}, "gateId", { enumerable: true, get: () => { entriesRead += 1; } });
  const oversized = Array(run.expected.gates.length + 1).fill(entry);
  for (const [field, reason] of [["receipts", "unbound-receipt"], ["evidence", "unbound-evidence"], ["findings", "unbound-evidence"]]) {
    assert.deepEqual(await replayPanelGates(run.expected, { ...run.stored, [field]: oversized }, run.store), failure(reason), field);
  }
  assert.equal(entriesRead, 0);
  assert.deepEqual(run.reads, []);
});

test("a large or deeply nested extra value is rejected without being walked", async () => {
  const run = await storedRun();
  let entriesRead = 0;
  const wide = Array(100_000).fill(Object.defineProperty({}, "value", { enumerable: true, get: () => { entriesRead += 1; } }));
  let deep = [];
  for (let depth = 0; depth < 100_000; depth += 1) deep = [deep];
  for (const extra of [wide, deep]) {
    for (const [field, index, reason] of [["receipts", 1, "unbound-receipt"], ["evidence", 0, "unbound-evidence"], ["findings", 0, "unbound-evidence"]]) {
      const entry = run.stored[field][index];
      for (const changed of [{ ...entry, extra }, ...Object.keys(entry).map(key => ({ ...entry, [key]: extra }))]) {
        const stored = { ...run.stored, [field]: run.stored[field].with(index, changed) };
        assert.deepEqual(await replayPanelGates(run.expected, stored, run.store), failure(reason), field);
      }
    }
  }
  assert.equal(entriesRead, 0);
  assert.deepEqual(run.reads, []);
});

test("reading the stored results cannot change the gates they are checked against", async () => {
  const run = await storedRun();
  for (const change of [
    gates => { gates.length = 0; },
    gates => { gates[1].argv.length = 0; },
    gates => { gates[1].id = "other"; },
  ]) {
    const gates = clone(run.expected.gates);
    const empty = { evidence: [], findings: [], get receipts() { change(gates); return []; } };
    assert.deepEqual(await replayPanelGates({ ...run.expected, gates }, empty, run.store), { status: "replayed", outcomes: [], missing: [0, 1, 2] }, String(change));
    const changing = { ...run.stored, get receipts() { change(gates); return run.stored.receipts; } };
    const restored = { ...run.expected, gates: Object.assign(gates, clone(run.expected.gates)) };
    assert.deepEqual(await replayPanelGates(restored, changing, run.store), { status: "replayed", outcomes: run.stage.outcomes, missing: [] }, String(change));
  }
});

test("an invalid context or malformed results fail closed", async () => {
  const run = await storedRun();
  for (const change of [
    { gates: undefined }, { gates: [null] }, { gates: [{ ...audit, argv: undefined }] }, { gates: [types, types] }, { gates: [{ ...audit, argv: [] }] }, { runId: "" }, { attemptId: undefined }, { commit: "abc123" },
    { policyDigest: "policy" }, { receiptBindingKey: "fixture-key" }, { receiptBindingKey: generateKeySync("hmac", { length: 128 }) }, { maxOutputBytes: 0 },
  ]) await assertRejected(run, () => change, "invalid-context");
  assert.deepEqual(await replayPanelGates(undefined, run.stored, run.store), failure("invalid-context"));
  assert.deepEqual(await replayPanelGates(run.expected, run.stored, undefined), failure("invalid-context"));

  const cyclic = [];
  cyclic.push(cyclic);
  for (const stored of [undefined, null, [], {}, { ...run.stored, receipts: {} }, { ...run.stored, evidence: undefined }, { ...run.stored, findings: "[]" }]) {
    assert.deepEqual(await replayPanelGates(run.expected, stored, run.store), failure("invalid-results"));
  }
  assert.deepEqual(await replayPanelGates(run.expected, { ...run.stored, receipts: cyclic }, run.store), failure("unbound-receipt"));
  assert.deepEqual(run.reads, []);
});

test("stored results that cannot be read fail closed instead of throwing", async () => {
  const run = await storedRun();
  const unreadable = () => { throw new Error("unreadable fixture field"); };
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const stored of [
    ...["receipts", "evidence", "findings"].map(field => Object.defineProperty({ ...run.stored }, field, { get: unreadable })),
    { ...run.stored, receipts: [Object.defineProperty({}, "terminal", { enumerable: true, get: unreadable })] },
    { ...run.stored, findings: [Object.defineProperty({ ...run.stored.findings[0] }, "fingerprint", { enumerable: true, get: unreadable })] },
    proxy,
  ]) assert.deepEqual(await replayPanelGates(run.expected, stored, run.store), failure("invalid-results"));
  assert.deepEqual(run.reads, []);
});
