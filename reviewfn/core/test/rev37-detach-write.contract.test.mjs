import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

import { sha256 } from "../src/canonical.ts";
import { memoryArtifactStore } from "./fixtures/rev37-gate-proof.mjs";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { bindRequirementsArtifact, checkRequirementsArtifact, requirementsRunId } = await import("../src/panel/requirements-artifact.ts");

const source = JSON.parse(readFileSync(new URL("./fixtures/rev37-requirements.json", import.meta.url), "utf8"));

const text = value => typeof value === "string" ? value : JSON.stringify(value, null, 2);

/** Store the slot's output, then the report built from it, as a run does. `change` edits them before they are stored. */
async function fixture(change = () => {}) {
  const { report, ...context } = structuredClone(source);
  const { panelRunId, slotRun } = context;
  report.change = structuredClone(context.change);
  report.runId = requirementsRunId({ panelRunId, slotId: slotRun.slotId, harnessVersion: slotRun.identity.harnessVersion, promptDigest: report.configuration.promptDigest });
  const { requirements, assessments, evidence, findings, inspectedPaths, uninspected } = structuredClone(report);
  const slotOutput = { slotId: slotRun.slotId, attemptId: report.attemptId, output: { requirements, assessments, evidence, findings, inspectedPaths, uninspected, events: [] } };
  for (const requirement of requirements) requirement.extraction = { harness: "slot", promptDigest: "unchecked" };
  change(report, context, slotOutput);
  const { store, retained } = memoryArtifactStore();
  const putReport = value => store.put("review-report", text(value));
  const output = await store.put("panel-slot-output", text(slotOutput));
  Object.assign(slotRun, { outputArtifact: output.id, outputDigest: output.digest });
  return { context, report, store, retained, putReport, artifact: await putReport(report) };
}

async function bound() {
  const parts = await fixture();
  const result = await bindRequirementsArtifact(parts.artifact, parts.context, parts.store);
  assert.equal(result.status, "bound");
  return { ...parts, ...result, inline: parts.report };
}

const skipped = { scope: "src/value.ts", reason: "not reviewed" };
const unknownSource = { scope: "context references", reason: "Unknown sources: issue:9" };
/** Make the slot, and the report built from it, cite a source the context does not have. */
const citeUnknown = (report, _, slotOutput) => {
  for (const { requirements } of [report, slotOutput.output]) requirements[0].sources = [{ sourceId: "issue:9" }];
};
const failure = reason => ({ status: "failed", reason });

test("a stored report binds to its slot run and resolves the inline requirement links", async () => {
  const { binding, context, store, artifact, inline } = await bound();
  assert.equal(binding.artifactId, artifact.id);
  assert.equal(sha256(await store.get(binding.artifactId)), binding.digest);
  assert.equal(binding.slotId, context.slotRun.slotId);

  // A descriptor survives serialization and the detached report carries the same IDs as the inline one.
  const checked = await checkRequirementsArtifact(JSON.parse(JSON.stringify(binding)), binding.digest, context, store);
  assert.equal(checked.status, "bound");
  assert.deepEqual(checked.report, inline);
  const ids = new Set(checked.report.requirements.map(({ id }) => id));
  assert.ok(checked.report.findings.every(({ requirementIds }) => requirementIds.every(id => ids.has(id))));

  const collapsed = { ...context, slotRun: { ...context.slotRun, terminal: "collapsed" } };
  assert.equal((await checkRequirementsArtifact(binding, binding.digest, collapsed, store)).status, "bound");
});

test("a fabricated descriptor cannot stand in for a missing report", async () => {
  const { binding, context, store } = await bound();
  const digest = sha256("fabricated");
  const fabricated = { ...binding, digest, artifactId: `review-report-${digest}` };
  assert.deepEqual(await checkRequirementsArtifact(fabricated, digest, context, store), failure("unavailable"));

  const invalid = [
    undefined, null, "review-report", [], {},
    { ...binding, kind: "other" },
    { ...binding, slotId: "other" },
    { ...binding, slotOutputDigest: digest },
    { ...binding, digest },
    { ...binding, digest: binding.digest.toUpperCase() },
    { ...binding, artifactId: "" },
    { ...binding, artifactId: undefined },
    { ...binding, extra: true },
  ];
  for (const value of invalid) assert.deepEqual(await checkRequirementsArtifact(value, binding.digest, context, store), failure("binding-mismatch"));

  // An ID is only a place to read: nothing is stored there, or the bytes there are not the ones the digest names.
  for (const artifactId of [`panel-report-${binding.digest}`, "../review-report"]) assert.deepEqual(await checkRequirementsArtifact({ ...binding, artifactId }, binding.digest, context, store), failure("unavailable"));
  assert.deepEqual(await checkRequirementsArtifact({ ...binding, artifactId: context.slotRun.outputArtifact }, binding.digest, context, store), failure("digest-mismatch"));
});

