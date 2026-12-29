import assert from "node:assert/strict";
import { generateKeySync } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

import { sha256 } from "../src/canonical.ts";
import { credentialForms, environmentCredential, namedCredential, plainDiagnostics } from "./fixtures/rev101-credentials.mjs";
import { block, keyBlockForms, keyData, marker } from "./fixtures/rev105-key-blocks.mjs";
import { completedGateReceipt, memoryArtifactStore } from "./fixtures/rev37-gate-proof.mjs";
import { trusted as policyFixtures } from "./fixtures/rev37-gates.mjs";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { checkDisplayGateReceipt } = await import("../src/panel/gate-receipt.ts");
const {
  classifyExitCodeGateResult,
  gateCoverageReason,
  gateEvidenceId,
  gateReceiptId,
} = await import("../src/panel/gates.ts");
const { runPanelGates } = await import("../src/panel/gate-runner.ts");
const { collectRunSecrets, redactArgv, redactDisplayText, redactRetainedLog } = await import("../src/redaction.ts");

const exitFixture = JSON.parse(
  readFileSync(new URL("./fixtures/rev37-exit-gates.json", import.meta.url), "utf8"),
);
const receiptBindingKey = generateKeySync("hmac", { length: 256 });
const policyDigest = sha256("trusted exit-code fixture policy");

function basePolicy(limits = {}) {
  return {
    version: 1,
    requiredCategories: ["correctness", "security"],
    blockingSeverities: ["critical", "high"],
    confidenceThreshold: 0.7,
    sourceAuthority: { acceptedTypes: ["issue"], commentsMayClarify: false, waiverAuthorities: [] },
    limits: {
      maxSources: 10,
      maxContextBytes: 65_536,
      maxDepth: 2,
      testTimeoutMs: 5_000,
      maxOutputBytes: 4_096,
      ...limits,
    },
    retention: { reportDays: 30, transcriptDays: 7, testLogDays: 7 },
  };
}

function liveCompletedReceipt(store, request, exitCode, logs = exitFixture.logs.passed) {
  return completedGateReceipt(store.put, request, exitCode, logs);
}

function liveInterruptedReceipt(request, terminal) {
  return {
    kind: "live-gate-receipt",
    gateId: request.gate.id,
    commit: request.commit,
    runId: request.runId,
    attemptId: request.attemptId,
    argv: [...request.gate.argv],
    terminal,
  };
}

function stageRequest({
  gates = [exitFixture.gates[0]],
  store,
  runGate,
  policy = basePolicy(),
  signal,
  perGateTimeoutMs,
  abortGraceMs,
  verificationTimeoutMs,
  now,
  runId = exitFixture.runId,
  attemptId = exitFixture.attemptId,
  commit = exitFixture.commit,
} = {}) {
  return {
    root: "/fixture/workspace",
    commit,
    gates,
    runId,
    attemptId,
    policyDigest,
    receiptBindingKey,
    policy,
    execution: {
      id: "fixture-isolated",
      run: async () => { throw new Error("legacy execution.run must not be called by gate runner"); },
      ...(runGate ? { runGate } : {}),
    },
    artifacts: store,
    signal,
    perGateTimeoutMs,
    abortGraceMs,
    verificationTimeoutMs,
    now,
  };
}

test("table: classifies zero, nonzero, missing executable, signal, timeout, cancel, malformed proof, and oversized output", async () => {
  const cases = [
    {
      name: "zero exit",
      run: (store, req) => liveCompletedReceipt(store, req, 0, exitFixture.logs.passed),
      check(result) {
        assert.equal(result.coverage, "complete");
        assert.deepEqual(result.coverageReasons, []);
        assert.equal(result.findings.length, 0);
        assert.equal(result.evidence.length, 0);
        assert.equal(result.receipts.length, 1);
        assert.equal(result.outcomes[0].status, "passed");
        assert.equal(result.outcomes[0].exitCode, 0);
        assert.equal(result.outcomes[0].receiptId, gateReceiptId(result.receipts[0]));
      },
    },
    {
      name: "nonzero exit (exit code 7)",
      run: (store, req) => liveCompletedReceipt(store, req, 7, exitFixture.logs.failed),
      check(result) {
        assert.equal(result.coverage, "complete");
        assert.deepEqual(result.coverageReasons, []);
        assert.equal(result.receipts.length, 1);
        assert.equal(result.evidence.length, 1);
        assert.equal(result.findings.length, 1);
        const outcome = result.outcomes[0];
        assert.equal(outcome.status, "failed");
        assert.equal(outcome.exitCode, 7);
        assert.equal(outcome.receiptId, gateReceiptId(result.receipts[0]));
        assert.equal(outcome.evidence.kind, "test");
        assert.equal(outcome.evidence.id, gateEvidenceId(result.receipts[0]));
        assert.equal(outcome.evidence.receiptId, outcome.receiptId);
        assert.equal(outcome.finding.basis, "reproduced");
        assert.equal(outcome.finding.severity, "high");
        assert.equal(outcome.finding.category, "correctness");
        assert.equal(outcome.finding.exitCode, 7);
        assert.deepEqual(outcome.finding.evidenceIds, [outcome.evidence.id]);
        assert.equal(outcome.finding.receiptId, outcome.receiptId);
        assert.equal(outcome.finding.confidence, 1);
        assert.equal(outcome.finding.disposition, "reported");
        // No raw log content echoed into finding text.
        assert.equal(JSON.stringify(outcome.finding).includes(exitFixture.logs.failed.stdout.trim()), false);
      },
    },
    {
      name: "missing executable",
      run: (_store, req) => liveInterruptedReceipt(req, { status: "not-run", reason: "missing-command" }),
      expectedReason: "missing-executable",
    },
    {
      name: "signal termination",
      run: (_store, req) => liveInterruptedReceipt(req, { status: "crashed", reason: "signal" }),
      expectedReason: "signal",
    },
    {
      name: "timeout",
      run: (_store, req) => liveInterruptedReceipt(req, { status: "timed-out" }),
      expectedReason: "timed-out",
      timedOut: true,
    },
    {
      name: "cancel",
      run: (_store, req) => liveInterruptedReceipt(req, { status: "canceled" }),
      expectedReason: "canceled",
      canceled: true,
    },
    {
      name: "malformed proof (null receipt)",
      run: () => null,
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (negative exit code)",
      run: (store, req) => liveCompletedReceipt(store, req, -1, exitFixture.logs.failed),
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (completed terminal with an unexpected field)",
      run: async (store, req) => {
        const live = await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
        return { ...live, terminal: { ...live.terminal, outputLimited: true } };
      },
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (completed terminal with a hidden exit code)",
      run: async (store, req) => {
        const live = await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
        const terminal = Object.defineProperty({ status: "completed" }, "exitCode", { value: 1 });
        return { ...live, terminal };
      },
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (mismatched argv)",
      run: async (store, req) => ({
        ...(await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed)),
        argv: ["fixture-types", "--tampered"],
      }),
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (missing retained stdout)",
      run: async (store, req, retained) => {
        const live = await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
        retained.delete(live.stdout.id);
        return live;
      },
      expectedReason: "malformed-proof",
    },
    {
      name: "malformed proof (tampered retained log digest)",
      run: async (store, req, retained) => {
        const live = await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
        retained.set(live.stdout.id, Buffer.from("tampered stdout bytes"));
        return live;
      },
      expectedReason: "malformed-proof",
    },
    {
      name: "oversized output (adapter reported)",
      run: (_store, req) => liveInterruptedReceipt(req, { status: "output-limited" }),
      expectedReason: "output-limited",
    },
    {
      name: "oversized output (retained logs exceed maxOutputBytes)",
      policy: basePolicy({ maxOutputBytes: 16 }),
      run: (store, req) => liveCompletedReceipt(store, req, 1, { stdout: "a".repeat(10), stderr: "b".repeat(7) }),
      expectedReason: "output-limited",
    },
  ];

  for (const entry of cases) {
    const { store, retained } = memoryArtifactStore();
    const result = await runPanelGates(stageRequest({
      store,
      policy: entry.policy ?? basePolicy(),
      runGate: req => entry.run(store, req, retained),
    }));
    if (entry.check) {
      entry.check(result);
    } else {
      assert.equal(result.coverage, "incomplete", entry.name);
      assert.equal(result.receipts.length, 0, `${entry.name}: no valid receipt`);
      assert.equal(result.evidence.length, 0, `${entry.name}: no valid evidence`);
      assert.equal(result.findings.length, 0, `${entry.name}: no finding`);
      assert.equal(result.outcomes.length, 1, entry.name);
      assert.equal(result.outcomes[0].status, "incomplete", entry.name);
      assert.equal(result.outcomes[0].reason, entry.expectedReason, entry.name);
      assert.deepEqual(result.coverageReasons, [gateCoverageReason("types", entry.expectedReason)], entry.name);
      assert.equal(result.timedOut, Boolean(entry.timedOut), entry.name);
      assert.equal(result.canceled, Boolean(entry.canceled), entry.name);
    }
  }
});

