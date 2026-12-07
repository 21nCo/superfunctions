import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { redactHarnessOutput } from "../src/redaction.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/rev37-structured.json", import.meta.url), "utf8"));
const harness = {
  async run(credential) {
    const output = structuredClone(fixture);
    output.findings[0].title = `Echo ${credential}`;
    output.evidence[0].description = `Echo ${credential}`;
    output.uninspected.push({ scope: "fixture", reason: `Echo ${credential}` });
    output.transcript = `Echo ${credential}`;
    output.events[0].data = { nested: [{ [credential]: `Echo ${credential}` }] };
    return output;
  },
};

for (const credential of ["findings", "title", "kind", "data", "sequence", "completed", "new", "high", "inferred", "mandatory", "implemented", ...fixture.evidence.map(item => item.kind)]) {
  test(`redacts ${credential} in text and free-form data while preserving structured fields`, async () => {
    const raw = await harness.run(credential);
    const output = redactHarnessOutput(raw, [credential]);
    assert.deepEqual(output, {
      ...fixture,
      findings: [{ ...fixture.findings[0], title: "Echo [REDACTED]" }],
      evidence: [{ ...fixture.evidence[0], description: "Echo [REDACTED]" }, ...fixture.evidence.slice(1)],
      uninspected: [{ scope: "fixture", reason: "Echo [REDACTED]" }],
      transcript: "Echo [REDACTED]",
      events: [{ ...fixture.events[0], data: { nested: [{ "[REDACTED]": "Echo [REDACTED]" }] } }],
    });
    assert.equal(raw.events[0].data.nested[0][credential], `Echo ${credential}`);
  });
}

test("redacts unexpected telemetry without granting it the event schema's exemptions", () => {
  const output = redactHarnessOutput({
    ...fixture,
    events: [{ sequence: 1, type: "fixture-credential", data: { value: 1 }, "fixture-credential": "fixture-credential" }],
  }, ["fixture-credential", "1"]);
  assert.deepEqual(output.events, [{ sequence: 1, type: "[REDACTED]", data: { value: "[REDACTED]" }, "[REDACTED]": "[REDACTED]" }]);
  assert.equal(output.assessments[0].confidence, 1);
  assert.equal(output.evidence[0].code.startLine, 1);
});

test("redacts unexpected values in every structured discriminator", () => {
  const credential = "fixture-credential";
  const output = redactHarnessOutput({
    ...fixture,
    requirements: [{ ...fixture.requirements[0], category: credential, classification: credential }],
    assessments: [{ ...fixture.assessments[0], status: credential }],
    evidence: [{ ...fixture.evidence[0], kind: credential }],
    findings: [{ ...fixture.findings[0], severity: credential, basis: credential, lifecycle: credential }],
  }, [credential]);
  assert.deepEqual([
    output.requirements[0].category, output.requirements[0].classification, output.assessments[0].status,
    output.evidence[0].kind, output.findings[0].severity, output.findings[0].basis, output.findings[0].lifecycle,
  ], Array(7).fill("[REDACTED]"));
});

test("handles absent collections and redacts malformed collection entries as free-form data", () => {
  const { requirements, assessments, ...lensOutput } = fixture;
  const credential = "fixture-credential";
  const output = redactHarnessOutput({
    ...lensOutput,
    uninspected: { reason: credential },
    evidence: [credential, null, [{ [credential]: credential }]],
  }, [credential, "null"]);
  assert.deepEqual(output, {
    ...lensOutput,
    requirements: [],
    assessments: [],
    uninspected: [],
    evidence: ["[REDACTED]", "[REDACTED]", [{ "[REDACTED]": "[REDACTED]" }]],
  });
});

test("keeps known references in their typed fields and redacts unknown references and credential echoes", async () => {
  const raw = await harness.run("diff");
  const [code, diff, source, receipt, artifact] = raw.evidence;
  const path = "src/diff.ts";
  const sourceId = "source:fixture";
  const anchor = "L12";
  const receiptId = "test-receipt";
  const artifactDigest = "face".repeat(16);
  const ref = { sourceId, anchor, excerpt: "source" };
  diff.code.path = path;
  code.code.path = "src/unknown-diff.ts";
  source.source = ref;
  receipt.receiptId = receiptId;
  artifact.artifactDigest = artifactDigest;
  raw.evidence.push({ ...artifact, id: "E6", artifactDigest: "face" + "00".repeat(30) });
  raw.requirements[0].sources = [ref, { sourceId: "source:unknown", anchor }];
  raw.assessments[0].waiverReference = ref;
  raw.findings[0].anchor = { ...diff.code, symbol: "diff" };
  raw.inspectedPaths = [path, code.code.path];
  raw.uninspected = [{ scope: path, reason: "diff" }];

  const output = redactHarnessOutput(raw, ["diff", "test", "source", "L12", "face"], {
    paths: new Set([path]),
    sourceIds: new Set([sourceId]),
    sourceAnchor: (id, line) => id === sourceId && line === anchor,
    receiptIds: new Set([receiptId]),
    artifactDigests: new Set([artifactDigest]),
  });
  const redactedRef = { ...ref, excerpt: "[REDACTED]" };
  assert.equal(output.evidence[0].code.path, "src/unknown-[REDACTED].ts");
  assert.equal(output.evidence[1].code.path, path);
  assert.deepEqual(output.evidence[2].source, redactedRef);
  assert.equal(output.evidence[3].receiptId, receiptId);
  assert.equal(output.evidence[4].artifactDigest, artifactDigest);
  assert.equal(output.evidence[5].artifactDigest, "[REDACTED]" + "00".repeat(30));
  assert.deepEqual(output.requirements[0].sources, [redactedRef, { sourceId: "[REDACTED]:unknown", anchor: "[REDACTED]" }]);
  assert.deepEqual(output.assessments[0].waiverReference, redactedRef);
  assert.deepEqual(output.findings[0].anchor, { ...diff.code, symbol: "[REDACTED]" });
  assert.deepEqual(output.inspectedPaths, [path, "src/unknown-[REDACTED].ts"]);
  assert.deepEqual(output.uninspected, [{ scope: path, reason: "[REDACTED]" }]);
  assert.deepEqual(output.events[0].data, { nested: [{ "[REDACTED]": "Echo [REDACTED]" }] });
});
