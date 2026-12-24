import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { createProbefnError } from "../../../../probefn/packages/contracts/src/errors.js";
import { createSlotIdDigest, redactHarnessOutput, type HarnessOutput } from "../../../../reviewfn/core/src/index.js";

import { allCases } from "./cases/index.js";
import { nucleumCases } from "./cases/nucleum.js";
import { probefnCases } from "./cases/probefn.js";
import { reviewfnCases } from "./cases/reviewfn.js";
import { checkpoint, probefnDriver, type ComparatorInput } from "./drivers/probefn.js";
import { reviewfnDriver, slotDetails, verifiedDetails } from "./drivers/reviewfn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, expectedDetails, readFloor } from "./floor-suite.js";
import { buildInput, validateManifest } from "./schema.js";

/** ReviewFn typed-evidence, ProbeFn snapshot and comparator, and Nucleum PostHog capture cases (SEC-12). */
const cases = [...reviewfnCases, ...probefnCases, ...nucleumCases];

/** The defect families SEC-12 imports; each is a coverage source with at least one case. */
const FAMILIES = {
  reviewfn: [
    "redact-harness-output-enum-allowlist", "redact-harness-output-untrusted-collections", "redacted-id-unsalted-digest-oracle",
    "redaction-collision-false-verification", "reference-probe-ignores-abort", "report-assembly-event-redaction-removed",
    "structured-evidence-reference-redaction", "verified-code-symbol-locator-mismatch", "verified-scope-echo-in-coverage-reason",
    "verified-source-excerpt-secret-echo", "gate-log-overlapping-credential-redaction",
  ],
  probefn: [
    "ax-assignment-span-breaks-structure", "ax-sensitive-control-role-attribution", "admin-checkpoint-source-drops-live-values",
    "checkpoint-ax-iframe-capture-retry", "checkpoint-ax-unchecked-state-spans", "checkpoint-dom-snapshot-shape",
    "checkpoint-fixed-key-credential-rejection", "checkpoint-form-value-derived-field-leak", "checkpoint-html-nonlinear-parse",
    "checkpoint-html-script-double-escape-boundary", "checkpoint-layout-foreign-control-type", "checkpoint-layout-id-derived-from-form-value",
    "checkpoint-live-form-sampling-race", "checkpoint-long-value-propagation-cost", "checkpoint-masked-selector-semantic-identity",
    "checkpoint-metadata-redaction-count", "checkpoint-metadata-split-credential-rows", "checkpoint-noscript-srcdoc-duplicate-text-credential",
    "checkpoint-pairing-quadratic-group", "checkpoint-redaction-analyzer-identity", "checkpoint-redaction-legacy-baseline-identity",
    "checkpoint-redaction-marker-collision", "checkpoint-redaction-rejection-marked-retryable", "checkpoint-snapshot-assignment-value-boundaries",
    "checkpoint-snapshot-shape-bypasses-redaction", "checkpoint-text-element-srcdoc-false-failure", "checkpoint-text-element-textarea-false-failure",
    "dom-markup-pattern-coverage", "dom-noscript-markup", "form-value-global-substring-overredaction", "layout-element-id-secret-leak",
    "layout-elementid-form-value-leak", "live-form-values-not-bound-to-capture", "redacted-layout-semantic-identity-collision",
    "semantic-diff-same-label-matching-collapse", "short-form-value-over-redaction", "visual-baseline-normalized-finding-id-collision",
  ],
} as const;