test("exact output boundary passes while exceeding by one byte fails closed as output-limited", async () => {
  const { store } = memoryArtifactStore();
  const exact = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 16 }),
    runGate: req => liveCompletedReceipt(store, req, 2, { stdout: "a".repeat(10), stderr: "b".repeat(6) }),
  }));
  assert.equal(exact.coverage, "complete");
  assert.equal(exact.outcomes[0].status, "failed");
  assert.equal(exact.findings.length, 1);

  const over = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 16 }),
    runGate: req => liveCompletedReceipt(store, req, 2, { stdout: "a".repeat(10), stderr: "b".repeat(7) }),
  }));
  assert.equal(over.coverage, "incomplete");
  assert.equal(over.outcomes[0].status, "incomplete");
  assert.equal(over.outcomes[0].reason, "output-limited");
  assert.equal(over.receipts.length, 0);
  assert.equal(over.findings.length, 0);
});

test("multi-gate policy order preserves execution order, distinct identities, and isolated infrastructure failures", async () => {
  const { store } = memoryArtifactStore();
  const executed = [];
  const gates = [
    policyFixtures[0], // sarif gate: refused without invoking execution adapter
    ...exitFixture.gates,
  ];
  const result = await runPanelGates(stageRequest({
    gates,
    store,
    runGate: async req => {
      executed.push(req.gate.id);
      if (req.gate.id === "types") return liveCompletedReceipt(store, req, 2, exitFixture.logs.failed);
      if (req.gate.id === "contracts") return liveCompletedReceipt(store, req, 2, exitFixture.logs.failed);
      return liveInterruptedReceipt(req, { status: "not-run", reason: "missing-command" });
    },
  }));

  assert.deepEqual(executed, ["types", "contracts", "audit"]);
  assert.equal(result.coverage, "incomplete");
  assert.deepEqual(result.outcomes.map(o => [o.index, o.gateId, o.status]), [
    [0, "lint", "incomplete"],
    [1, "types", "failed"],
    [2, "contracts", "failed"],
    [3, "audit", "incomplete"],
  ]);
  assert.equal(result.outcomes[0].reason, "unsupported-format");
  assert.equal(result.outcomes[3].reason, "missing-executable");
  assert.equal(result.receipts.length, 2);
  assert.equal(result.evidence.length, 2);
  assert.equal(result.findings.length, 2);
  // Distinct identities even when category, severity, and exitCode match.
  assert.notEqual(result.receipts[0].recordDigest, result.receipts[1].recordDigest);
  assert.notEqual(result.outcomes[1].receiptId, result.outcomes[2].receiptId);
  assert.notEqual(result.evidence[0].id, result.evidence[1].id);
  assert.notEqual(result.evidence[0].receiptId, result.evidence[1].receiptId);
  assert.notEqual(result.findings[0].fingerprint, result.findings[1].fingerprint);
  assert.equal(result.findings[0].evidenceIds[0], result.evidence[0].id);
  assert.equal(result.findings[1].evidenceIds[0], result.evidence[1].id);
  assert.equal(result.coverageReasons.length, 2);
});

test("changing the request during a run cannot reach a later gate or its receipt", async () => {
  const { store } = memoryArtifactStore();
  const seen = [];
  const request = stageRequest({
    gates: exitFixture.gates.slice(0, 2),
    store: {
      get(id) {
        Object.assign(request, {
          root: "/fixture/other",
          commit: "c".repeat(40),
          runId: "fixture-other-run",
          attemptId: "fixture-other-attempt",
          policyDigest: sha256("other fixture policy"),
          receiptBindingKey: generateKeySync("hmac", { length: 256 }),
        });
        request.policy.retention.testLogDays = 99;
        return store.get(id);
      },
    },
    runGate: req => {
      seen.push([req.root, req.commit, req.runId, req.attemptId, req.policy.retention.testLogDays]);
      return liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
    },
  });
  const result = await runPanelGates(request);
  const original = ["/fixture/workspace", exitFixture.commit, exitFixture.runId, exitFixture.attemptId, 7];
  assert.deepEqual(seen, [original, original]);
  assert.equal(result.coverage, "complete");
  assert.deepEqual(result.receipts.map(receipt => receipt.commit), [exitFixture.commit, exitFixture.commit]);
  assert.equal(result.receipts[0].policyDigest, result.receipts[1].policyDigest);
});

test("distinct gate identities remain separate when credentials in untrusted declarations redact identically", async () => {
  const secretOne = ["fixture", "alpha", "cred"].join("-");
  const secretTwo = ["fixture", "beta", "cred"].join("-");
  const skOne = ["sk", secretOne].join("-");
  const skTwo = ["sk", secretTwo].join("-");
  const gates = [
    { id: skOne, argv: ["fixture-check", "--token", secretOne], format: "exit-code", category: `Bearer ${secretOne}`, severity: "high", scope: "all" },
    { id: skTwo, argv: ["fixture-check", "--token", secretTwo], format: "exit-code", category: `Bearer ${secretTwo}`, severity: "high", scope: "all" },
  ];
  const { store } = memoryArtifactStore();
  const result = await runPanelGates(stageRequest({
    gates,
    store,
    runId: `token ${secretOne}`,
    attemptId: `Bearer ${secretTwo}`,
    runGate: req => liveCompletedReceipt(store, req, 1, exitFixture.logs.failed),
  }));

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secretOne), false);
  assert.equal(serialized.includes(secretTwo), false);
  assert.equal(result.findings.length, 2);
  assert.equal(result.receipts[0].gateId, "[REDACTED]");
  assert.equal(result.receipts[1].gateId, "[REDACTED]");
  assert.notEqual(result.receipts[0].recordDigest, result.receipts[1].recordDigest);
  assert.notEqual(result.findings[0].fingerprint, result.findings[1].fingerprint);
  assert.notEqual(result.evidence[0].id, result.evidence[1].id);
  assert.notEqual(result.evidence[0].receiptId, result.evidence[1].receiptId);
});

test("runner-enforced timeout abandons an unresponsive adapter within abortGraceMs and skips remaining gates", async () => {
  const { store } = memoryArtifactStore();
  const started = [];
  let sawAbort = false;
  const before = Date.now();
  const result = await runPanelGates(stageRequest({
    gates: exitFixture.gates.slice(0, 2),
    store,
    policy: basePolicy({ testTimeoutMs: 45 }),
    abortGraceMs: 15,
    runGate: req => {
      started.push(req.gate.id);
      req.signal?.addEventListener("abort", () => { sawAbort = true; }, { once: true });
      return new Promise(() => {});
    },
  }));
  const elapsed = Date.now() - before;

  assert.equal(sawAbort, true);
  assert.deepEqual(started, ["types"]);
  assert.equal(result.coverage, "incomplete");
  assert.equal(result.timedOut, true);
  assert.equal(result.canceled, false);
  assert.equal(result.receipts.length, 0);
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.outcomes.map(o => [o.gateId, o.status, o.reason]), [
    ["types", "incomplete", "timed-out"],
    ["contracts", "incomplete", "timed-out"],
  ]);
  assert.ok(elapsed < 500, `expected bounded abandonment, elapsed=${elapsed}ms`);
});

test("runner-enforced timeout classifies adapter-returned canceled receipt as timed-out, not canceled", async () => {
  const { store } = memoryArtifactStore();
  const result = await runPanelGates(stageRequest({
    gates: [exitFixture.gates[0]],
    store,
    policy: basePolicy({ testTimeoutMs: 40 }),
    abortGraceMs: 15,
    runGate: req => new Promise(resolve => {
      req.signal?.addEventListener("abort", () => {
        resolve(liveInterruptedReceipt(req, { status: "canceled" }));
      }, { once: true });
    }),
  }));

  assert.equal(result.timedOut, true);
  assert.equal(result.canceled, false);
  assert.equal(result.outcomes[0].status, "incomplete");
  assert.equal(result.outcomes[0].reason, "timed-out");
  assert.equal(result.receipts.length, 0);
});

