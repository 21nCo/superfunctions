import { describe, expect, it } from "vitest";

import { allCases } from "./cases/index.js";
import { nucleumCases } from "./cases/nucleum.js";
import { probefnCases } from "./cases/probefn.js";
import { reviewfnCases } from "./cases/reviewfn.js";
import { probefnDriver } from "./drivers/probefn.js";
import { reviewfnDriver } from "./drivers/reviewfn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, expectedDetails, readFloor } from "./floor-suite.js";
import { validateManifest } from "./schema.js";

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
});

await describeFloor(reviewfnDriver, reviewfnCases);
await describeFloor(probefnDriver, probefnCases);
