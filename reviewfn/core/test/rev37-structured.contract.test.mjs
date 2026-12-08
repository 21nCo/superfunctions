import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { sourceReferenceChecker } from "../src/context/source-references.ts";
import { DEFAULT_POLICY } from "../src/defaults.ts";
import { createSlotIdDigest, redactHarnessOutput, verifyHarnessReferences } from "../src/redaction.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/rev37-structured.json", import.meta.url), "utf8"));
const context = JSON.parse(readFileSync(new URL("./fixtures/rev37-source-context.json", import.meta.url), "utf8"));
const maskedIdPattern = /^\[REDACTED\]~[a-f\d]{64}$/;
const maskedPathPattern = /^\/\[REDACTED\]~[a-f\d]{64}$/;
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

for (const credential of ["findings", "title", "kind", "data", "sequence", "completed", "new", "high", "inferred", "behavior", "mandatory", "implemented", ...fixture.evidence.map(item => item.kind)]) {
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

test("only verified identity leaves can retain the fixture credential", async () => {
  const raw = JSON.parse(readFileSync(new URL("./fixtures/rev37-redaction.json", import.meta.url), "utf8"));
  const [source] = context.sources;
  const { code, receiptId, artifactDigest } = raw.evidence[0];
  const [inspectedPath] = raw.inspectedPaths;
  const [{ scope }] = raw.uninspected;
  const secrets = ["fixture"];
  const { signal } = new AbortController();
  const verified = await verifyHarnessReferences(raw, secrets, {
    anchor: async anchor => anchor.commit === code.commit && anchor.path === code.path && anchor.startLine === 1,
    path: async path => path === inspectedPath,
  }, signal);
  assert.deepEqual(getEventListeners(signal, "abort"), []);
  const output = redactHarnessOutput(raw, secrets, {
    ...verified,
    source: sourceReferenceChecker(context, DEFAULT_POLICY),
    sourceContent: id => id === source.id ? source.content : undefined,
    scopes: new Set([scope]),
    receiptIds: new Set([receiptId]),
    artifactDigests: new Set([artifactDigest]),
  });
  const retained = new Map(Object.entries({
    "requirements.0.sources.0.sourceId": source.id,
    "assessments.0.waiverReference.sourceId": source.id,
    "evidence.0.source.sourceId": source.id,
    "evidence.0.receiptId": receiptId,
    "evidence.0.artifactDigest": artifactDigest,
    "inspectedPaths.0": inspectedPath,
    "uninspected.0.scope": scope,
  }));
  function checkLeaves(value, path = []) {
    if (typeof value === "string") {
      if (secrets.some(credential => value.includes(credential))) {
        const field = path.join(".");
        assert.equal(value, retained.get(field), field);
        retained.delete(field);
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) checkLeaves(child, [...path, key]);
    }
  }
  checkLeaves(output);
  assert.equal(retained.size, 0);
  assert.deepEqual(output.events[0].data, { "[REDACTED]": ["[REDACTED]"] });
  assert.equal(output.assessments[0].requirementId, output.requirements[0].id);
  assert.deepEqual(output.findings[0].evidenceIds, [output.evidence[0].id]);
});

test("keeps known references in their typed fields and redacts unknown references and credential echoes", async () => {
  const raw = await harness.run("diff");
  const [code, diff, source, receipt, artifact] = raw.evidence;
  const changed = "src/diff.ts";
  const unchanged = "test/value.test.ts";
  const missing = "test/missing.test.ts";
  const { id: sourceId, content } = context.sources[0];
  const anchor = "L12";
  const receiptId = "test-receipt";
  const artifactDigest = "face".repeat(16);
  const excerpt = "Add a test\r\nKeep the fixture";
  const ref = { sourceId, anchor, excerpt };
  const badExcerpt = { ...ref, excerpt: "Other test" };
  const unusedAnchor = { ...ref, anchor: "test label" };
  const badSymbol = { ...code.code, path: unchanged, symbol: "diffMissing" };
  diff.code.path = changed;
  code.code = { ...code.code, path: unchanged, symbol: "diffLines" };
  source.source = ref;
  receipt.receiptId = receiptId;
  artifact.artifactDigest = artifactDigest;
  raw.evidence.push(
    { ...artifact, id: "E6", artifactDigest: "face" + "00".repeat(30) },
    { ...code, id: "E7", code: badSymbol },
    { ...code, id: "E8", code: { ...code.code, path: missing } },
    { ...code, id: "E9", code: { path: unchanged, commit: code.code.commit, symbol: "diffLines" } },
    { ...code, id: "E10", code: { ...code.code, symbol: "unchangedSymbol" } },
    { ...code, id: "E11", code: { ...code.code, endLine: 2 } },
  );
  const cleanExcerpt = { ...ref, anchor: "test label", excerpt: "Fixture heading" };
  raw.requirements[0].sources = [
    { ...ref, anchor: "L1" }, { ...ref, anchor: "L4-6" },
    { ...ref, anchor: "L2", excerpt: excerpt + "\r\n" },
    badExcerpt, { sourceId: "source:unknown", anchor }, cleanExcerpt,
  ];
  raw.assessments[0].waiverReference = unusedAnchor;
  raw.findings[0].anchor = { ...code.code };
  raw.inspectedPaths = [changed, unchanged, missing];
  raw.uninspected = [{ scope: unchanged, reason: "diff" }];

  const secrets = ["diff", "test", "source", "L12", "face"];
  // The adapter checks for the symbol anywhere in the file, while the harness cites line 1.
  const files = new Map([[changed, "changed"], [unchanged, "unchangedSymbol();\nfunction diffLines() {}"]]);
  const verifyAnchor = async ({ commit, path, startLine, endLine, symbol }) => commit === "fixture-head" && files.has(path)
    && (symbol ? files.get(path).includes(symbol) : startLine !== undefined && endLine === undefined);
  assert.equal(await verifyAnchor(code.code), true);
  const verified = await verifyHarnessReferences(raw, secrets, {
    anchor: verifyAnchor,
    path: async path => files.has(path),
  });
  const sourceValid = sourceReferenceChecker(context, DEFAULT_POLICY);
  const output = redactHarnessOutput(raw, secrets, {
    ...verified,
    source: sourceValid,
    sourceContent: id => id === sourceId ? content : undefined,
    receiptIds: new Set([receiptId]),
    artifactDigests: new Set([artifactDigest]),
  });
  const storedAnchor = output.evidence[0].code;
  assert.equal(await verifyAnchor(storedAnchor), false);
  assert.match(storedAnchor.commit, maskedIdPattern);
  assert.equal(storedAnchor.symbol, "[REDACTED]Lines");
  assert.equal(output.evidence[1].code.path, changed);
  const firstPassage = { sourceId, anchor: "L2-L3" };
  assert.deepEqual(output.evidence[2].source, firstPassage);
  assert.equal(output.evidence[3].receiptId, receiptId);
  assert.equal(output.evidence[4].artifactDigest, artifactDigest);
  assert.match(output.evidence[5].artifactDigest, maskedIdPattern);
  assert.equal(output.evidence[6].code.symbol, "[REDACTED]Missing");
  assert.match(output.evidence[6].code.commit, maskedIdPattern);
  assert.match(output.evidence[7].code.path, maskedPathPattern);
  assert.match(output.evidence[8].code.path, maskedPathPattern);
  assert.equal(output.evidence[8].code.symbol, "[REDACTED]Lines");
  assert.deepEqual(output.evidence[9].code, raw.evidence[9].code);
  assert.deepEqual(output.evidence[10].code, { ...output.evidence[8].code, startLine: 1, endLine: 2 });
  const [first, covering, trailingNewline, rejectedExcerpt, unknownSource, unusedLocator] = output.requirements[0].sources;
  assert.deepEqual([first, covering, trailingNewline], [firstPassage, { sourceId, anchor: "L4-6" }, firstPassage]);
  assert.deepEqual(unusedLocator, { ...cleanExcerpt, anchor: "[REDACTED] label" });
  for (const rejected of [rejectedExcerpt, unknownSource]) {
    assert.match(rejected.sourceId, maskedIdPattern);
    assert.equal(rejected.excerpt, undefined);
    assert.equal(sourceValid(rejected), false);
  }
  assert.deepEqual(output.assessments[0].waiverReference, firstPassage);
  const sources = output.requirements[0].sources.slice(0, 3);
  assert.ok([output.evidence[2].source, ...sources, output.assessments[0].waiverReference].every(sourceValid));
  for (const sourceContent of [undefined, () => "Fixture heading"]) {
    const withoutPassage = redactHarnessOutput(raw, secrets, { source: sourceValid, sourceContent });
    const rejected = withoutPassage.evidence[2].source;
    assert.match(rejected.sourceId, maskedIdPattern);
    assert.equal(rejected.excerpt, undefined);
    assert.equal(sourceValid(rejected), false);
  }
  assert.equal(output.findings.length, raw.findings.length);
  assert.deepEqual(output.findings[0].anchor, storedAnchor);
  assert.deepEqual(output.findings[0].evidenceIds, raw.findings[0].evidenceIds);
  assert.deepEqual(output.inspectedPaths, [changed, unchanged, output.evidence[7].code.path]);
  assert.deepEqual(output.uninspected, [{ scope: unchanged, reason: "[REDACTED]" }]);
  assert.deepEqual(output.events[0].data, { nested: [{ "[REDACTED]": "Echo [REDACTED]" }] });
});

test("redacts colliding IDs without changing link targets or resolving a dangling reference", () => {
  const raw = structuredClone(fixture);
  const ids = ["item-title", "item-diff", "item-[REDACTED]", "item-[REDACTED]~1"];
  const dangling = "item-source";
  raw.evidence = ids.map(id => ({ ...raw.evidence[0], id, description: id }));
  raw.requirements = ids.slice(0, 2).map((id, index) => ({ ...raw.requirements[0], id, dependencies: index ? [ids[0]] : [] }));
  raw.assessments = ids.slice(0, 2).map(id => ({ ...raw.assessments[0], requirementId: id, evidenceIds: [id] }));
  raw.findings = ids.slice(0, 2).map(id => ({ ...raw.findings[0], fingerprint: id, requirementIds: [id], evidenceIds: [id, dangling] }));

  const secrets = ["title", "diff", "source"];
  const slotIdDigest = createSlotIdDigest();
  const redactSlot = slot => redactHarnessOutput(slot, secrets, {}, slotIdDigest);
  const output = redactSlot(raw);
  const evidenceIds = output.evidence.map(item => item.id);
  const requirementIds = output.requirements.map(item => item.id);
  for (const [index, id] of requirementIds.entries()) {
    const unkeyedDigest = createHash("sha256").update(JSON.stringify(ids[index])).digest("hex");
    assert.equal(id.includes(unkeyedDigest), false, "a stored ID must not expose the raw ID's unkeyed digest");
  }
  assert.equal(new Set(evidenceIds).size, ids.length);
  assert.deepEqual(evidenceIds.slice(2), ids.slice(2));
  assert.deepEqual(output.evidence.slice(0, 2).map(item => item.description), Array(2).fill("item-[REDACTED]"));
  assert.equal(new Set(requirementIds).size, 2);
  assert.equal(new Set(output.findings.map(item => item.fingerprint)).size, 2);
  assert.doesNotMatch(JSON.stringify([evidenceIds, requirementIds]), /title|diff/);
  assert.deepEqual(output.requirements[1].dependencies, [requirementIds[0]]);
  for (const [index, finding] of output.findings.entries()) {
    assert.deepEqual(finding.requirementIds, [requirementIds[index]]);
    assert.equal(finding.evidenceIds[0], evidenceIds[index]);
    assert.equal(evidenceIds.includes(finding.evidenceIds[1]), false);
    assert.equal(output.assessments[index].requirementId, requirementIds[index]);
    assert.deepEqual(output.assessments[index].evidenceIds, [evidenceIds[index]]);
  }
  const reordered = redactSlot({ ...raw, evidence: [...raw.evidence].reverse() });
  assert.deepEqual(reordered.evidence.map(item => item.id).reverse(), evidenceIds);
  const anotherSlot = redactSlot({ ...raw, requirements: [], assessments: [], findings: [raw.findings[0]] });
  assert.deepEqual(anotherSlot.findings[0].requirementIds, [requirementIds[0]]);
  const forgedId = redactSlot({ ...raw, requirements: [{ ...raw.requirements[0], id: requirementIds[0] }] });
  assert.notEqual(forgedId.requirements[0].id, requirementIds[0]);
  const anotherRun = redactHarnessOutput(raw, secrets);
  for (const [index, requirement] of anotherRun.requirements.entries()) {
    assert.notEqual(requirement.id, requirementIds[index]);
  }
});

test("redaction cannot turn rejected references into verified evidence", async () => {
  const credential = "sample-private-value";
  const secrets = [credential];
  const [source] = context.sources;
  const policy = { ...DEFAULT_POLICY, sourceAuthority: { ...DEFAULT_POLICY.sourceAuthority, waiverAuthorities: [source.id] } };
  const sourceValid = sourceReferenceChecker(context, policy);
  const ref = { sourceId: source.id, anchor: "L1", excerpt: `Sanitized result: ${credential}` };
  const claimedPath = `src/${credential}.ts`;
  const changedPath = "src/[REDACTED].ts";
  const anchor = { ...fixture.evidence[0].code, path: claimedPath };
  const pathValid = path => path === changedPath;
  const anchorValid = item => item.commit === anchor.commit && pathValid(item.path);
  const receiptId = `check-${credential}`;
  const receiptIds = new Set(["check-[REDACTED]"]);
  const raw = {
    ...fixture,
    requirements: [{ ...fixture.requirements[0], sources: [ref] }],
    assessments: [{ ...fixture.assessments[0], status: "not_applicable", waiverReference: ref }],
    evidence: [{ ...fixture.evidence[0], code: anchor }, { ...fixture.evidence[2], source: ref }, { ...fixture.evidence[3], receiptId }],
    findings: [{ ...fixture.findings[0], anchor }],
    inspectedPaths: [claimedPath],
    uninspected: [{ scope: claimedPath, reason: "Unable to inspect" }],
  };
  const verified = await verifyHarnessReferences(raw, secrets, { anchor: async item => anchorValid(item), path: async path => pathValid(path) });
  const output = JSON.parse(JSON.stringify(redactHarnessOutput(raw, secrets, {
    ...verified, source: sourceValid, scopes: new Set([changedPath]), receiptIds,
  })));
  const waiverValid = item => policy.sourceAuthority.waiverAuthorities.includes(item.sourceId) && sourceValid(item);
  assert.ok(waiverValid({ ...ref, excerpt: "Sanitized result: [REDACTED]" }), "the literal replacement is authorized by the fixture");
  assert.equal(sourceValid(ref), false);
  assert.equal(output.assessments[0].status, "not_applicable");
  assert.deepEqual({
    requirement: sourceValid(output.requirements[0].sources[0]),
    evidence: sourceValid(output.evidence[1].source),
    waiver: waiverValid(output.assessments[0].waiverReference),
    inspected: output.inspectedPaths.some(pathValid),
    uninspected: output.uninspected.some(item => pathValid(item.scope)),
    code: anchorValid(output.evidence[0].code),
    finding: anchorValid(output.findings[0].anchor),
    receipt: receiptIds.has(output.evidence[2].receiptId),
  }, { requirement: false, evidence: false, waiver: false, inspected: false, uninspected: false, code: false, finding: false, receipt: false });
  assert.ok(!JSON.stringify(output).includes(credential));
});

test("does not trust a reference probe that finishes after cancellation", async () => {
  const raw = structuredClone(fixture);
  const controller = new AbortController();
  const secrets = ["value"];
  const verified = await verifyHarnessReferences(raw, secrets, {
    anchor: async () => { controller.abort(); return true; },
    path: async () => assert.fail("Cancellation should prevent the next probe"),
  }, controller.signal);
  const output = redactHarnessOutput(raw, secrets, verified);
  assert.match(output.evidence[0].code.path, maskedPathPattern);
  assert.deepEqual(output.inspectedPaths, [output.evidence[0].code.path]);
});

for (const pending of ["anchor", "path"]) {
  test(`stops waiting for a pending ${pending} probe on abort`, async () => {
    const controller = new AbortController();
    const secrets = ["value"];
    const probes = [];
    const stalled = Promise.withResolvers();
    const probe = async kind => {
      probes.push(kind);
      if (kind !== pending) return false;
      queueMicrotask(() => controller.abort());
      return stalled.promise;
    };
    const verifying = verifyHarnessReferences(fixture, secrets, {
      anchor: () => probe("anchor"),
      path: () => probe("path"),
    }, controller.signal);
    const verified = await Promise.race([verifying, setImmediate()]);
    assert.ok(verified, "reference verification was still pending after abort");
    // An adapter may still reject after normalization has stopped waiting for it.
    stalled.reject(new Error("Fixture adapter failed after abort"));
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    assert.deepEqual(probes, pending === "anchor" ? ["anchor"] : ["anchor", "path"]);
    const output = redactHarnessOutput(fixture, secrets, verified);
    assert.match(output.evidence[0].code.path, maskedPathPattern);
    assert.deepEqual(output.inspectedPaths, [output.evidence[0].code.path]);
  });
}