test("a binding and a stored copy that agree with each other but not with the trusted digest are refused", async () => {
  const { binding, context, store, inline, putReport } = await bound();
  // The copy says everything the check compares, so only its digest shows that it is not the report the run stored.
  for (const edit of [{ createdAt: "2026-01-01T00:00:00.000Z" }, { coverageReasons: ["Replaced"] }]) {
    const copy = await putReport({ ...inline, ...edit });
    const rewritten = { ...binding, artifactId: copy.id, digest: copy.digest };
    assert.equal((await checkRequirementsArtifact(rewritten, copy.digest, context, store)).status, "bound");
    assert.deepEqual(await checkRequirementsArtifact(rewritten, binding.digest, context, store), failure("binding-mismatch"));
  }
});

test("a check without a trusted digest never falls back to the binding's own", async () => {
  const { binding, context, store } = await bound();
  for (const trusted of [undefined, null, "", "review-report", binding.digest.toUpperCase()]) {
    assert.deepEqual(await checkRequirementsArtifact(binding, trusted, context, store), failure("binding-mismatch"));
  }
});

test("a report binds under whatever ID its store returns", async () => {
  const { artifact, context, store, retained } = await fixture();
  const id = "reviews/0001";
  retained.set(id, await store.get(artifact.id));
  retained.delete(artifact.id);
  const result = await bindRequirementsArtifact({ ...artifact, id }, context, store);
  assert.equal(result.status, "bound");
  assert.equal(result.binding.artifactId, id);
  assert.equal((await checkRequirementsArtifact(result.binding, artifact.digest, context, store)).status, "bound");
});

test("a binding from another run, attempt or change fails", async () => {
  const { binding, context, store } = await bound();
  const { change, slotRun } = context;
  const others = [
    { ...context, panelRunId: "other-run" },
    { ...context, change: { ...change, headCommit: "f".repeat(40) } },
    { ...context, slotRun: { ...slotRun, slotId: "other" } },
    { ...context, slotRun: { ...slotRun, outputDigest: "f".repeat(64) } },
  ];
  for (const other of others) assert.deepEqual(await checkRequirementsArtifact(binding, binding.digest, other, store), failure("binding-mismatch"));
});

test("a descriptor rewritten for this run cannot adopt a report from elsewhere", async () => {
  const cases = [
    report => { report.runId = requirementsRunId({ panelRunId: "other-run", slotId: "requirements", harnessVersion: "1", promptDigest: report.configuration.promptDigest }); },
    report => { report.change.headCommit = "f".repeat(40); },
    report => { report.configuration.promptDigest = "f".repeat(64); },
    report => { report.execution = "failed"; },
    (_, context) => { context.slotRun.identity.harnessVersion = "2"; },
    // The same run ID and change, but another attempt's or an invented output.
    report => { report.requirements[0].id = "R2"; },
    report => { report.requirements.push({ id: "R2" }); },
    report => { report.assessments[0].status = "missing"; },
    report => { report.evidence = []; },
    report => { report.findings = []; },
    report => { delete report.inspectedPaths; },
    (_, __, slotOutput) => { slotOutput.output.uninspected = [skipped]; },
    report => { report.uninspected = [skipped]; },
    report => { report.uninspected = [unknownSource]; },
    (...parts) => { citeUnknown(...parts); parts[0].uninspected = [unknownSource, unknownSource]; },
    (...parts) => { citeUnknown(...parts); parts[0].uninspected = []; },
    report => { report.contextManifestDigest = "f".repeat(64); },
    (report, _, slotOutput) => { delete report.evidence; delete slotOutput.output.evidence; },
    report => { delete report.uninspected; },
    (_, __, slotOutput) => { slotOutput.slotId = "other"; },
    (_, __, slotOutput) => { slotOutput.output = null; },
  ];
  for (const change of cases) {
    const { artifact, context, store } = await fixture(change);
    assert.deepEqual(await bindRequirementsArtifact(artifact, context, store), failure("report-mismatch"));
  }
});