test("bounded verification abandons a hung artifact store read within the deadline and emits no receipt", async () => {
  const { store } = memoryArtifactStore();
  let releaseHang;
  const hungStore = {
    async get(id) {
      return new Promise(resolve => { releaseHang = () => resolve(store.get(id)); });
    },
  };
  const before = Date.now();
  const result = await runPanelGates(stageRequest({
    gates: [exitFixture.gates[0]],
    store: hungStore,
    policy: basePolicy({ testTimeoutMs: 200 }),
    verificationTimeoutMs: 25,
    abortGraceMs: 10,
    runGate: req => liveCompletedReceipt(store, req, 1, exitFixture.logs.failed),
  }));
  const elapsed = Date.now() - before;
  releaseHang?.();

  assert.equal(result.coverage, "incomplete");
  assert.equal(result.timedOut, true);
  assert.equal(result.receipts.length, 0);
  assert.equal(result.findings.length, 0);
  assert.equal(result.outcomes[0].status, "incomplete");
  assert.equal(result.outcomes[0].reason, "timed-out");
  assert.ok(elapsed < 500, `expected bounded verification timeout, elapsed=${elapsed}ms`);
});

test("stage deadline exhaustion stops later gates and skips verification when no budget remains", async () => {
  const { store, reads } = memoryArtifactStore();
  let tick = 1_000;
  const started = [];
  const result = await runPanelGates(stageRequest({
    gates: exitFixture.gates.slice(0, 2),
    store,
    policy: basePolicy({ testTimeoutMs: 100 }),
    now: () => tick,
    runGate: async req => {
      started.push(req.gate.id);
      tick = 1_100; // consumes entire stage deadline before verification
      return liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
    },
  }));

  assert.deepEqual(started, ["types"]);
  assert.deepEqual(reads, []);
  assert.equal(result.timedOut, true);
  assert.equal(result.receipts.length, 0);
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.outcomes.map(o => [o.gateId, o.reason]), [
    ["types", "timed-out"],
    ["contracts", "timed-out"],
  ]);
});

test("caller cancellation aborts mid-run, refuses late completed receipts, and skips remaining gates", async () => {
  const { store } = memoryArtifactStore();
  const controller = new AbortController();
  const started = [];
  const result = await runPanelGates(stageRequest({
    gates: exitFixture.gates,
    store,
    signal: controller.signal,
    abortGraceMs: 15,
    runGate: async req => {
      started.push(req.gate.id);
      if (req.gate.id === "types") return liveCompletedReceipt(store, req, 0, exitFixture.logs.passed);
      controller.abort();
      // Even if the adapter returns a completed receipt after cancellation, it must be refused.
      return liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
    },
  }));

  assert.deepEqual(started, ["types", "contracts"]);
  assert.equal(result.coverage, "incomplete");
  assert.equal(result.canceled, true);
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].gateId, "types");
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.outcomes.map(o => [o.gateId, o.status, o.status === "incomplete" ? o.reason : o.exitCode]), [
    ["types", "passed", 0],
    ["contracts", "incomplete", "canceled"],
    ["audit", "incomplete", "canceled"],
  ]);
});

test("untrusted mutations, throwing adapters, legacy adapters, and invalid budgets fail closed without leaks", async () => {
  const secret = ["fixture", "err", "secret"].join("-");
  const { store, reads } = memoryArtifactStore();

  // 1. Adapter throwing an error with a secret message never leaks the message or emits a receipt.
  const thrown = await runPanelGates(stageRequest({
    store,
    runGate: async () => { throw new Error(`Bearer ${secret}`); },
  }));
  assert.equal(thrown.coverage, "incomplete");
  assert.equal(thrown.outcomes[0].reason, "crashed");
  assert.equal(thrown.receipts.length, 0);
  assert.equal(JSON.stringify(thrown).includes(secret), false);

  // 2. ExecutionAdapter without runGate never falls back to legacy execution.run.
  const legacy = await runPanelGates(stageRequest({ store }));
  assert.equal(legacy.coverage, "incomplete");
  assert.equal(legacy.outcomes[0].reason, "unsupported-adapter");
  assert.equal(legacy.receipts.length, 0);

  // 3. Adapter mutating request.policy.limits.maxOutputBytes cannot bypass retained log budget.
  const mutated = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 10 }),
    runGate: async req => {
      req.policy.limits.maxOutputBytes = 10_000_000;
      return liveCompletedReceipt(store, req, 1, { stdout: "x".repeat(20), stderr: "" });
    },
  }));
  assert.equal(mutated.outcomes[0].status, "incomplete");
  assert.equal(mutated.outcomes[0].reason, "output-limited");
  assert.equal(mutated.receipts.length, 0);

  // 4. Invalid budgets, duplicate gate IDs, and malformed context fail before calling adapter or reading logs.
  let adapterCalls = 0;
  const badConfigs = [
    stageRequest({ store, policy: basePolicy({ testTimeoutMs: 0 }), runGate: async () => { adapterCalls++; return null; } }),
    stageRequest({ store, policy: basePolicy({ testTimeoutMs: 2_147_483_648 }), runGate: async () => { adapterCalls++; return null; } }),
    stageRequest({ store, policy: basePolicy({ maxOutputBytes: 0 }), runGate: async () => { adapterCalls++; return null; } }),
    stageRequest({ store, abortGraceMs: -1, runGate: async () => { adapterCalls++; return null; } }),
    stageRequest({ store, commit: "not-a-commit", runGate: async () => { adapterCalls++; return null; } }),
    stageRequest({ store, gates: [exitFixture.gates[0], exitFixture.gates[0]], runGate: async () => { adapterCalls++; return null; } }),
  ];
  for (const cfg of badConfigs) {
    const failed = await runPanelGates(cfg);
    assert.equal(failed.coverage, "incomplete");
    assert.equal(failed.receipts.length, 0);
    assert.equal(failed.findings.length, 0);
    assert.ok(failed.coverageReasons.length > 0);
  }
  assert.equal(adapterCalls, 0);
  assert.equal(reads.length, 1); // only the single stdout probe from case #3 before overflow

  // 5. Direct classifier rejects display receipts (preventing unverified/tampered stored-receipt bypass).
  const direct = await classifyExitCodeGateResult(
    {
      gate: exitFixture.gates[0],
      runId: exitFixture.runId,
      attemptId: exitFixture.attemptId,
      policyDigest,
      commit: exitFixture.commit,
      receiptBindingKey,
      maxOutputBytes: 4_096,
    },
    { kind: "display-gate-receipt" },
    store,
  );
  assert.equal(direct.status, "incomplete");
  assert.equal(direct.reason, "malformed-proof");
});

test("retained output cap is enforced directly without text-based redaction credits", async () => {
  const { store } = memoryArtifactStore();
  // Literal "token [REDACTED]" is 16 bytes; under a 15-byte cap it must not receive a synthetic byte credit.
  const result = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 15 }),
    runGate: req => liveCompletedReceipt(store, req, 1, { stdout: "token [REDACTED]", stderr: "" }),
  }));
  assert.equal(result.coverage, "incomplete");
  assert.equal(result.outcomes[0].status, "incomplete");
  assert.equal(result.outcomes[0].reason, "output-limited");
  assert.equal(result.receipts.length, 0);
  assert.equal(result.findings.length, 0);
});

test("forged Uint8Array byteLength and custom iterators cannot bypass retained output budgets", async () => {
  const { store, retained } = memoryArtifactStore();
  const realBytes = Buffer.from("x".repeat(32));
  const digest = sha256(realBytes);
  const forgedSize = new Uint8Array(realBytes);
  Object.defineProperty(forgedSize, "byteLength", { get: () => 1 });
  retained.set(`test-stdout-${digest}`, forgedSize);

  const spoofedLength = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 16 }),
    runGate: async req => ({ ...(await liveCompletedReceipt(store, req, 1)), stdout: { id: `test-stdout-${digest}`, digest } }),
  }));
  assert.equal(spoofedLength.outcomes[0].status, "incomplete");
  assert.equal(spoofedLength.outcomes[0].reason, "output-limited");
  assert.equal(spoofedLength.receipts.length, 0);

  // Custom Symbol.iterator yielding extra bytes is never invoked by snapshot copying.
  let iteratorCalled = false;
  const smallBytes = Buffer.from("ok\n");
  const smallDigest = sha256(smallBytes);
  const customIter = new Uint8Array(smallBytes);
  Object.defineProperty(customIter, Symbol.iterator, {
    value: function* () {
      iteratorCalled = true;
      for (let i = 0; i < 64; i++) yield 65;
    },
  });
  retained.set(`test-stdout-${smallDigest}`, customIter);

  const iterResult = await runPanelGates(stageRequest({
    store,
    policy: basePolicy({ maxOutputBytes: 16 }),
    runGate: async req => ({ ...(await liveCompletedReceipt(store, req, 1)), stdout: { id: `test-stdout-${smallDigest}`, digest: smallDigest } }),
  }));
  assert.equal(iteratorCalled, false);
  assert.equal(iterResult.outcomes[0].status, "failed");
});