describe("ReviewFn, ProbeFn and Nucleum corpus cases", () => {
  it("accepts every case, with unique IDs and inputs", () => {
    expect(validateManifest(cases)).toEqual([]);
  });

  it("locates every hidden and safe span in its input, and no hidden span inside safe text", () => {
    expectSpansLocated(cases);
  });

  it("lists every ReviewFn, ProbeFn and Nucleum source in the README coverage table with its case count, and none with zero", () => {
    expectCoverage(allCases, (source) => /^(reviewfn|probefn|nucleum):/.test(source));
  });

  it("covers every imported defect family", () => {
    for (const [product, families] of Object.entries(FAMILIES)) {
      expect(new Set(families).size, product).toBe(families.length);
      for (const name of families) expect(cases.filter((testCase) => testCase.origin.source === `${product}:${name}`).length, name).toBeGreaterThan(0);
    }
  });

  it("marks ReviewFn cases intended, since the dev redactor is unreleased after reviewfn-core 0.1.3, unless they cite a release tag", () => {
    const released = (testCase: (typeof reviewfnCases)[number]) => /^reviewfn-[a-z-]+-v\d/.test(testCase.origin.ref);
    expect(reviewfnCases.filter((testCase) => testCase.status !== (released(testCase) ? "shipped" : "intended")).map((testCase) => testCase.id)).toEqual([]);
  });

  it("marks cases rebuilt from unavailable candidates as reconstructed and intended", () => {
    const rebuilt = cases.filter((testCase) => testCase.origin.reconstructed);
    expect(rebuilt.filter((testCase) => testCase.status !== "intended").map((testCase) => testCase.id)).toEqual([]);
    expect(nucleumCases.every((testCase) => testCase.origin.reconstructed)).toBe(true);
    expect(probefnCases.filter((testCase) => testCase.origin.source.startsWith("probefn:") && !testCase.origin.file).every((testCase) => testCase.origin.reconstructed)).toBe(true);
  });

  it("has no Nucleum floor: no Nucleum implementation runs here", () => {
    expect(readFloor("nucleum")).toBeUndefined();
  });

  it.skipIf(RECORD)("keeps ReviewFn typed fields exactly and scrubs free text on dev, for every case", () => {
    const floor = readFloor("reviewfn")!.cases;
    for (const testCase of reviewfnCases) {
      const entry = floor[testCase.id];
      expect({ missed: entry?.missed, lost: entry?.lost }, testCase.id).toEqual({ missed: [], lost: [] });
      if (testCase.expect) expect(expectedDetails(entry?.details, testCase.expect), `${testCase.id} details`).toEqual(testCase.expect);
    }
  });

  it.skipIf(RECORD)("records ProbeFn redaction counts and paths (or the rejection), and the comparator's findings, for every case", () => {
    const floor = readFloor("probefn")!.cases;
    for (const testCase of probefnCases) expect(floor[testCase.id]?.details, testCase.id).toBeDefined();
  });

  it("reports a link the ReviewFn redactor adds or drops, apart from dangling references", () => {
    const testCase = reviewfnCases.find(({ id }) => id === "reviewfn/slots/colliding-ids")!;
    const raw = buildInput(testCase) as HarnessOutput[];
    const redact = () => {
      const digest = createSlotIdDigest();
      return raw.map((slot) => redactHarnessOutput(slot, testCase.context!.knownSecrets!, {}, digest));
    };
    expect(slotDetails(raw, redact())).toMatchObject({ linksIntact: true, linkCountsIntact: true, danglingResolved: false });
    const added = redact();
    added[0]!.requirements[0]!.dependencies.push(added[0]!.requirements[0]!.id);
    expect(slotDetails(raw, added)).toMatchObject({ linksIntact: true, linkCountsIntact: false, danglingResolved: false });
    const dropped = redact();
    dropped[1]!.findings[0]!.evidenceIds.pop();
    expect(slotDetails(raw, dropped)).toMatchObject({ linksIntact: true, linkCountsIntact: false });
  });

  it("reports a verified uninspected scope apart from an inspected path with the same spelling", () => {
    const output = buildInput(reviewfnCases.find(({ id }) => id === "reviewfn/family/scope-echo")!) as HarnessOutput;
    const verify = { commit: "fixture-head", files: { "test/value.test.ts": "" } };
    const both = verifiedDetails(output, verify, undefined);
    expect(both).toMatchObject({ verifiedPaths: ["test/value.test.ts"], verifiedInspectedPaths: ["test/value.test.ts"], verifiedUninspectedScopes: ["test/value.test.ts"] });
    const redactedScope = { ...output, uninspected: [{ ...output.uninspected[0]!, scope: "[REDACTED]" }] };
    expect(verifiedDetails(redactedScope, verify, undefined)).toEqual({ ...both, verifiedUninspectedScopes: [] });
  });

  it("pins each missing-element finding to its own baseline element, for colliding and distinct finding IDs", async () => {
    const testCase = probefnCases.find(({ id }) => id === "probefn/compare/family/finding-id-collision")!;
    const evidence = testCase.expect!.evidence as Array<{ category: string; evidenceReferences: string[] }>;
    const input = buildInput(testCase) as ComparatorInput;
    // Dev merges the colliding findings into one. However many it reports, each must cite its own element, in baseline
    // order, so this holds before the case ships and while recording.
    const colliding = (await probefnDriver.run(testCase, input)).details!;
    expect(colliding.findingCount).toBeGreaterThan(0);
    expect(colliding.evidence).toEqual(evidence.slice(0, colliding.findingCount as number));
    // The same elements with distinct test IDs give two findings today, so the pairing itself is checked now.
    const [first, second] = input.baseline;
    const distinct = await probefnDriver.run(testCase, { ...input, baseline: [first!, { ...second!, selectorHints: { testId: "discard-draft" } }] });
    expect(distinct.details).toMatchObject({ evidence, findingCount: 2, distinctFindingIds: true });
    expect(distinct.value).toMatchObject([
      { findingId: "rf_missing_save_draft", evidenceReferences: evidence[0]!.evidenceReferences },
      { findingId: "rf_missing_discard_draft", evidenceReferences: evidence[1]!.evidenceReferences },
    ]);
  });

  it("reads every file a rejected ProbeFn checkpoint leaves behind, except the screenshot", async () => {
    const root = ".artifacts/runs/run_corpus";
    const left = {
      [`${root}/checkpoints/corpus/dom.json`]: "left-published",
      [`${root}/.probefn-staging/dom.json.probefn-tmp-00000000`]: "left-staged",
      [`${root}/checkpoints/corpus/.probefn-tmp-00000000`]: "left-hidden-staged",
      [`${root}/checkpoints/corpus/layout.json.tmp-00000000-0000-4000-8000-000000000001`]: "left-temporary",
      [`${root}/checkpoints/corpus/screenshot.png`]: "left-screenshot",
    };
    const { output, details } = await checkpoint({ dom: {}, accessibility: {}, layout: {} }, async (repoRoot) => {
      for (const [name, text] of Object.entries(left)) {
        await mkdir(dirname(join(repoRoot, name)), { recursive: true });
        await writeFile(join(repoRoot, name), text);
      }
      throw createProbefnError({ code: "E_REDACTION_FAILURE", message: "Rejected.", retryable: false });
    });
    expect(details).toEqual({ error: "E_REDACTION_FAILURE", retryable: false });
    expect([...output.matchAll(/left-[a-z-]+/g)].map(([text]) => text).sort()).toEqual(["left-hidden-staged", "left-published", "left-staged", "left-temporary"]);
  });
});

await describeFloor(reviewfnDriver, reviewfnCases);
await describeFloor(probefnDriver, probefnCases);
