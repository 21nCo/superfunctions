import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { catchfnCases } from "./cases/catchfn.js";
import { FAMILIES, KEY_TABLE, SEPARATOR_CODE_POINTS, sampleIndices } from "./cases/logfn-generators.js";
import { RUNTIME_DISAGREEMENTS, SAMPLE_SIZES, SEED, VECTOR_PATHS, VECTORS_WITHOUT_HIDDEN, familyCases, logfnCases } from "./cases/logfn.js";
import { allCases } from "./cases/index.js";
import { catchfnDriver } from "./drivers/catchfn.js";
import { logfnDriver, logfnPythonDriver, unredacted } from "./drivers/logfn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, readFloor } from "./floor-suite.js";
import { validateManifest } from "./schema.js";

/**
 * LogFn (both runtimes) and CatchFn cases. WatchFn's LogFn-integration cases need the WatchFn
 * adapter on dev, which only `next` has; they are tracked separately (SEC-24).
 */
const cases = [...logfnCases, ...catchfnCases];

/** The first three sampled indices of each family for SEED; a changed generator or sampler changes these. */
const SEED_EXAMPLES: Record<string, { size: number; first: number[] }> = {
  "key-form": { size: 5655, first: [306, 645, 793] },
  "separator-escape": { size: 29025, first: [344, 694, 1556] },
  "bmp-separator": { size: 32343, first: [7436, 9797, 12497] },
  "nested-json": { size: 726, first: [25, 58, 82] },
  "escape-layer": { size: 2958, first: [965, 971, 1045] },
  "long-separator": { size: 1250, first: [278, 374, 805] },
  "shared-prefix": { size: 2, first: [0, 1] },
  "no-at-sign": { size: 31, first: [0, 9, 10] },
  "preview-email": { size: 25, first: [10, 15, 18] },
  "preview-bearer": { size: 20, first: [2, 7, 12] },
  "preview-password": { size: 18, first: [4, 5, 8] },
};
/** SHA-256 of every sampled case's ID, input and spans, in order. */
const SAMPLE_DIGEST = "b739f2790139950437deb59593e1945148d4b3ba95f71014a7697549fa80f73e";

describe("LogFn and CatchFn corpus cases", () => {
  it("accepts every case, with unique IDs and inputs", () => {
    expect(validateManifest(cases)).toEqual([]);
  });

  it("locates every hidden and safe span in its input, and no hidden span inside safe text", () => {
    expectSpansLocated(cases);
  });

  it("lists every LogFn and CatchFn source in the README coverage table with its case count, and none with zero", () => {
    expectCoverage(allCases, (source) => source.startsWith("logfn:") || source.startsWith("catchfn:"));
  });

  it("imports the next key table and separator list", () => {
    expect(KEY_TABLE).toHaveLength(25);
    expect(SEPARATOR_CODE_POINTS).toHaveLength(32);
    expect(new Set(SEPARATOR_CODE_POINTS).size).toBe(32);
  });

  it("generates each family deterministically, and the seed examples match", () => {
    const examples: Record<string, { size: number; first: number[] }> = {};
    FAMILIES.forEach((family, index) => {
      const first = familyCases(family, SEED + index);
      const again = familyCases(family, SEED + index);
      expect(again.map((testCase) => [testCase.id, testCase.input])).toEqual(first.map((testCase) => [testCase.id, testCase.input]));
      expect(first, family.name).toHaveLength(SAMPLE_SIZES[family.name]!);
      const size = family.items().length;
      examples[family.name] = { size, first: sampleIndices(size, SAMPLE_SIZES[family.name]!, SEED + index).slice(0, 3) };
    });
    expect(examples).toEqual(SEED_EXAMPLES);
    const sampled = FAMILIES.flatMap((family, index) => familyCases(family, SEED + index)).map(({ id, input, hidden, safe }) => [id, input, hidden, safe]);
    expect(createHash("sha256").update(JSON.stringify(sampled)).digest("hex")).toBe(SAMPLE_DIGEST);
    // A different seed picks a different sample.
    expect(sampleIndices(29025, 40, SEED + 1)).not.toEqual(sampleIndices(29025, 40, SEED + 2));
  });

  it("reads byte-identical conformance vectors from both runtimes", () => {
    expect(readFileSync(VECTOR_PATHS[0]!)).toEqual(readFileSync(VECTOR_PATHS[1]!));
    const vectorCases = logfnCases.filter((testCase) => testCase.id.startsWith("logfn/vector/"));
    expect(vectorCases.length).toBeGreaterThan(0);
    // Every vector case hides at least one span, unless it is listed with the reason it cannot.
    expect(vectorCases.filter((testCase) => testCase.hidden.length === 0).map((testCase) => testCase.id.slice("logfn/vector/".length)).sort())
      .toEqual(Object.keys(VECTORS_WITHOUT_HIDDEN).sort());
  });

  it("marks CatchFn card and identity cases as product-context opt-ins", () => {
    const optIns = catchfnCases.filter((testCase) => testCase.optIn).map((testCase) => `${testCase.optIn}:${testCase.id}`);
    expect(optIns.filter((entry) => entry.startsWith("payment:")).length).toBeGreaterThan(0);
    expect(optIns.filter((entry) => entry.startsWith("identity:")).length).toBeGreaterThan(0);
    for (const testCase of catchfnCases) {
      if (/card|cvv/.test(testCase.id)) expect(testCase.optIn, testCase.id).toBe("payment");
      if (/ssn|social/.test(testCase.id)) expect(testCase.optIn, testCase.id).toBe("identity");
    }
  });

  it("reaches the output through each subclass fixture's own hooks when nothing redacts it", async () => {
    const python = await logfnPythonDriver.available();
    for (const testCase of logfnCases.filter((entry) => entry.id.startsWith("logfn/subclass-"))) {
      const privates = testCase.hidden.map(String);
      expect(privates.some((text) => text.includes("private"))).toBe(true);
      const outputs = [await unredacted("typescript", testCase), ...(python ? [await unredacted("python", testCase)] : [])];
      // Each runtime's sink writes at least one private value the fixture hides behind a hook.
      for (const output of outputs) expect(privates.some((text) => output.includes(text)), `${testCase.id}: ${output}`).toBe(true);
    }
  });

  it.skipIf(RECORD)("hides the same spans in both LogFn runtimes, except recorded disagreements", () => {
    const typescript = readFloor("logfn")!.cases;
    const python = readFloor("logfn-python")!.cases;
    const disagreements = logfnCases.filter((testCase) => JSON.stringify(typescript[testCase.id]) !== JSON.stringify(python[testCase.id]));
    expect(disagreements.map((testCase) => testCase.id).sort()).toEqual([...RUNTIME_DISAGREEMENTS].sort());
    for (const testCase of disagreements) expect(testCase.status, testCase.id).toBe("deferred");
  });
});

await describeFloor(logfnDriver, logfnCases);
await describeFloor(logfnPythonDriver, logfnCases);
await describeFloor(catchfnDriver, catchfnCases);