test("monotonic stage clock, step-deadline enforcement, abandonment isolation, and abort forwarding fail closed", async () => {
  // 1. Backward clock jump fails closed immediately and never launches subsequent gates.
  {
    const { store } = memoryArtifactStore();
    let tick = 1_000;
    const started = [];
    const backwardStore = {
      async get(id) {
        const bytes = await store.get(id);
        if (started.length === 1) tick = 500; // step clock backwards during gate 1 verification
        return bytes;
      },
    };
    const result = await runPanelGates(stageRequest({
      gates: exitFixture.gates.slice(0, 2),
      store: backwardStore,
      policy: basePolicy({ testTimeoutMs: 100 }),
      abortGraceMs: 0,
      now: () => tick,
      runGate: async req => {
        started.push(req.gate.id);
        tick = 1_050;
        return liveCompletedReceipt(store, req, 0, exitFixture.logs.passed);
      },
    }));
    assert.deepEqual(started, ["types"]);
    assert.equal(result.timedOut, true);
    assert.equal(result.receipts.length, 0);
    assert.deepEqual(result.outcomes.map(o => [o.gateId, o.reason]), [
      ["types", "timed-out"],
      ["contracts", "timed-out"],
    ]);
  }

  // 2. Abandoned execution under perGateTimeoutMs stops launching later gates even when stage time remains.
  {
    const { store } = memoryArtifactStore();
    const started = [];
    const result = await runPanelGates(stageRequest({
      gates: exitFixture.gates.slice(0, 2),
      store,
      policy: basePolicy({ testTimeoutMs: 500 }),
      perGateTimeoutMs: 25,
      abortGraceMs: 10,
      runGate: req => {
        started.push(req.gate.id);
        return new Promise(() => {});
      },
    }));
    assert.deepEqual(started, ["types"]);
    assert.equal(result.timedOut, true);
    assert.equal(result.receipts.length, 0);
    assert.deepEqual(result.outcomes.map(o => [o.gateId, o.reason]), [
      ["types", "timed-out"],
      ["contracts", "timed-out"],
    ]);
  }

  // 3. Synchronous overrun past perGateTimeoutMs or verificationTimeoutMs before timers fire is rejected.
  {
    const { store } = memoryArtifactStore();
    let tick = 1_000;
    const execOverrun = await runPanelGates(stageRequest({
      gates: [exitFixture.gates[0]],
      store,
      policy: basePolicy({ testTimeoutMs: 500 }),
      perGateTimeoutMs: 50,
      now: () => tick,
      runGate: async req => {
        tick += 50; // reaches per-gate step deadline synchronously without yielding to timers
        return liveCompletedReceipt(store, req, 0, exitFixture.logs.passed);
      },
    }));
    assert.equal(execOverrun.timedOut, true);
    assert.equal(execOverrun.outcomes[0].reason, "timed-out");
    assert.equal(execOverrun.receipts.length, 0);

    tick = 2_000;
    const slowVerifyStore = {
      async get(id) {
        tick += 40; // exceeds verificationTimeoutMs synchronously without yielding to timers
        return store.get(id);
      },
    };
    const verifyOverrun = await runPanelGates(stageRequest({
      gates: [exitFixture.gates[0]],
      store: slowVerifyStore,
      policy: basePolicy({ testTimeoutMs: 500 }),
      verificationTimeoutMs: 30,
      now: () => tick,
      runGate: req => liveCompletedReceipt(store, req, 1, exitFixture.logs.failed),
    }));
    assert.equal(verifyOverrun.timedOut, true);
    assert.equal(verifyOverrun.outcomes[0].reason, "timed-out");
    assert.equal(verifyOverrun.receipts.length, 0);
    assert.equal(verifyOverrun.findings.length, 0);
  }

  // 4. Queued microtask abort with zero grace never invokes runGate.
  {
    const { store } = memoryArtifactStore();
    const controller = new AbortController();
    let invoked = false;
    queueMicrotask(() => controller.abort());
    const result = await runPanelGates(stageRequest({
      gates: [exitFixture.gates[0]],
      store,
      signal: controller.signal,
      abortGraceMs: 0,
      runGate: async req => {
        invoked = true;
        return liveCompletedReceipt(store, req, 0, exitFixture.logs.passed);
      },
    }));
    assert.equal(invoked, false);
    assert.equal(result.canceled, true);
    assert.equal(result.outcomes[0].reason, "canceled");
    assert.equal(result.receipts.length, 0);
  }

  // 5. Earlier abort listener calling stopImmediatePropagation cannot block cancellation forwarding.
  {
    const { store } = memoryArtifactStore();
    const controller = new AbortController();
    controller.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    let childAborted = false;
    const result = await runPanelGates(stageRequest({
      gates: [exitFixture.gates[0]],
      store,
      signal: controller.signal,
      abortGraceMs: 15,
      runGate: req => new Promise(resolve => {
        req.signal?.addEventListener("abort", () => {
          childAborted = true;
          resolve(liveInterruptedReceipt(req, { status: "canceled" }));
        }, { once: true });
        queueMicrotask(() => controller.abort());
      }),
    }));
    assert.equal(childAborted, true);
    assert.equal(result.canceled, true);
    assert.equal(result.outcomes[0].reason, "canceled");
    assert.equal(result.receipts.length, 0);
  }
});

test("mutating interrupted receipt terminal reason after snapshot cannot alter classification", async () => {
  const { store } = memoryArtifactStore();
  let reads = 0;
  const terminal = { status: "not-run" };
  Object.defineProperty(terminal, "reason", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? "launch-failed" : "missing-command";
    },
  });
  const result = await runPanelGates(stageRequest({
    gates: [exitFixture.gates[0]],
    store,
    runGate: async req => ({ ...liveInterruptedReceipt(req, terminal), terminal }),
  }));
  assert.equal(reads, 1);
  assert.equal(result.outcomes[0].status, "incomplete");
  assert.equal(result.outcomes[0].reason, "not-run");
});

test("explicit secrets, key-value flags, and overlapping markers are redacted across receipts, findings, and categories", async () => {
  const passVal = ["fixture", "pass", "val"].join("-");
  const explicitVal = ["fixture", "custom", "secret"].join("-");
  const overlapVal = ["sample", "overlap", "val"].join("-");
  const { store } = memoryArtifactStore();
  const gates = [
    {
      ...exitFixture.gates[0],
      id: `gate-${explicitVal}`,
      argv: ["fixture-audit", `--api-key=${explicitVal}`, "--password", passVal],
      category: `password=${passVal} api_key:${explicitVal}`,
    },
    {
      ...exitFixture.gates[1],
      id: "overlap-cat",
      argv: ["fixture-overlap", "--check"],
      category: `token fixture-token ${overlapVal}`,
    },
  ];
  const liveByGate = new Map();
  const result = await runPanelGates({
    ...stageRequest({
      gates,
      store,
      runGate: async req => {
        const live = await liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
        liveByGate.set(req.gate.id, live);
        return live;
      },
    }),
    secrets: [explicitVal],
  });

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(passVal), false);
  assert.equal(serialized.includes(explicitVal), false);
  assert.equal(serialized.includes(overlapVal), false);
  assert.equal(result.findings.length, 2);
  assert.equal(result.receipts[0].gateId, "gate-[REDACTED]");
  assert.equal(result.findings[0].gateId, "gate-[REDACTED]");
  assert.equal(result.findings[0].category, "password=[REDACTED] api_key:[REDACTED]");
  assert.equal(result.findings[1].category, "token [REDACTED] [REDACTED]");

  // checkDisplayGateReceipt matches the same secrets-redacted display receipt.
  const corroborated = await checkDisplayGateReceipt(
    result.receipts[0],
    {
      gate: gates[0],
      runId: exitFixture.runId,
      attemptId: exitFixture.attemptId,
      policyDigest,
      commit: exitFixture.commit,
      receiptBindingKey,
      secrets: [explicitVal],
    },
    liveByGate.get(gates[0].id),
    store,
  );
  assert.equal(corroborated, true);
});

