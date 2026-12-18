import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { allCases } from "./cases/index.js";
import { apifnCases, VECTORS_PATH } from "./cases/apifn.js";
import { apifnDriver } from "./drivers/apifn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, expectedDetails, readFloor } from "./floor-suite.js";
import { validateManifest } from "./schema.js";

/** ApiFn redaction vectors, capture shapes and collection runner cases (SEC-10). */
describe("ApiFn corpus cases", () => {
  it("accepts every case, with unique IDs and inputs", () => {
    expect(validateManifest(apifnCases)).toEqual([]);
  });

  it("locates every hidden and safe span in its input, and no hidden span inside safe text", () => {
    expectSpansLocated(apifnCases);
  });

  it("lists every ApiFn source in the README coverage table with its case count, and none with zero", () => {
    expectCoverage(allCases, (source) => source.startsWith("apifn:"));
  });

  it("imports every vector of the shared ApiFn vector file", () => {
    const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as {
      shapes: unknown[]; configured: unknown[]; combinations: { forms: unknown[] }; urls: { userinfoRefs: number[][]; kept: unknown[] }; structured: { cases: unknown[] };
    };
    const count = (part: string) => apifnCases.filter((testCase) => testCase.origin.source === `apifn:redaction-vectors.json:${part}`).length;
    expect(count("shapes")).toBe(vectors.shapes.length);
    expect(count("configured")).toBe(vectors.configured.length);
    expect(count("combinations")).toBe(vectors.combinations.forms.length);
    expect(count("structured")).toBe(vectors.structured.cases.length);
    const groups = new Set(vectors.urls.userinfoRefs.map((ref) => ref.slice(0, 2).join("-")));
    expect(count("urls")).toBe(groups.size + vectors.urls.kept.length);
    const refs = apifnCases.filter((testCase) => testCase.id.startsWith("apifn/vectors/userinfo-")).flatMap((testCase) => testCase.input as string[]);
    expect(refs).toHaveLength(vectors.urls.userinfoRefs.length);
  });

  it("marks the core redactor's cases intended (or deferred), since @apifn/core 0.4.0 is unreleased, and the released runner's cases shipped", () => {
    const wrong = apifnCases.filter((testCase) => testCase.entry === "apifn.runCollection" ? testCase.status !== "shipped" : testCase.status === "shipped");
    expect(wrong.map((testCase) => testCase.id)).toEqual([]);
  });

  it.skipIf(RECORD)("hides every intended span on dev and shows the provenance and stability its source test asserts", () => {
    const floor = readFloor("apifn")!.cases;
    for (const testCase of apifnCases.filter((entry) => entry.status === "intended")) {
      const entry = floor[testCase.id];
      expect({ missed: entry?.missed, lost: entry?.lost }, testCase.id).toEqual({ missed: [], lost: [] });
      if (testCase.expect) expect(expectedDetails(entry?.details, testCase.expect), `${testCase.id} details`).toEqual(testCase.expect);
    }
  });
});

await describeFloor(apifnDriver, apifnCases);
