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