test("authorization schemes, short --token values, and multi-word credential argv are fully redacted", async () => {
  const basicCred = Buffer.from("fixture-user:fixture-pass").toString("base64");
  const shortTok = "test!x";
  const spacedPass = "alpha bravo charlie";
  const digestResp = "test-digest";
  const { store } = memoryArtifactStore();
  const gates = [
    {
      ...exitFixture.gates[0],
      id: "auth-header",
      argv: ["curl", "-fsS", "-H", `Authorization: Basic ${basicCred}`, "https://example.invalid/check"],
      category: `Authorization: Digest username="u", response="${digestResp}"`,
    },
    {
      ...exitFixture.gates[1],
      id: "short-token",
      argv: ["gh", "--token", shortTok, "--password", spacedPass, "status"],
      category: `Authorization: Bearer ${shortTok}`,
    },
  ];
  let forwardedSecrets;
  const result = await runPanelGates({
    ...stageRequest({
      gates,
      store,
      runGate: async req => {
        forwardedSecrets = req.secrets;
        return liveCompletedReceipt(store, req, 1, exitFixture.logs.failed);
      },
    }),
    secrets: ["explicit-fixture-secret"],
  });

  const serialized = JSON.stringify(result);
  for (const leak of [basicCred, shortTok, "alpha", "bravo", "charlie", digestResp]) {
    assert.equal(serialized.includes(leak), false, `expected ${leak} to be redacted`);
  }
  assert.deepEqual(forwardedSecrets, ["explicit-fixture-secret"]);
  assert.deepEqual(result.receipts[0].command, ["curl", "-fsS", "-H", "Authorization: [REDACTED]", "https://example.invalid/check"]);
  assert.equal(result.findings[0].category, "Authorization: [REDACTED]");
  assert.deepEqual(result.receipts[1].command, ["gh --token [REDACTED] --password [REDACTED] status"]);
  assert.equal(result.findings[1].category, "Authorization: [REDACTED]");
});

test("authorization header credentials crossing argv boundaries stay out of receipt and finding text", async () => {
  const credential = "test-header-value";
  const gate = {
    ...exitFixture.gates[0],
    argv: ["fixture-check", "-H", "Authorization: Bearer", credential, "fixture-target"],
  };
  const { store } = memoryArtifactStore();
  const result = await runPanelGates(stageRequest({
    gates: [gate],
    store,
    runGate: req => liveCompletedReceipt(store, req, 1),
  }));
  assert.equal(result.coverage, "complete");
  assert.equal(result.receipts[0].command.join(" "), "fixture-check -H Authorization: [REDACTED] fixture-target");
  assert.equal(result.findings.length, 1);
  assert.equal(result.evidence.length, 1);
  assert.equal(JSON.stringify(result).includes(credential), false);
});

test("nested credential assignments share a mask and preserve the next diagnostic", () => {
  const diagnostic = "token=secret=token=" + "fixture".repeat(2_048) + " exit=1";
  assert.equal(redactDisplayText(diagnostic), "token=[REDACTED] exit=1");
  assert.equal(redactDisplayText("token=secret= 'test nested value' exit=1"), "token=[REDACTED] [REDACTED]");
});

test("credential assignments mask the full literal value in the receipt and finding", async () => {
  const assignments = [
    ["--password=", "test first test-tail"],
    ["-token=", "test second test-suffix"],
    ["PASSWORD=", "test password phrase"],
    ["--client-secret=", "test private phrase"],
    ["Cookie: ", "theme=test-dark; session=test-session-value"],
  ];
  const command = ["fixture-check", ...assignments.map(([prefix, value]) => prefix + value), "fixture-target"];
  const gate = {
    ...exitFixture.gates[0],
    argv: command,
  };
  const { store } = memoryArtifactStore();
  const result = await runPanelGates(stageRequest({
    gates: [gate],
    store,
    runGate: req => liveCompletedReceipt(store, req, 1),
  }));
  const display = [command[0], ...assignments.map(([prefix]) => prefix + "[REDACTED]"), command.at(-1)].join(" ");
  assert.equal(result.receipts[0].command.join(" "), display);
  for (const field of [result.evidence[0].description, result.findings[0].trigger]) {
    assert.ok(field.includes(display));
  }
});

test("text redaction masks a Cookie header through the end of its line", () => {
  const diagnostic = "Cookie: theme=test-dark; session=test-session-value\r\nexit=1";
  assert.equal(redactDisplayText(diagnostic), "Cookie: [REDACTED]\r\nexit=1");
});

test("gate categories redact explicit values with whitespace at either edge", async () => {
  const leading = "\t test-category-leading";
  const trailing = "test-category-trailing \t";
  const gate = { ...exitFixture.gates[0], category: `${leading} correctness ${trailing}` };
  const { store } = memoryArtifactStore();
  const result = await runPanelGates({
    ...stageRequest({ gates: [gate], store, runGate: req => liveCompletedReceipt(store, req, 1) }),
    secrets: [leading, trailing],
  });
  const finding = result.findings[0];
  assert.equal(finding.category, "[REDACTED] correctness [REDACTED]");
  assert.ok(finding.impact.includes(finding.category));
});

for (const [name, value, tail] of [
  ["an escaped delimiter", String.raw`"test\"private tail"`, "private tail"],
  ["adjacent quoted segments", String.raw`'test-alpha'\''test-bravo'`, "test-bravo"],
]) {
  test(`gate findings redact category assignments with ${name}`, async () => {
    const gate = { ...exitFixture.gates[0], category: `password=${value} correctness` };
    const { store } = memoryArtifactStore();
    const { findings: [finding] } = await runPanelGates(stageRequest({
      gates: [gate], store, runGate: req => liveCompletedReceipt(store, req, 1),
    }));
    assert.equal(finding.category, "password=[REDACTED]");
    assert.ok(finding.impact.includes(finding.category));
    assert.ok(!finding.impact.includes(tail));
  });
}

for (const { name, argv, display } of [
  {
    name: "quoted credential flags inside shell commands",
    argv: ["sh", "-c", String.raw`fixture-check --cookie 'theme=test-dark; session=test-session' --password "test\"private phrase" fixture-target`],
    display: "sh -c fixture-check --cookie [REDACTED]",
  },
  ...[
    ["adjacent single-quoted segments", "password", String.raw`'test-alpha'\''test-bravo'`],
    ["a double-quoted segment and a suffix", "password", '"test-alpha"test-bravo'],
    ["an escaped space", "password", String.raw`test-alpha\ test-bravo`],
    ["quotes inside an unquoted word", "cookie", 'theme="test-dark mode"'],
  ].map(([name, flag, value]) => ({
    name,
    argv: ["sh", "-c", `fixture-check --${flag} ${value} fixture-target`, "next-argument"],
    display: `sh -c fixture-check --${flag} [REDACTED] next-argument`,
  })),
  {
    name: "unclosed quoted flags up to the end of their argument",
    argv: ["sh", "-c", 'fixture-check --password "test private phrase', '"fixture-target"'],
    display: 'sh -c fixture-check --password [REDACTED] "fixture-target"',
  },
  {
    name: "credential assignments split across literal arguments",
    argv: ["fixture-check", "Cookie:", "theme=test-dark; session=test-session", "password:", "test private phrase", "fixture-target"],
    display: "fixture-check Cookie: [REDACTED] password: [REDACTED] fixture-target",
  },
]) {
  test(`gate receipts and findings redact ${name}`, async () => {
    const gate = { ...exitFixture.gates[0], argv };
    const { store } = memoryArtifactStore();
    const result = await runPanelGates(stageRequest({
      gates: [gate], store, runGate: req => liveCompletedReceipt(store, req, 1),
    }));
    assert.equal(result.receipts[0].command.join(" "), display);
    for (const field of [result.evidence[0].description, result.findings[0].trigger]) {
      assert.ok(field.includes(display));
    }
  });
}

test("text redaction masks quoted flag values and preserves following diagnostics", () => {
  const diagnostic = String.raw`fixture-check --cookie 'theme=test-dark; session=test-session' --password "test\\" fixture-target`;
  assert.equal(redactDisplayText(diagnostic), "fixture-check --cookie [REDACTED]");
  const unclosed = 'fixture-check --password "test private phrase';
  const laterRecords = '\r\nexit=1\nmissing "fixture-file.txt"';
  assert.equal(redactDisplayText(unclosed + laterRecords), "fixture-check --password [REDACTED]" + laterRecords);
});

test("published credential assignments cannot reach into another line", () => {
  for (const text of ['password=\n"fixture.txt"', "password\r\n=fixture-detail"]) {
    assert.equal(redactDisplayText(text), text);
  }
});

test("dense credential matches coalesce and excess disjoint spans mask the diagnostic", () => {
  const diagnostic = "token=".repeat(200_000) + "fixture exit=1";
  assert.equal(redactDisplayText(diagnostic), "token=[REDACTED] exit=1");
  const repetitive = "x".repeat(2_000_000);
  assert.equal(redactDisplayText(`begin ${repetitive} end`, ["xxxx"]), "begin [REDACTED] end");
  const disjoint = "test-credential ".repeat(70_000);
  assert.equal(redactDisplayText(disjoint, ["test-credential"]), "[REDACTED]");
});