test("the entry report assembly adds for unknown sources does not break the binding", async () => {
  const { artifact, context, store } = await fixture((report, ...parts) => {
    citeUnknown(report, ...parts);
    parts[1].output.uninspected = [skipped];
    report.uninspected = [skipped, unknownSource];
  });
  assert.equal((await bindRequirementsArtifact(artifact, context, store)).status, "bound");
});

test("a report of another attempt fails even when everything it says is the same", async () => {
  // As when test execution failed in one attempt only, which the slot's output does not show.
  const { artifact, context, store } = await fixture((_, __, slotOutput) => { slotOutput.attemptId = "fixture-retry"; });
  assert.deepEqual(await bindRequirementsArtifact(artifact, context, store), failure("report-mismatch"));
});

test("a report or slot output that names no attempt is refused", async () => {
  for (const attemptId of [undefined, null, "", 1]) {
    for (const change of [report => { report.attemptId = attemptId; }, (_, __, slotOutput) => { slotOutput.attemptId = attemptId; }]) {
      const { artifact, context, store } = await fixture(change);
      assert.deepEqual(await bindRequirementsArtifact(artifact, context, store), failure("attempt-missing"));
    }
  }
});

test("a report of another schema version is refused before the slot output is read", async () => {
  for (const schemaVersion of [undefined, 0, 2, "1"]) {
    const { artifact, context, store, retained } = await fixture(report => { report.schemaVersion = schemaVersion; });
    retained.delete(context.slotRun.outputArtifact);
    assert.deepEqual(await bindRequirementsArtifact(artifact, context, store), failure("invalid-report"));
  }
});

test("a number JSON cannot carry is a contradiction, not an exception", async () => {
  const { context, store, putReport, report } = await fixture();
  const artifact = await putReport(text(report).replace('"capturedAt"', '"pullRequest": 1e309, "capturedAt"'));
  assert.deepEqual(await bindRequirementsArtifact(artifact, context, store), failure("report-mismatch"));
});

test("replaced bytes fail the digest and an unreadable object is reported as unavailable", async () => {
  const { binding, context, store, retained, inline } = await bound();
  retained.set(binding.artifactId, Buffer.from(JSON.stringify({ ...inline, requirements: [{ id: "R2" }] })));
  assert.deepEqual(await checkRequirementsArtifact(binding, binding.digest, context, store), failure("digest-mismatch"));
  retained.set(binding.artifactId, "not bytes");
  assert.deepEqual(await checkRequirementsArtifact(binding, binding.digest, context, store), failure("digest-mismatch"));
  retained.delete(binding.artifactId);
  assert.deepEqual(await checkRequirementsArtifact(binding, binding.digest, context, store), failure("unavailable"));
  assert.deepEqual(await checkRequirementsArtifact(binding, binding.digest, context, { get: async () => { throw new Error("offline"); } }), failure("unavailable"));

  const other = await bound();
  other.retained.set(other.context.slotRun.outputArtifact, Buffer.from("{}"));
  assert.deepEqual(await checkRequirementsArtifact(other.binding, other.binding.digest, other.context, other.store), failure("digest-mismatch"));
  other.retained.delete(other.context.slotRun.outputArtifact);
  assert.deepEqual(await checkRequirementsArtifact(other.binding, other.binding.digest, other.context, other.store), failure("unavailable"));
});

test("bytes that are not a requirements report cannot be bound", async () => {
  const { context, store, putReport, report } = await fixture();
  const values = ["", "[]", "null", "{", { ...report, requirements: undefined }, { ...report, requirements: [{ statement: "No ID" }] }, { ...report, configuration: {} }];
  for (const value of values) assert.deepEqual(await bindRequirementsArtifact(await putReport(value), context, store), failure("invalid-report"));
});

test("only a completed slot run with stored output can be bound", async () => {
  const { artifact, context, store } = await fixture();
  for (const terminal of ["failed", "canceled", "quota_exhausted", "timed_out", "malformed", "void"]) {
    assert.deepEqual(await bindRequirementsArtifact(artifact, { ...context, slotRun: { ...context.slotRun, terminal } }, store), failure("slot-not-completed"));
  }
  const { outputDigest: _outputDigest, ...unstored } = context.slotRun;
  assert.deepEqual(await bindRequirementsArtifact(artifact, { ...context, slotRun: unstored }, store), failure("slot-output-missing"));
  assert.deepEqual(await bindRequirementsArtifact({ ...artifact, id: "review-report-other" }, context, store), failure("unavailable"));
});
