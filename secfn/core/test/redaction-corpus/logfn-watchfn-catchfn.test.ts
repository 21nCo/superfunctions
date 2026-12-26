import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { MAX_ENTRY_BYTES } from "../../../../catchfn/typescript/src/utils/serialization.js";
import { catchfnCases } from "./cases/catchfn.js";
import { FAMILIES, KEY_TABLE, SEPARATOR_CODE_POINTS, sampleIndices } from "./cases/logfn-generators.js";
import { RUNTIME_DISAGREEMENTS, SAMPLE_SIZES, SEED, VECTOR_PATHS, VECTORS_WITHOUT_HIDDEN, familyCases, logfnCases, vectorCase } from "./cases/logfn.js";
import { allCases } from "./cases/index.js";
import { catchfnDriver } from "./drivers/catchfn.js";
import { logfnDriver, logfnPythonDriver, probePython, pythonRequest, unredactedHooks } from "./drivers/logfn.js";
import { evaluate, flatten, measureOutputBytes, readPath, resolveCase, resolveSpan, runCase, SERIALIZED_ENTRIES, type Driver } from "./evaluate.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, readFloor } from "./floor-suite.js";
import { buildLogfnPythonCases, decodeExportValue, decodeLogfnPythonCase, encodeString, readLogfnPythonCases, writeLogfnPythonCases } from "./logfn-python-export.js";
import { buildInput, validateManifest } from "./schema.js";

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
  afterAll(async () => {
    await logfnPythonDriver.close?.();
  });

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
    const byId = new Map(logfnCases.filter((entry) => entry.id.startsWith("logfn/subclass-")).map((entry) => [entry.id, entry]));
    expect([...byId.keys()]).toEqual(["logfn/subclass-serialization", "logfn/subclass-serialization-python"]);
    try {
      const basic = byId.get("logfn/subclass-serialization")!;
      const basicTs = await unredactedHooks("typescript", basic);
      expect(basicTs.toJSON).toContain("serializer-private");
      expect(basicTs.iterated).toContain("kept-one");
      expect(basicTs.iterated).not.toContain("serializer-private");

      const pyCase = byId.get("logfn/subclass-serialization-python")!;
      const pyTs = await unredactedHooks("typescript", pyCase);
      expect(pyTs.toJSON).toContain("reduce-private");
      expect(pyTs.toJSON).not.toContain("iter-private");
      expect(pyTs.iterated).toContain("iter-private");
      expect(pyTs.iterated).not.toContain("reduce-private");

      if (python) {
        const basicPy = await unredactedHooks("python", basic);
        expect(basicPy.str).toContain("serializer-private");
        expect(basicPy.reduce).toContain("serializer-private");
        expect(basicPy.iterated).toContain("kept-one");
        expect(basicPy.iterated).not.toContain("serializer-private");

        const pyPy = await unredactedHooks("python", pyCase);
        expect(pyPy.str).toContain("reduce-private");
        expect(pyPy.str).not.toContain("iter-private");
        expect(pyPy.reduce).toContain("reduce-private");
        expect(pyPy.reduce).not.toContain("iter-private");
        expect(pyPy.iterated).toContain("iter-private");
        expect(pyPy.iterated).not.toContain("reduce-private");
      }
    } finally {
      // Close the Python worker here too so running this test alone leaves no live worker behind.
      await logfnPythonDriver.close?.();
    }
  });

  it("carries every vector absent entry as an exact-output hidden span without fragment checks", () => {
    const vectors = JSON.parse(readFileSync(VECTOR_PATHS[0]!, "utf8")) as { vectors: Array<{ id: string; absent?: string[] }> };
    for (const vector of vectors.vectors) {
      const testCase = logfnCases.find((entry) => entry.id === `logfn/vector/${vector.id}`);
      expect(testCase, vector.id).toBeDefined();
      const exactTexts = testCase!.hidden
        .filter((spec): spec is { text: string; exact: true } => typeof spec === "object" && spec.exact === true && typeof spec.text === "string")
        .map((spec) => spec.text);
      expect(exactTexts, vector.id).toEqual([...new Set(vector.absent ?? [])]);
    }
    const stubDriver: Driver = {
      product: "logfn", mode: "redact", entries: ["logfn.redactEvent"], implementation: "stub",
      available: async () => true, run: async () => ({ output: "" }),
    };
    const exactCase = logfnCases.find((entry) => entry.id === "logfn/vector/redacted-key-collisions")!;
    const spans = resolveCase(exactCase, buildInput(exactCase));
    // Exact check ignores shared fragments (`example.com`), catches exact `cy@example.com`, and handles text absent from input.
    const keptFragmentOnly = evaluate(stubDriver, spans, { output: "example.com\n\u0000\n[redacted]", value: {} });
    expect(keptFragmentOnly.missed).toEqual([]);
    // The parts that identify each address stay checked, so a key that keeps one still fails.
    const distinctiveParts = spans.hidden.filter((span) => !span.exact).map((span) => span.text);
    expect(distinctiveParts).toEqual(["ada", "bob"]);
    for (const part of distinctiveParts) {
      expect(evaluate(stubDriver, spans, { output: `${part}@[redacted]`, value: {} }).missed, part).toHaveLength(1);
    }
    const leakedExact = evaluate(stubDriver, spans, { output: "cy@example.com", value: {} });
    expect(leakedExact.missed).toEqual(["exact:cy@example.com"]);
    const customCase = logfnCases.find((entry) => entry.id === "logfn/vector/custom-replacement")!;
    const customSpans = resolveCase(customCase, buildInput(customCase));
    expect(customSpans.hidden.map((span) => span.label)).toContain("exact:[redacted]");
    expect(evaluate(stubDriver, customSpans, { output: "password=[redacted]", value: {} }).missed).toContain("exact:[redacted]");
  });

  it("checks allowlisted-paths with path-scoped hidden spans so userId survives while msg and short pw are checked", () => {
    const allowlisted = logfnCases.find((entry) => entry.id === "logfn/vector/allowlisted-paths")!;
    const input = buildInput(allowlisted);
    const spans = resolveCase(allowlisted, input);
    expect(spans.hidden.map((span) => [span.path, span.text, span.scoped])).toEqual([
      [undefined, "bob", undefined],
      ["msg", "ada@example.com", true],
      ["ctx.support.password", "pw", true],
      ["ctx.other", "bob@example.com", true],
      ["msg", "contact [redacted]", true],
      ["ctx.support.password", "[redacted]", true],
      ["ctx.other", "[redacted]", true],
    ]);
    expect(spans.safe.map((span) => [span.path, span.text])).toEqual([
      ["ctx.support.email", "help@example.com"],
      ["userId", "ada@example.com"],
    ]);
    const stubDriver: Driver = {
      product: "logfn", mode: "redact", entries: ["logfn.redactEvent"], implementation: "stub",
      available: async () => true, run: async () => ({ output: "" }),
    };
    const leakedMsg = { msg: "contact ada@example.com", ctx: { support: { email: "help@example.com", password: "[redacted]" }, other: "[redacted]" }, userId: "ada@example.com" };
    expect(evaluate(stubDriver, spans, { output: JSON.stringify(leakedMsg), value: leakedMsg }).missed).toEqual(["msg:8-23", "msg:masked"]);
    const leakedPw = { msg: "contact [redacted]", ctx: { support: { email: "help@example.com", password: "pw" }, other: "[redacted]" }, userId: "ada@example.com" };
    expect(evaluate(stubDriver, spans, { output: JSON.stringify(leakedPw), value: leakedPw }).missed).toEqual(["ctx.support.password:0-2", "ctx.support.password:masked"]);
  });

  it("requires every vector field the marker replaces to hold exactly its expected value", async () => {
    const testCase = logfnCases.find((entry) => entry.id === "logfn/vector/non-string-values-under-sensitive-keys")!;
    const input = buildInput(testCase);
    const spans = resolveCase(testCase, input);
    const maskedPaths = spans.hidden.filter((span) => span.maskedAs !== undefined).map((span) => span.path);
    expect(maskedPaths).toEqual(["ctx.secret", "ctx.credentials", "ctx.privateKey"]);
    const missedWith = async (credentials: unknown) => {
      const run = await logfnDriver.run(testCase, input);
      const value = run.value as { ctx: Record<string, unknown> };
      if (credentials === undefined) delete value.ctx.credentials;
      else value.ctx.credentials = credentials;
      return evaluate(logfnDriver, spans, { output: flatten(value), value, serialized: JSON.stringify(value) }).missed;
    };
    expect(await missedWith("[redacted]")).toEqual([]);
    // "a" is in the marker and too short to look for, so only the field's exact value shows that it survived.
    for (const survived of [["a"], ["[redacted]"], "[redacted] a", []]) {
      expect(await missedWith(survived), JSON.stringify(survived)).toEqual(["ctx.credentials:masked"]);
    }
    expect(await missedWith(undefined)).toContain("ctx.credentials:masked");
    // A field a caller layer adds is not at its output path in the input, and is checked all the same.
    const layered = logfnCases.find((entry) => entry.id === "logfn/vector/caller-added-context")!;
    expect(layered.hidden).toContainEqual({ path: "ctx.webhookSecret", scoped: true, maskedAs: "[redacted]" });
    // No safe field may overlap a masked one.
    for (const path of ["ctx.credentials", "ctx.credentials.0", "ctx"]) {
      expect(() => expectSpansLocated([{ ...testCase, safe: [{ path }] }]), path).toThrow();
    }
  });

  it("keeps literal dots and backslashes in the keys of masked vector fields", () => {
    const ctx = (literal: string, nested: string, backslash: string) => ({
      "service.prod": { password: literal }, service: { prod: { password: nested } }, "back\\slash": { password: backslash },
    });
    const masked = "[redacted]";
    const testCase = vectorCase({
      id: "dotted-keys", input: { msg: "m", ctx: ctx("test-literal", "test-nested", "test-backslash") }, expected: { msg: "m", ctx: ctx(masked, masked, masked) },
    }, masked);
    const paths = ["ctx.service\\.prod.password", "ctx.service.prod.password", "ctx.back\\\\slash.password"];
    expect(testCase.hidden.flatMap((spec) => typeof spec === "object" && spec.maskedAs ? [spec.path] : [])).toEqual(paths);
    expect(buildLogfnPythonCases([testCase]).cases[0]!.hidden.flatMap((span) => span.maskedAs ? [span.path] : [])).toEqual(paths);
    const spans = resolveCase(testCase, buildInput(testCase));
    const missed = (value: unknown) => evaluate(logfnDriver, spans, { output: flatten(value), value, serialized: JSON.stringify(value) }).missed;
    expect(missed({ msg: "m", ctx: ctx(masked, masked, masked) })).toEqual([]);
    // Each field is checked at its own keys, though the first two spell the same when joined with dots.
    paths.forEach((path, index) => {
      const [literal, nested, backslash] = paths.map((_, at) => at === index ? "x" : masked);
      expect(missed({ msg: "m", ctx: ctx(literal!, nested!, backslash!) }), path).toEqual([`${path}:masked`]);
    });
    // As in test_logfn_python.py, only a canonical index names an array element.
    expect([readPath(["a", "b"], "1"), readPath(["a", "b"], "01"), readPath({ "01": "b" }, "01")]).toEqual(["b", undefined, "b"]);
  });

  it("checks exact spans in the serialized event, not in decoded text", async () => {
    const testCase = logfnCases.find((entry) => entry.id === "logfn/vector/custom-replacement")!;
    const run = await logfnDriver.run(testCase, buildInput(testCase));
    expect(JSON.parse(run.serialized!)).toEqual(run.value);
    const serialized = JSON.stringify({ msg: 'say "hi"' });
    const spans = { hidden: [{ label: "escaped", text: '\\"hi\\"', exact: true as const }, { label: "key", text: '"msg":', exact: true as const }], safe: [] };
    expect(evaluate(logfnDriver, spans, { output: 'msg\n\u0000\nsay "hi"', value: JSON.parse(serialized), serialized }).missed).toEqual(["escaped", "key"]);
    // Text that only decoding produces is not in the event a sink writes; an ordinary span still counts it.
    const decoded = { hidden: [{ label: "exact", text: 'say "hi"', exact: true as const }, { label: "plain", text: 'say "hi"' }], safe: [] };
    expect(evaluate(logfnDriver, decoded, { output: 'msg\n\u0000\nsay "hi"', value: JSON.parse(serialized), serialized })).toMatchObject({ hidden: ["exact"], missed: ["plain"] });
  });

  it("keeps safe text that holds an absent entry only before JSON escaping", async () => {
    const msg = 'say "hi" twice';
    const quoted = (absent: string[]) => vectorCase({
      id: "quoted-safe-text", input: { msg, ctx: { password: "test-password" } }, expected: { msg, ctx: { password: "[redacted]" } }, absent,
    }, "[redacted]");
    const testCase = quoted(['say "hi"', "test-password"]);
    expect(testCase.safe).toEqual([{ path: "msg" }]);
    expect(() => expectSpansLocated([testCase])).not.toThrow();
    const input = buildInput(testCase);
    const spans = resolveCase(testCase, input);
    const run = await logfnDriver.run(testCase, input);
    expect(evaluate(logfnDriver, spans, run)).toMatchObject({ missed: [], kept: ["msg:0-14"], lost: [] });
    // Losing the field is now caught.
    const { msg: _dropped, ...rest } = run.value as Record<string, unknown>;
    expect(evaluate(logfnDriver, spans, { output: flatten(rest), value: rest, serialized: JSON.stringify(rest) }).lost).toEqual(["msg:0-14"]);

    // An entry in the escaped form does conflict with the safe text, and so does one with no escapes.
    for (const absent of ['say \\"hi\\"', "twice"]) {
      const conflicting = quoted([absent]);
      expect(conflicting.safe, absent).toEqual([]);
      expect(() => expectSpansLocated([{ ...conflicting, safe: [{ path: "msg" }] }]), absent).toThrow();
    }
    // Scoped exact spans and entries with no serialized event are checked in decoded text, so the overlap still counts there.
    expect(() => expectSpansLocated([{ ...testCase, hidden: [{ text: 'say "hi"', path: "msg", scoped: true, exact: true }] }])).toThrow();
    expect(() => expectSpansLocated([{ ...testCase, product: "catchfn", entry: "catchfn.redactObject" }])).toThrow();
  });

  it("lists the entries whose driver reports the serialized event", async () => {
    for (const driver of [logfnDriver, catchfnDriver]) {
      const testCase = cases.find((entry) => driver.entries.includes(entry.entry))!;
      const run = await driver.run(testCase, buildInput(testCase));
      expect(run.serialized !== undefined, testCase.entry).toBe(SERIALIZED_ENTRIES.has(testCase.entry));
    }
  });

  it("imports the CatchFn expanding and many-key byte-budget fixtures and measures outputBytes", async () => {
    for (const id of ["catchfn/byte-budget-expanding", "catchfn/byte-budget-many-keys"]) {
      const testCase = catchfnCases.find((entry) => entry.id === id);
      expect(testCase?.bounds?.maxOutputBytes, id).toBe(MAX_ENTRY_BYTES);
      const { floor, outputBytes } = await runCase(catchfnDriver, testCase!);
      expect(floor.missed, id).toEqual([]);
      expect(floor.lost, id).toEqual([]);
      expect(outputBytes, id).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    }
  });

  it("counts a changed but unmasked number in the CatchFn byte-budget fixtures as missed", async () => {
    const changed: Record<string, [path: string, change: (value: any) => void]> = {
      "catchfn/byte-budget-expanding": ["password", (value) => { value.password = 7; }],
      "catchfn/byte-budget-many-keys": ["many.token5", (value) => { value.many.token5 = 7; }],
    };
    for (const [id, [path, change]] of Object.entries(changed)) {
      const testCase = catchfnCases.find((entry) => entry.id === id)!;
      const input = buildInput(testCase);
      const { value } = await catchfnDriver.run(testCase, input);
      change(value);
      expect(evaluate(catchfnDriver, resolveCase(testCase, input), { output: flatten(value), value }).missed, id).toEqual([`${path}:masked`]);
    }
  });

  it("measures the serialized event a driver supplies, not a re-encoding of its value", () => {
    const serialized = '{"msg": "é", "ok": true}';
    const run = { output: "", value: JSON.parse(serialized), serialized };
    expect(measureOutputBytes(run)).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(measureOutputBytes(run)).toBeGreaterThan(Buffer.byteLength(JSON.stringify(run.value), "utf8"));
    expect(measureOutputBytes({ ...run, outputBytes: 3 })).toBe(3);
  });

  it("resolves CatchFn card-multiple digit groups to their exact non-overlapping offsets", () => {
    const multi = catchfnCases.find((entry) => entry.id === "catchfn/card-multiple")!;
    const input = buildInput(multi);
    const labels = multi.hidden.map((spec) => resolveSpan(input, spec).label);
    expect(labels).toEqual(["7-23", "7-11", "11-15", "15-19", "19-23", "28-47", "28-32", "33-37", "38-42", "43-47"]);
  });

  it("kills a Python interpreter probe that ignores SIGTERM instead of stalling collection", () => {
    const dir = mkdtempSync(join(tmpdir(), "logfn-python-probe-"));
    try {
      const stub = join(dir, "ignore-term.sh");
      writeFileSync(stub, `#!/bin/sh\ntrap '' TERM\nexec "${process.execPath}" -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000);'\n`);
      chmodSync(stub, 0o755);
      const started = performance.now();
      expect(probePython(stub, 250)).toBe(false);
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never splits a surrogate pair when exporting text to Python", () => {
    const face = "\u{1F600}";
    for (const text of [`ab${face}cd`, `a${face}`.repeat(4), `a${face.repeat(300)}b`, `${face}x`.repeat(200)]) {
      const encoded = encodeString(text, true);
      expect(encoded).not.toBe(text);
      expect(JSON.stringify(encoded)).not.toMatch(/\\ud[89a-f]/i);
      expect(decodeExportValue(encoded)).toBe(text);
    }
  });

  it("keeps the exported Python case file in sync with logfnCases", () => {
    if (RECORD) writeLogfnPythonCases(logfnCases);
    const exported = readLogfnPythonCases();
    expect(exported.schema).toBe("logfn-python-cases.v1");
    expect(exported.cases).toHaveLength(logfnCases.length);
    for (let index = 0; index < logfnCases.length; index += 1) {
      const testCase = logfnCases[index]!;
      const decoded = decodeLogfnPythonCase(exported.cases[index]!);
      const input = buildInput(testCase);
      const spans = resolveCase(testCase, input);
      expect(decoded.id).toBe(testCase.id);
      expect(decoded.status).toBe(testCase.status);
      expect(decoded.request).toEqual(pythonRequest(testCase, input));
      expect(decoded.hidden).toEqual(spans.hidden);
      expect(decoded.safe).toEqual(spans.safe);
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