test("overlapping explicit values preserve the credential marker separator", () => {
  const value = " test-credential ending";
  assert.equal(redactDisplayText(`Bearer${value} exit=1`, [value]), "Bearer [REDACTED] exit=1");
});

test("verification does not start the second log read once the first read exhausts the deadline", async () => {
  const { store } = memoryArtifactStore();
  let now = 0;
  let reads = 0;
  const result = await runPanelGates(stageRequest({
    store: {
      get(id) {
        reads += 1;
        now += 50;
        return store.get(id);
      },
    },
    verificationTimeoutMs: 50,
    now: () => now,
    runGate: req => liveCompletedReceipt(store, req, 1),
  }));
  assert.equal(reads, 1);
  assert.equal(result.outcomes[0].reason, "timed-out");
  assert.equal(result.receipts.length, 0);
});

test("finding fingerprints correlate across attempts while evidence identifies the exact attempt", async () => {
  const { store } = memoryArtifactStore();
  const runGate = req => liveCompletedReceipt(store, req, 1, { ...exitFixture.logs.failed, stderr: req.attemptId });
  const first = await runPanelGates(stageRequest({ store, runGate, attemptId: "test-first-attempt" }));
  const second = await runPanelGates(stageRequest({ store, runGate, attemptId: "test-second-attempt" }));
  assert.equal(first.findings[0].fingerprint, second.findings[0].fingerprint);
  assert.notEqual(first.findings[0].receiptId, second.findings[0].receiptId);
  assert.notEqual(first.evidence[0].id, second.evidence[0].id);
});

test("masked gate fingerprints correlate across independently keyed runs in the same policy order", async () => {
  const credential = "fixture-private-gate";
  const gate = { ...exitFixture.gates[0], id: ["sk", credential].join("-"), category: `Bearer ${credential}` };
  const { store } = memoryArtifactStore();
  const runGate = req => liveCompletedReceipt(store, req, 1);
  const first = await runPanelGates(stageRequest({ gates: [gate], store, runGate, runId: "test-first-run" }));
  const second = await runPanelGates({
    ...stageRequest({ gates: [gate], store, runGate, runId: "test-second-run" }),
    receiptBindingKey: generateKeySync("hmac", { length: 256 }),
  });
  assert.equal(first.findings[0].gateId, "[REDACTED]");
  assert.equal(first.findings[0].fingerprint, second.findings[0].fingerprint);
  assert.notEqual(first.findings[0].receiptId, second.findings[0].receiptId);
});

test("own __proto__ receipt fields, mutated context caps, and pre-invocation deadline expiry fail closed", async () => {
  // 1. An own __proto__ carrying binding fields cannot satisfy missing own fields on the receipt.
  {
    const { store } = memoryArtifactStore();
    const real = await liveCompletedReceipt(store, {
      commit: exitFixture.commit,
      gate: exitFixture.gates[0],
      runId: exitFixture.runId,
      attemptId: exitFixture.attemptId,
    }, 0, exitFixture.logs.passed);
    const forged = {};
    Object.defineProperty(forged, "__proto__", {
      enumerable: true,
      value: {
        kind: real.kind,
        gateId: real.gateId,
        runId: real.runId,
        attemptId: real.attemptId,
        commit: real.commit,
        argv: real.argv,
        terminal: real.terminal,
        stdout: real.stdout,
        stderr: real.stderr,
      },
    });
    const outcome = await classifyExitCodeGateResult(
      {
        gate: exitFixture.gates[0],
        runId: exitFixture.runId,
        attemptId: exitFixture.attemptId,
        policyDigest,
        commit: exitFixture.commit,
        receiptBindingKey,
        maxOutputBytes: 4096,
      },
      forged,
      store,
    );
    assert.equal(outcome.status, "incomplete");
    assert.equal(outcome.reason, "malformed-proof");
  }

  // 2. Raising expected.maxOutputBytes inside artifacts.get cannot admit an oversized log.
  {
    const { store } = memoryArtifactStore();
    const live = await liveCompletedReceipt(store, {
      commit: exitFixture.commit,
      gate: exitFixture.gates[0],
      runId: exitFixture.runId,
      attemptId: exitFixture.attemptId,
    }, 1, { stdout: "x".repeat(32), stderr: "" });
    const mutableContext = {
      gate: exitFixture.gates[0],
      runId: exitFixture.runId,
      attemptId: exitFixture.attemptId,
      policyDigest,
      commit: exitFixture.commit,
      receiptBindingKey,
      maxOutputBytes: 16,
    };
    const mutatingStore = {
      async get(id) {
        mutableContext.maxOutputBytes = 1024;
        return store.get(id);
      },
    };
    const outcome = await classifyExitCodeGateResult(mutableContext, live, mutatingStore);
    assert.equal(outcome.status, "incomplete");
    assert.equal(outcome.reason, "output-limited");
  }

  // 3. Step deadline expiring before the queued invocation microtask runs never calls runGate.
  {
    const { store } = memoryArtifactStore();
    let tick = 1_000;
    let invoked = false;
    let calls = 0;
    const result = await runPanelGates(stageRequest({
      gates: [exitFixture.gates[0]],
      store,
      policy: basePolicy({ testTimeoutMs: 500 }),
      perGateTimeoutMs: 50,
      abortGraceMs: 0,
      now: () => {
        calls += 1;
        // 1: startedAt (1000), 2: execStart (1000), 3: settleWithinGrace entry (1000), 4: microtask check (1060)
        if (calls >= 4) tick = 1_060;
        return tick;
      },
      runGate: async req => {
        invoked = true;
        return liveCompletedReceipt(store, req, 0, exitFixture.logs.passed);
      },
    }));
    assert.equal(invoked, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.outcomes[0].reason, "timed-out");
    assert.equal(result.receipts.length, 0);
  }
});

for (const exitCode of [0, 7]) {
  test(`a completed receipt with exit ${exitCode} that also carries a cleanup field is malformed`, async () => {
    const { store } = memoryArtifactStore();
    const result = await runPanelGates(stageRequest({
      store,
      runGate: async req => ({ ...(await liveCompletedReceipt(store, req, exitCode)), cleanup: { container: "unconfirmed" } }),
    }));
    assert.equal(result.coverage, "incomplete");
    assert.equal(result.outcomes[0].reason, "malformed-proof");
    assert.deepEqual([result.receipts, result.evidence, result.findings], [[], [], []]);
  });
}

test("display redaction works as an array callback and ignores secrets that are not a list", () => {
  assert.deepEqual(["Bearer test-credential", "exit=1"].map(redactDisplayText), ["Bearer [REDACTED]", "exit=1"]);
  assert.deepEqual([["fixture-check", "--password", "test-value"], ["exit=1"]].map(redactArgv), [["fixture-check --password [REDACTED]"], ["exit=1"]]);
});

for (const { argv, display } of [
  { argv: ["env", "DB_PASSWORD=test-password", "fixture-check"], display: "env DB_PASSWORD=[REDACTED] fixture-check" },
  { argv: ["env", "GITHUB_TOKEN=test-value", "fixture-check"], display: "env GITHUB_TOKEN=[REDACTED] fixture-check" },
  { argv: ["fixture-check", "--client-secret", "test-value", "fixture-target"], display: "fixture-check --client-secret [REDACTED] fixture-target" },
  { argv: ["sh", "-c", "fixture-check --db_password test-value fixture-target"], display: "sh -c fixture-check --db_password [REDACTED] fixture-target" },
  { argv: ["fixture-check", "HTTP_AUTHORIZATION: Basic", "test-value", "fixture-target"], display: "fixture-check HTTP_AUTHORIZATION: [REDACTED] fixture-target" },
  { argv: ["sh", "-c", 'fixture-check "--client-secret" test-value fixture-target'], display: 'sh -c fixture-check "--client-secret" [REDACTED] fixture-target' },
  { argv: ["fixture-check", "--oidc.client-secret", "test-value", "fixture-target"], display: "fixture-check --oidc.client-secret [REDACTED] fixture-target" },
  { argv: ["fixture-check", "--no-cookie", "fixture-target"], display: "fixture-check --no-cookie fixture-target" },
  { argv: ["fixture-check", "--skip-client-secret", "fixture-target"], display: "fixture-check --skip-client-secret fixture-target" },
]) {
  test(`gate receipts and findings show ${display}`, async () => {
    const { store } = memoryArtifactStore();
    const result = await runPanelGates(stageRequest({
      gates: [{ ...exitFixture.gates[0], argv }], store, runGate: req => liveCompletedReceipt(store, req, 1),
    }));
    assert.equal(result.receipts[0].command.join(" "), display);
    for (const field of [result.evidence[0].description, result.findings[0].trigger]) assert.ok(field.includes(display));
  });
}

for (const [name, prefix, suffix] of [["assignment", "a_".repeat(40_000), " password="], ["flag", "--" + "a-".repeat(40_000), "secret "]]) {
  test(`a credential ${name} with a long repetitive name is masked within a second`, () => {
    const before = performance.now();
    const shown = redactDisplayText(`${prefix}${suffix}test-value`);
    const elapsed = performance.now() - before;
    assert.ok(shown === `${prefix}${suffix}[REDACTED]`, "expected only the value to be masked");
    assert.ok(elapsed < 1_000, `elapsed=${elapsed}ms`);
  });
}

test("text redaction masks whole headers whose names have an underscore prefix", () => {
  const diagnostic = "HTTP_AUTHORIZATION: Basic test-value\nHTTP_COOKIE: theme=test-dark; session=test-session-value\nexit=1";
  assert.equal(redactDisplayText(diagnostic), "HTTP_AUTHORIZATION: [REDACTED]\nHTTP_COOKIE: [REDACTED]\nexit=1");
});

test("text redaction masks flag values after an opening quote or bracket", () => {
  assert.equal(redactDisplayText("missing (--client-secret test-value) exit=1"), "missing (--client-secret [REDACTED] exit=1");
  assert.equal(redactDisplayText(String.raw`run [\"--oidc.client-secret\" test-value exit=1`), String.raw`run [\"--oidc.client-secret\" [REDACTED] exit=1`);
});

const credentialSurfaces = {
  display: redactDisplayText,
  command: (text, secrets, argv = [text]) => redactArgv(argv, secrets).join(" "),
  retainedLog: redactRetainedLog,
};
const address = (credential, rest) => ["postgresql://" + credential, rest].join("@");
const escapedValue = 'fixture-"quoted"/value\\with\nline';
const lineForms = [
  ["a quoted name with a nested assignment", '{"token":"password=x","pin":"9999"}', '{"token":[REDACTED]'],
  ["a quoted name with a nested header", '{"credentials":"Cookie: sid=test-session","sid":"test-session"}', '{"credentials":[REDACTED]'],
  ["a quoted name with a quote inside its value", '{"password":"test"private phrase","exit":1}', '{"password":[REDACTED]'],
  ["a quoted name with an unquoted value", '{"password":test-private-value,"exit":1}', '{"password":[REDACTED]'],
  ["a quoted name inside an encoded message", String.raw`{"message":"request failed {\"password\":\"test-value\"}"}`, String.raw`{"message":"request failed {\"password\":[REDACTED]`],
  ["a single-quoted name", "{ 'secretKey' : 'test value', exit: 1 }", "{ 'secretKey' : [REDACTED]"],
  ["an address without a host", `connect ${address("app:test-pass", "/orders?host=/x")} failed`, `connect ${address("app:[REDACTED]", "/orders?host=/x")} failed`],
  ["an address password with at signs", `connect ${address("app:test@private@value", "db.example.test/orders")} failed`, `connect ${address("app:[REDACTED]", "db.example.test/orders")} failed`],
  ["an address password with an apostrophe", `connect ${address("app:test'o-value", "db.example.test")} failed`, `connect ${address("app:[REDACTED]", "db.example.test")} failed`],
  ["an address password with a slash", `connect ${address("app:test/private", "db.example.test")} failed`, `connect ${address("app:[REDACTED]", "db.example.test")} failed`],
  ["an address password with an at sign and a slash", `connect ${address("app:test@private/value", "db.example.test/orders")} failed`, `connect ${address("app:[REDACTED]", "db.example.test/orders")} failed`],
  ["an address password with angle brackets", `connect ${address("app:test<private>value", "db.example.test")} failed`, `connect ${address("app:[REDACTED]", "db.example.test")} failed`],
  ["an address password that starts with an angle bracket", `connect ${address("alice:<test-private>", "db.example.test")} failed`, `connect ${address("alice:[REDACTED]", "db.example.test")} failed`],
  ["an address password that starts with a hash sign", `connect ${address("alice:#test-private", "db.example.test")} failed`, `connect ${address("alice:[REDACTED]", "db.example.test")} failed`],
  ["an address password that starts with a question mark", `connect ${address("alice:?test-private", "db.example.test")} failed`, `connect ${address("alice:[REDACTED]", "db.example.test")} failed`],
  ["an address with an email user", `connect ${address("test@example.test:test-pass", "db.example.test")} failed`, `connect ${address("test@example.test:[REDACTED]", "db.example.test")} failed`],
  ["an assignment before a quote", 'size 5 " password=" my private value"', 'size 5 " password=[REDACTED]'],
  ["a flag before a quote", 'size 5 " --password " my private value"', 'size 5 " --password [REDACTED]'],
  ["a quoted flag inside a sentence", 'Expected "--passphrase" to be absent.', 'Expected "--passphrase" [REDACTED] be absent.'],
  ["a header with an equals sign", "Cookie=theme=test-dark; session=test-session", "Cookie=[REDACTED]"],
];
const deeperLineForms = [
  ["a nested object", '{\n  "credentials": {\n    "login": {\n      "value": "test-value"\n    }\n  },\n  "exit": 1\n}', '{\n  "credentials": [REDACTED]\n  },\n  "exit": 1\n}'],
  ["a list", '  "token": [\r\n    "test-one",\r\n\r\n    "test-two"\r\n  ],\r\n  "exit": 1', '  "token": [REDACTED]\r\n  ],\r\n  "exit": 1'],
  ["a list of objects", '"credentials": [{\n  "value": "test-value"\n}]', '"credentials": [REDACTED]\n}]'],
  ["a value on the next line", '{\n  "password":\n    "test-value",\n  "exit": 1\n}', '{\n  "password":[REDACTED]\n  "exit": 1\n}'],
  ["a second name at the end of the line", '{"token": "test-one", "password":\n  "test-two"\n}', '{"token": [REDACTED]\n}'],
  ["an object that never closes", '"credentials": {\n\t"value": "test-value"\nfixture failed\n  detail', '"credentials": [REDACTED]\nfixture failed\n  detail'],
  ["an object at the end of the text", '"credentials": {\n  "value": "test-value"\n', '"credentials": [REDACTED]\n'],
  ["following lines of the same depth", '  "password":\n  "fixture failed"\n  "exit": 1', '  "password":\n  "fixture failed"\n  "exit": 1'],
  ["an object with text after its bracket", '{"credentials": {"login":"test-value"\n{"message":"fixture failed"}\nnext line', '{"credentials": [REDACTED]\n{"message":"fixture failed"}\nnext line'],
];
const longKeyBlocks = {
  "opening markers": `${marker("BEGIN")}\n`,
  "opening markers in one line": `${marker("BEGIN")}\\n`,
  "opening markers with key data": `${marker("BEGIN")}\n12:00:01 ${keyData[0]}\nfixture failed\n`,
  "closed blocks": `${block().join("\n")}\n`,
};
const longDeeperLines = {
  "many opening lines": ['"password": {\n'.repeat(12_000), 12_000],
  "deeper opening lines": [Array.from({ length: 560 }, (_, depth) => " ".repeat(depth) + '"password": {\n').join(""), 1],
  "deep indentation": [" ".repeat(80_000) + '"password": {\n' + " ".repeat(80_001) + '"test-value"\n', 1],
  "many deeper lines": ['"password": {\n' + '  "test-value",\n'.repeat(10_000), 1],
  "many empty lines": ['"password": {\n' + "\n".repeat(160_000), 1],
};

for (const [surface, redact] of Object.entries(credentialSurfaces)) {
  test(`${surface} hides the shared credential forms and keeps plain diagnostics`, () => {
    const secrets = [namedCredential, environmentCredential];
    for (const { input, expected, commandExpected, argv } of credentialForms) {
      assert.equal(redact(input, secrets, argv), surface === "command" ? commandExpected ?? expected : expected, input);
    }
    for (const input of plainDiagnostics) {
      // Literal argv intentionally masks beyond newlines inside the same value argument.
      if (surface !== "command" || !input.includes("\n")) assert.equal(redact(input, secrets), input);
    }
  });

  for (const [name, input, expected] of [...lineForms, ...deeperLineForms, ...keyBlockForms]) {
    test(`${surface} hides the value of ${name}`, () => assert.equal(redact(input, []), expected));
  }

  test(`${surface} keeps addresses without a password`, () => {
    for (const text of ["http://localhost:4873/@fixture/package", "http://[::1]:4873/@fixture/package", "https://example.test:443/help",
      "http://localhost:8080/a@b", "https://example.com/a:b@c", "https://example.com/?mail=a@b.example",
      ...["<", ">"].map(end => ["https://example.com:8080", "mail", "b.example"].join(end).replace(`mail${end}`, "mail@")),
      ...[":8080?mail=a", ":8080#a", ":8080/a", ":/a"].map(rest => ["https://example.com" + rest, "b.example"].join("@"))]) {
      assert.equal(redact(text, []), text);
    }
  });

  test(`${surface} keeps public keys and certificates`, () => {
    for (const label of ["PUBLIC KEY", "RSA PUBLIC KEY", "CERTIFICATE"]) {
      const text = [...block(label), "exit=1"].join("\n");
      assert.equal(redact(text, []), text);
    }
  });

  test(`${surface} hides a known value that is repeated with JSON escapes`, () => {
    const once = JSON.stringify({ message: `before ${escapedValue} after` });
    const unicode = `before ${[...escapedValue].map(character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")).join("")} after`;
    for (const text of [once, JSON.stringify({ message: once }), once.replaceAll("/", String.raw`\/`), unicode]) {
      assert.match(redact(text, [escapedValue]), /before \[REDACTED\] after/);
      assert.ok(!redact(text, [escapedValue]).includes("quoted"));
    }
  });

  test(`${surface} hides a known value without special characters in plain and encoded text`, () => {
    const plain = `before ${namedCredential} after`;
    const once = JSON.stringify({ message: `"${plain}"` });
    for (const text of [plain, once, JSON.stringify({ message: once })]) {
      assert.equal(redact(text, [namedCredential]), text.replace(namedCredential, "[REDACTED]"));
    }
  });

  for (const [ending, lines, tail] of [["a line continuation", 3_277, "docker run \\\n"], ["many backslashes", 6_600, "\\".repeat(512)],
    ["a line continuation, close to the display limit,", 65_000, "docker run \\\n"]]) {
    test(`${surface} keeps a log with many known values that ends with ${ending}`, () => {
      const line = shown => `value ${shown} ok\n`;
      const result = redact(line(namedCredential).repeat(lines) + tail, [namedCredential]);
      assert.ok(result === line("[REDACTED]").repeat(lines) + tail, "expected only the known values to be masked");
    });
  }

  test(`${surface} hides a known value in 160 KB of JSON escapes within a second`, () => {
    for (const escapes of [String.raw`\\\"`.repeat(40_000), "\\" + "u005c".repeat(32_000) + " ", "\\".repeat(160_000)]) {
      const started = performance.now();
      const result = redact(escapes + JSON.stringify(escapedValue), [escapedValue]);
      assert.ok(performance.now() - started < 1_000);
      assert.ok(result.endsWith("[REDACTED]\"") && !result.includes("quoted"));
    }
  });

  for (const [form, prefix] of [["assignment", "a_".repeat(81_920) + " DB_PASSWORD="], ["flag", "--" + "a-".repeat(81_920) + "private-key "]]) {
    test(`${surface} masks a 160 KiB repetitive ${form} within a second`, () => {
      const started = performance.now();
      const result = redact(prefix + "test-credential-value", []);
      assert.ok(result === prefix + "[REDACTED]", "expected only the value to be masked");
      assert.ok(performance.now() - started < 1_000);
    });
  }

  for (const [name, text] of Object.entries(longKeyBlocks)) {
    test(`${surface} hides 160 KB of ${name} within a second`, () => {
      const started = performance.now();
      const result = redact(text.repeat(Math.ceil(163_840 / text.length)), []);
      // The usual duration is below 100 ms, so the limit is a wide distance away.
      assert.ok(performance.now() - started < 1_000);
      assert.ok(result.includes("[REDACTED]") && !result.includes("BEGIN") && !result.includes("testKeyData"));
    });
  }

  for (const [name, [text, masks]] of Object.entries(longDeeperLines)) {
    test(`${surface} hides ${name} of 160 KB within a second`, () => {
      const started = performance.now();
      const result = redact(text, []);
      assert.ok(performance.now() - started < 1_000);
      assert.equal(result.split("[REDACTED]").length - 1, masks);
      assert.ok(!result.includes("test-value"));
    });
  }
}

test("command arguments hide a value that follows a name at the end of an argument", () => {
  for (const [argv, expected] of [
    [["fixture", "access_key=password=", "my private phrase"], "fixture access_key=[REDACTED] [REDACTED]"],
    [["fixture", "passphrase=", "my private phrase", "next"], "fixture passphrase= [REDACTED] next"],
    [["fixture", "--secret-key", "my private phrase", "next"], "fixture --secret-key [REDACTED] next"],
    [["fixture", "-proxy-authorization", ': <a b="test-value', "next"], "fixture -proxy-authorization [REDACTED] next"],
  ]) {
    assert.equal(redactArgv(argv).join(" "), expected);
  }
});

test("command arguments hide a block that is split over several arguments", () => {
  assert.equal(redactArgv(["fixture", "--file", ...block(), "next"]).join(" "), "fixture --file [REDACTED] next");
});

test("command arguments hide an open block behind a flag as one value, whatever follows it", () => {
  for (const flag of ["--private-key", "--password", "--token", "-api-key"]) {
    for (const tail of [[], ["test+Data=="], ["value test+Data=="], [keyData[1], "test"]]) {
      for (const rest of [["--verbose"], ["next", "report.txt"], ["--output", "report.txt", "a b c"]]) {
        const value = [marker("BEGIN"), ...(tail.length ? [keyData[0]] : []), ...tail].join("\n");
        assert.equal(redactArgv(["deploy", flag, value, ...rest]).join(" "), ["deploy", flag, "[REDACTED]", ...rest].join(" "));
      }
    }
    assert.equal(redactArgv(["deploy", flag, `${marker("BEGIN")}\nvalue`, "--verbose"]).join(" "), `deploy ${flag} [REDACTED] --verbose`);
  }
});

test("command arguments keep what follows an open block that is split over several arguments", () => {
  const rest = ["--output", "report.txt"];
  for (const argv of [[marker("BEGIN"), ...keyData], [...marker("BEGIN").split(" "), ...keyData], [`${marker("BEGIN")}\n${keyData.join("\n")}`]]) {
    assert.equal(redactArgv(["fixture", "--file", ...argv, ...rest]).join(" "), "fixture --file [REDACTED] --output report.txt");
  }
});

test("command arguments that end with a backslash take about as long as other arguments", () => {
  // Compared on the same machine, so its speed does not matter. The ratio is below 2, and grows with every further layer of escapes.
  const secrets = Array.from({ length: 60 }, (_, index) => `test-known-value-${index}`);
  const fastest = { "\\": Infinity, "/": Infinity };
  for (let run = 0; run < 3; run += 1) {
    for (const argument of Object.keys(fastest)) {
      const argv = Array.from({ length: 8_000 }, () => argument);
      const started = performance.now();
      const result = redactArgv(argv, secrets);
      fastest[argument] = Math.min(fastest[argument], performance.now() - started);
      assert.ok(result.join(" ") === argv.join(" "), "expected the arguments to stay unchanged");
    }
  }
  assert.ok(fastest["\\"] < 4 * fastest["/"], `${fastest["\\"]} ms against ${fastest["/"]} ms`);
});

test("gate displays hide environment values under every credential name", async () => {
  const names = ["PRIVATE_KEY", "ACCESSKEY", "PASSPHRASE", "PASSWD", "CREDENTIALS", "PASSWORD"];
  const environment = Object.fromEntries(names.map((name, index) => [`FIXTURE_${name}`, `test-environment-value-${index}`]));
  const values = Object.values(environment);
  const { store } = memoryArtifactStore();
  const gate = { ...exitFixture.gates[0], argv: ["fixture-check", ...values], category: `check ${values[0]}` };
  const result = await runPanelGates({
    ...stageRequest({ gates: [gate], store, runGate: req => liveCompletedReceipt(store, req, 1) }),
    secrets: collectRunSecrets({ ...environment, FIXTURE_NAME: "test-plain-value" }),
  });
  assert.equal(result.findings[0].category, "check [REDACTED]");
  assert.equal(result.receipts[0].command.join(" "), `fixture-check ${values.map(() => "[REDACTED]").join(" ")}`);
  assert.ok(values.every(value => !JSON.stringify(result).includes(value)));
});
