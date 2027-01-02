import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { READ_CAP } from "../../../../apifn/core/src/header-map.js";
import * as redactors from "../../../../apifn/core/src/redact.js";
import { createSecurityScanner } from "../../src/scanner/scanner.js";
import { allCases } from "./cases/index.js";
import { apifnApi80Cases } from "./cases/apifn-api80.js";
import { apifnFamilyPart2Cases } from "./cases/apifn-families-part2.js";
import { apifnFamilyPart3Cases } from "./cases/apifn-families-part3.js";
import { ACCESS, apifnFamilyCases, workInputs } from "./cases/apifn-families.js";
import { apifnReportCases, SPLIT_FAMILIES_SOURCE, SPLIT_LOGFN_SOURCE } from "./cases/apifn-report.js";
import { apifnCases, fill, VECTORS_PATH } from "./cases/apifn.js";
import { apifnDriver, runSourceCheck } from "./drivers/apifn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, expectedDetails, readFloor } from "./floor-suite.js";
import { buildInput, fake, validateManifest } from "./schema.js";
import { credentialAssignments } from "./secret-literals.js";

const { WITHHELD } = redactors;

/**
 * The two capture cases that read `https:alice:V@host` against a base, where a WHATWG parser sees no userinfo, and
 * the rate-limit count dev masks under a weak `*tokens` header name.
 */
const DEFERRED = ["apifn/capture/url-011/base", "apifn/capture/url-011/headers", "apifn/capture/weak-header-ratelimit"];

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
      shapes: unknown[]; configured: unknown[]; combinations: { prefixes: string[]; forms: string[]; suffixes: string[] }; urls: { schemes: string[]; separators: string[]; userinfo: string[]; hosts: string[]; userinfoRefs: number[][]; kept: unknown[] }; structured: { cases: unknown[] };
    };
    const count = (part: string) => apifnCases.filter((testCase) => testCase.origin.source === `apifn:redaction-vectors.json:${part}`).length;
    expect(count("shapes")).toBe(vectors.shapes.length);
    expect(count("configured")).toBe(vectors.configured.length);
    expect(count("combinations")).toBe(vectors.combinations.forms.length);
    // Each combination case holds every prefix x suffix around its form, expanded here on its own.
    const { prefixes, forms, suffixes } = vectors.combinations;
    forms.forEach((form, index) => {
      const texts = apifnCases.find((testCase) => testCase.id === `apifn/vectors/combination-${String(index).padStart(3, "0")}`)?.input;
      const expected: string[] = [];
      for (const prefix of prefixes) for (const suffix of suffixes) expected.push(`${prefix}${fill(form)}${suffix}`);
      expect(texts, form).toEqual(expected);
    });
    expect(count("structured")).toBe(vectors.structured.cases.length);
    const groups = new Set(vectors.urls.userinfoRefs.map((ref) => ref.slice(0, 2).join("-")));
    expect(count("urls")).toBe(groups.size + vectors.urls.kept.length);
    // Each URL case holds exactly the references of its scheme and separator, expanded here on its own.
    const { schemes, separators, userinfo, hosts } = vectors.urls;
    const expected = new Map<string, string[]>();
    for (const [scheme, separator, info, host] of vectors.urls.userinfoRefs as Array<[number, number, number, number]>) {
      const key = `apifn/vectors/userinfo-${scheme}-${separator}`;
      expected.set(key, [...(expected.get(key) ?? []), fill(`${schemes[scheme]}${separators[separator]}${userinfo[info]}{AT}${hosts[host]}`)]);
    }
    const actual = new Map(apifnCases.filter((testCase) => testCase.id.startsWith("apifn/vectors/userinfo-")).map((testCase) => [testCase.id, testCase.input]));
    expect(actual).toEqual(expected);
  });

  it("marks the core redactor's cases intended, since @apifn/core 0.4.0 is unreleased, and the released runner's cases shipped", () => {
    const wrong = apifnCases.filter((testCase) => !DEFERRED.includes(testCase.id)
      && testCase.status !== (testCase.entry === "apifn.runCollection" ? "shipped" : "intended"));
    expect(wrong.map((testCase) => testCase.id)).toEqual([]);
  });

  it("defers only the same-scheme relative reference read against a base and the weak-name rate-limit count, to SEC-7", () => {
    const deferred = apifnCases.filter((testCase) => testCase.status === "deferred");
    expect(deferred.map((testCase) => testCase.id).sort()).toEqual([...DEFERRED].sort());
    for (const testCase of deferred) expect(testCase.disposition, testCase.id).toMatch(/^SEC-7: /);
  });

  it("has a case for every redact-families block of lines 1 to 1956 but the one that reads the redactor's source", () => {
    // Block starts in apifn/core/__tests__/redact-families.test.ts at 93b96d34b.
    const blocks = [
      101, 113, 127, 155, 164, 177, 187, 202, 212, 220, 243, 258, 270, 276, 301,
      310, 315, 322, 328, 335, 343, 386, 393, 398, 409, 438, 445, 459, 494, 505,
      518, 538, 569, 576, 580, 595, 609, 651, 657, 664, 673, 698, 704, 708, 726,
      735, 751, 785, 791, 816, 822, 831, 855, 860, 866, 873, 914, 919, 923, 928,
      935, 946, 960, 964, 976, 1019, 1026, 1030, 1041, 1067, 1088, 1093, 1107, 1150, 1155,
      1159, 1180, 1186, 1204, 1218, 1225, 1239, 1246, 1261, 1293, 1300, 1324, 1334, 1339, 1362,
      1378, 1388, 1403, 1410, 1437, 1461, 1485, 1511, 1520, 1537, 1545, 1560, 1605, 1622, 1647,
      1656, 1683, 1698, 1712, 1722, 1737, 1764, 1796, 1811, 1835, 1848, 1866, 1876, 1903, 1926,
      1932,
    ];
    const covered = new Set(apifnFamilyCases.map((testCase) => Number(testCase.id.split("/")[2]!.split("-")[0])));
    expect(blocks).toHaveLength(121);
    // A case ID starts with its block's own `it` line or a line inside that block, before the next one.
    const uncovered = blocks.filter((start, index) => ![...covered].some((line) => line >= start && line < (blocks[index + 1] ?? 1957)));
    expect(uncovered).toEqual([673]);
  });

  it("has one exchange reader: no second traversal decides it", () => {
    for (const file of ["redact.ts", "redact-keys.ts"]) {
      const source = readFileSync(new URL(`../../../../apifn/core/src/${file}`, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/isExchangeBody|exchangeIn|OAUTH_EXCHANGE_KEYS/);
    }
  });

  it("has a case for every redact-families block of lines 1957 to 3196 (all 43 blocks, source checks included)", () => {
    // Block starts in apifn/core/__tests__/redact-families.test.ts at 93b96d34b, lines 1957 to 3196 (43 blocks).
    const blocks = [
      2007, 2030, 2053, 2073, 2094, 2130, 2140, 2162, 2176, 2197,
      2202, 2241, 2256, 2273, 2313, 2320, 2339, 2355, 2402, 2424,
      2430, 2455, 2490, 2551, 2568, 2591, 2653, 2665, 2685, 2750,
      2770, 2865, 2868, 2920, 2923, 2981, 2985, 3039, 3042, 3085,
      3099, 3176, 3191,
    ];
    const covered = new Set(apifnFamilyPart2Cases.map((testCase) => Number(testCase.id.split("/")[2]!.split("-")[0])));
    expect(blocks).toHaveLength(43);
    const uncovered = blocks.filter((start, index) => ![...covered].some((line) => line >= start && line < (blocks[index + 1] ?? 3197)));
    expect(uncovered).toEqual([]);
  });

  it("checks source-code invariants for blocks 2197 and 2202 through the manifest entry and detects regressions", async () => {
    const compCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2197-no-compensator-left")!;
    const readerCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2202-no-reader-scrub")!;
    expect((await apifnDriver.run(compCase, compCase.input)).details).toEqual({ sourceCheck: true });
    expect((await apifnDriver.run(readerCase, readerCase.input)).details).toEqual({ sourceCheck: true });
    expect(runSourceCheck({ file: "apifn/core/src/redact.ts", check: "no-compensator", sourceOverride: "function wholeRef() {}" }).passed).toBe(false);
    const spec = { file: "apifn/core/src/redact.ts", check: "no-reader-scrub" } as const;
    const clean = readFileSync(new URL(`../../../../${spec.file}`, import.meta.url), "utf8");
    const changed = clean.replace(/(\bfunction redactPiece\([\s\S]*?)(\n}\n)/, "$1\n  r.scrub(x);$2");
    expect(runSourceCheck({ ...spec, sourceOverride: changed }).passed).toBe(false);
  });

  // Block 1207 is now also replayed in full through public redactUrl and required by the 34-block test below;
  // partialReportBlocks records the earlier split of that list.
  it("accounts for 90 split-reference report blocks, including the partial benchmark, and all 14 logfn-boundary blocks", async () => {
    const uniqueReportBlocks = [
      138, 184, 193, 281, 295, 438, 445, 452, 544, 552,
      631, 648, 660, 818, 828, 838, 848, 861, 873, 1017,
      1028, 1048, 1068, 1135, 1140, 1167,
    ];
    const differingOutputBlocks = [262, 357, 990, 1199, 1255];
    const differingReportBlocks = [...differingOutputBlocks, 53, 1243];
    const partialReportBlocks = [1207];
    const equivalentReportBlocks = [
      27, 39, 81, 90, 103, 113, 128, 146, 169, 205, 217, 223, 248, 257, 268, 274, 287, 302, 345,
      352, 368, 397, 404, 462, 497, 508, 521, 574, 607, 614, 618, 683, 697, 741, 747, 754, 763, 788, 794,
      798, 885, 894, 910, 944, 950, 975, 981, 1079, 1084, 1090, 1097, 1194, 1202, 1214, 1225, 1239,
    ];
    const reportBlocks = [...uniqueReportBlocks, ...differingReportBlocks];
    const allReportBlocks = [...reportBlocks, ...partialReportBlocks, ...equivalentReportBlocks];
    expect(new Set(allReportBlocks).size).toBe(90);
    expect(allReportBlocks).toHaveLength(90);
    expect(equivalentReportBlocks).not.toContain(1243);
    const logfnBlocks = [34, 52, 63, 79, 91, 116, 127, 155, 168, 189, 199, 232, 244, 257];
    const reportCovered = new Set(
      apifnReportCases.filter((c) => c.origin.source === SPLIT_FAMILIES_SOURCE).map((c) => Number(c.id.split("/")[2]!.split("-")[0])),
    );
    const logfnCovered = new Set(
      apifnReportCases.filter((c) => c.origin.source === SPLIT_LOGFN_SOURCE).map((c) => Number(c.id.split("/")[2]!.split("-")[0])),
    );
    expect(reportBlocks.filter((line) => !reportCovered.has(line))).toEqual([]);
    expect(logfnBlocks.filter((line) => !logfnCovered.has(line))).toEqual([]);
    // Each of the 5 output-differing blocks records dev's expected output separately from its frozen split-reference expectation.
    for (const line of differingOutputBlocks) {
      const entry = apifnReportCases.find((c) => c.origin.source === SPLIT_FAMILIES_SOURCE && c.id.startsWith(`apifn/report/${String(line).padStart(4, "0")}-`));
      expect(entry?.expect, String(line)).toMatchObject({ expected: true, frozenExpected: false });
      expect((entry?.context?.options as { frozenExpected?: unknown } | undefined)?.frozenExpected, String(line)).toBeDefined();
    }
    // Block 1243 has its own frozen 4,000/1,000 < 10x benchmark contract, separate from SEC-31 block 964 (8,000/1,000 < 24x).
    const c1243 = apifnReportCases.find((c) => c.id === "apifn/report/1243-nested-duplicates-pair-linear-frozen")!;
    expect(c1243.expect).toEqual({ linear: true });
    expect(workInputs.get(c1243.id)).toMatchObject({ sizes: [1_000, 4_000], maxRatio: 10, only: "request" });
    // Block 138 replays both scrubs and records dev and frozen outcomes separately; block 357 also replays its collector check.
    const c138 = apifnReportCases.find((c) => c.id === "apifn/report/0138-container-punctuated-leaf")!;
    expect((await apifnDriver.run(c138, c138.input)).details).toEqual({ echoed: true, expected: true, frozenExpected: false });
    const c357Col = apifnReportCases.find((c) => c.id === "apifn/report/0357-non-special-path-and-userinfo-capture-frozen")!;
    expect((await apifnDriver.run(c357Col, c357Col.input)).details).toEqual({ complete: true, echoed: true });
  });

  it("drives report collection and emission from one results list, derives summary from input, and verifies getters after emission", async () => {
    const c818 = apifnReportCases.find((c) => c.id === "apifn/report/0818-unreadable-results-slot")!;
    const run818 = await apifnDriver.run(c818, (c818.input as { build: () => unknown }).build());
    expect(run818.details?.reportShape).toBe(true);
    const out818 = (run818.value as Array<Record<string, unknown>>)[0]!;
    expect(out818.results).toHaveLength(3);
    expect((out818.reportMeta as Record<string, unknown>).collection).toBeUndefined();
    expect((out818.reportMeta as Record<string, unknown>).summary).toEqual({ total: 3 });
    // A 2-slot results list must fail the 3-slot reportShape assertion.
    const twoSlots = await apifnDriver.run(c818, { results: [{ request: { url: "https://h.example.test/" } }, {}], reportMeta: { summary: { total: 3 } } });
    expect(twoSlots.details?.reportShape).toBe(false);
    // Summary is derived from input `reportMeta.summary` (non-count fields stripped under withholding, never copied from a counts shortcut).
    const c848 = apifnReportCases.find((c) => c.id === "apifn/report/0848-caller-provenance-incomplete")!;
    const run848 = await apifnDriver.run(c848, c848.input);
    expect(run848.details?.reportShape).toBe(true);
    expect(((run848.value as Array<{ reportMeta: { summary: unknown } }>)[0]!).reportMeta.summary).toEqual({ total: 1 });
    const missingSummary = await apifnDriver.run(c848, { request: { url: "https://h.example.test/", headers: {} }, reportMeta: { collection: "c" } });
    expect(missingSummary.details?.reportShape).toBe(false);

    const c828 = apifnReportCases.find((c) => c.id === "apifn/report/0828-unreadable-report-member")!;
    expect((await apifnDriver.run(c828, (c828.input as { build: () => unknown }).build())).details?.reportShape).toBe(true);

    // Block 660 replays both result slots and requires 2 emitted slots.
    const c660 = apifnReportCases.find((c) => c.id === "apifn/report/0660-snapshot-budget-exhausted")!;
    const run660 = await apifnDriver.run(c660, buildInput(c660));
    expect(run660.details?.reportShape).toBe(true);
    const oneSlot660 = await apifnDriver.run({ ...c660, context: { options: { report: true, reportShape: { resultsLength: 2 } } } }, { results: [{ request: { url: "https://h.example.test/", headers: {} } }] });
    expect(oneSlot660.details?.reportShape).toBe(false);
    expect((run660.value as unknown[])[3]).toMatchObject({ results: [{ request: { body: WITHHELD } }, {}] });

    // Block 552 snapshots diagnostic nodes once and verifies getter read count AFTER full report emission across all 6 positions.
    const c552 = apifnReportCases.find((c) => c.id === "apifn/report/0552-getter-read-once")!;
    const run552 = await apifnDriver.run(c552, (c552.input as { build: () => unknown }).build());
    expect(run552.details).toEqual({ absent: true, echoed: true, verified: true });
    let getterReads = 0;
    const node: Record<string, unknown> = { name: ACCESS };
    Object.defineProperty(node, "value", { enumerable: true, get: () => ((getterReads += 1), getterReads === 1 ? "test-first-val" : "test-second-val") });
    const singleRead = await apifnDriver.run(
      { ...c552, hidden: ["test-first-val"], context: { options: { report: true, verified: true, absent: ["test-first-val", "test-second-val"] } } },
      { request: { url: "https://h.example.test/", headers: {} }, diagnostics: [node], verify: () => getterReads === 1 },
    );
    expect(getterReads).toBe(1);
    expect(singleRead.details).toEqual({ absent: true, verified: true });
  });

  it("withholds a report when a response getter throws during URL fallback", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0828-unreadable-report-member")!;
    const run = await apifnDriver.run(testCase, {
      request: { url: "https://h.example.test/" },
      response: { get headers() { throw new Error("unreadable headers"); }, body: "public response" },
      reportMeta: { collection: "example collection" },
    });
    expect(run.details?.complete).toBe(true);
    expect(run.value).toMatchObject([{ response: { body: WITHHELD }, reportMeta: { collection: undefined } }]);
  });

  it("collects a readable response body when a member throws during URL fallback", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0828-unreadable-report-member")!;
    const value = fake("test-response-", "credential");
    const body = JSON.stringify({ [ACCESS]: value });
    const responses = [
      { get headers() { throw new Error("unreadable headers"); }, body },
      { get size() { throw new Error("unreadable size"); }, body },
    ];
    const run = await apifnDriver.run(testCase, responses.map((response) => ({
      request: { url: "https://h.example.test/" },
      response,
      echo: `echo ${value}`,
    })));
    expect(run.value).toMatchObject(responses.map(() => ({ response: { body: WITHHELD }, echo: "echo [REDACTED]" })));
  });

  it("checks the collection echo before emission can add a value", async () => {
    const testCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2591-reentrant-provenance")!;
    const value = fake("test-", "emission-only");
    let emissionReads = 0;
    const run = await apifnDriver.run(testCase, {
      echo: `echo ${value}`,
      prepare: (registry: { collectRequest: (request: Record<string, unknown>) => void }) => ({
        response: {
          url: "https://h.example.test/",
          body: "public response",
          get size() {
            emissionReads += 1;
            registry.collectRequest({ url: `https://h.example.test/?${ACCESS}=${value}` });
            return undefined;
          },
        },
      }),
    });
    expect(emissionReads).toBe(1);
    expect(run.value).toMatchObject([{ echo: `echo ${value}` }]);
  });

  it("redacts own summary text fields named like inherited properties", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0828-unreadable-report-member")!;
    const value = fake("test-summary-", "credential");
    const run = await apifnDriver.run(testCase, {
      request: { url: "https://h.example.test/", headers: { "x-api-key": value } },
      reportMeta: { summary: { total: 1, constructor: `summary ${value}` } },
    });
    expect(run.value).toMatchObject([{ reportMeta: { summary: { total: 1, constructor: "summary [REDACTED]" } } }]);
  });

  it("separates upstream clipping from the redacted body byte cap", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0295-clipped-body-no-limit")!;
    const short = "test7";
    const long = fake("test-", "longer-than-marker-value");
    const prefix = long.slice(0, -2);
    const clipped = `see ${short} and ${prefix}`;
    const intact = `see ${long} and ${prefix}`;
    const run = await apifnDriver.run({ ...testCase, context: { knownSecrets: [short, long], options: { bodyLimit: Infinity } } }, [
      { response: { headers: {}, body: clipped, size: Buffer.byteLength(clipped) + 1 } },
      { response: { headers: {}, body: intact, size: Buffer.byteLength(intact) } },
    ]);
    expect(run.value).toMatchObject([
      { response: { body: "see [REDACTED] and " } },
      { response: { body: `see [REDACTED] and ${prefix}` } },
    ]);
  });

  it("caps marker expansion separately from upstream clipping at a finite report body limit", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0295-clipped-body-no-limit")!;
    const short = "test7";
    const longer = fake("test-", "second");
    const intact = `sent successfully: ${short}`;
    const clipped = `${short} ${longer.slice(0, -2)}`;
    // The frozen reporter applies capBody to the redacted text, with upstream clipping read from the raw size.
    const run = await apifnDriver.run({
      ...testCase, context: { knownSecrets: [short, longer], options: { bodyLimit: 24 } },
    }, [
      { response: { headers: {}, body: intact, size: Buffer.byteLength(intact) } },
      { response: { headers: {}, body: clipped, size: Buffer.byteLength(clipped) + 1 } },
    ]);
    expect(run.value).toMatchObject([
      { response: { body: "sent successfully: [REDA" } },
      { response: { body: "[REDACTED] " } },
    ]);
  });

  it("caps marker expansion at a complete UTF-8 character", async () => {
    const testCase = apifnReportCases.find((c) => c.id === "apifn/report/0295-clipped-body-no-limit")!;
    const short = "test7";
    const body = `${short} é💡`;
    const run = await apifnDriver.run({
      ...testCase, context: { knownSecrets: [short], options: { bodyLimit: 14 } },
    }, { response: { headers: {}, body, size: Buffer.byteLength(body) } });
    expect(run.value).toMatchObject([{ response: { body: "[REDACTED] é" } }]);
  });

  it("exercises real LogFn lifecycle transitions and event assertions for blocks 63, 79, 91, 127, 199, 232 and 257", async () => {
    const c63 = apifnReportCases.find((c) => c.id === "apifn/logfn-boundary/0063-failed-errored-diagnostics")!;
    const run63 = await apifnDriver.run(c63, c63.input);
    expect(run63.details?.lifecycleCheck).toBe(true);
    const wrong63 = await apifnDriver.run({ ...c63, context: { options: { ...c63.context?.options, lifecycleCheck: [{ errorCalls: 1, warnCalls: 2 }] } } }, c63.input);
    expect(wrong63.details?.lifecycleCheck).toBe(false);

    for (const id of ["apifn/logfn-boundary/0079-direct-request-complete", "apifn/logfn-boundary/0091-later-request-reveals"]) {
      const tc = apifnReportCases.find((c) => c.id === id)!;
      const run = await apifnDriver.run(tc, tc.input);
      expect(run.details, id).toEqual({ absent: true, lifecycleCheck: true });
    }
    const c199 = apifnReportCases.find((c) => c.id === "apifn/logfn-boundary/0199-streamed-fields-not-leaked")!;
    const rows199 = c199.input as Array<{ events: Array<{ op: string; result?: Record<string, unknown> }> }>;
    expect(rows199.map((r, i) => r.events[1]?.result?.[(["method", "status", "duration"] as const)[i]!])).toEqual(Array(3).fill(c199.hidden[0]));
    expect((await apifnDriver.run(c199, c199.input)).details?.absent).toBe(true);

    const c127 = apifnReportCases.find((c) => c.id === "apifn/logfn-boundary/0127-release-after-throw")!;
    const run127 = await apifnDriver.run(c127, c127.input);
    expect(run127.details?.lifecycleCheck).toBe(true);
    // Requiring no throw on block 127 must fail.
    const wrong127 = await apifnDriver.run({ ...c127, context: { options: { ...c127.context?.options, lifecycleCheck: [{ threw: false, errorCalls: 1 }] } } }, c127.input);
    expect(wrong127.details?.lifecycleCheck).toBe(false);

    const c257 = apifnReportCases.find((c) => c.id === "apifn/logfn-boundary/0257-overlap-no-results-drops-streamed")!;
    const run257 = await apifnDriver.run(c257, c257.input);
    expect(run257.details?.lifecycleCheck).toBe(true);
    expect(run257.details?.absent).toBe(true);
    // Requiring a throw on block 257 must fail (overlap drop does not throw).
    const wrong257 = await apifnDriver.run({ ...c257, context: { options: { ...c257.context?.options, lifecycleCheck: [{ threw: true, errorCalls: 0 }] } } }, c257.input);
    expect(wrong257.details?.lifecycleCheck).toBe(false);

    // Widening redactHeaders on an overlapping run must retain secrets already collected by the earlier open run.
    const priorSecret = fake("test-", "prior-open-secret");
    const widenRun = await apifnDriver.run(
      { ...c127, hidden: [priorSecret], context: { options: { provenance: false, absent: [priorSecret] } } },
      {
        events: [
          { op: "start", named: [{ apiKey: priorSecret }], redactHeaders: [] },
          { op: "start", named: [{}], redactHeaders: ["x-extra-secret"] },
          { op: "complete", results: [{ url: "https://h.example.test/a", reportMeta: { error: `echo ${priorSecret}` } }] },
        ],
      },
    );
    expect(widenRun.details?.absent).toBe(true);

    // 0232 models all 9 distinct overlap rows (3 overlap orders x 3 configs) plus 2 sequential masked rows = 11 unique inputs.
    const c232 = apifnReportCases.find((c) => c.id === "apifn/logfn-boundary/0232-overlapping-redact-headers-masked")!;
    const seqs232 = (c232.input as Array<{ events: unknown[] }>).map((row) => JSON.stringify(row.events));
    expect(seqs232).toHaveLength(11);
    expect(new Set(seqs232).size).toBe(11);
  });

  const replayCase = (id: string) => apifnCases.find((testCase) => testCase.id === `apifn/${id}`)!;

  it.each([
    ["2130-candidate-parse-work-url", "redactUrl"],
    ["2130-candidate-parse-work-location", "redactHeaders"],
    ["3176-round23-view-work-url", "redactUrl"],
    ["3176-round23-view-work-location", "redactHeaders"],
    ["3176-round23-view-work-referer", "redactHeaders"],
  ] as const)("measures the large work input of %s through public %s", async (id, entry) => {
    const testCase = replayCase(`families/${id}`);
    const work = workInputs.get(testCase.id)!;
    const [largeInput] = work.at(work.sizes[1]) as unknown[];
    const spy = vi.spyOn(redactors, entry);
    try {
      const run = await apifnDriver.run(testCase, buildInput(testCase));
      expect(spy.mock.calls.some(([input]) => JSON.stringify(input) === JSON.stringify(largeInput))).toBe(true);
      expect(run.details?.linear).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps readable results and redirect hops when a report list length is incomplete", async () => {
    const testCase = replayCase("report/1135-non-integer-lengths-no-throw");
    const inputs = buildInput(testCase) as unknown[];
    // The last two length groups omit attempts and assertions.
    const run = await apifnDriver.run(testCase, [inputs[36], inputs[40], inputs[16]]);
    const [infinite, oversized, fractional] = run.value as Array<{
      results?: unknown[];
      response?: { redirects?: unknown[] };
    }>;
    for (const report of [infinite, oversized]) {
      expect.soft(report?.results).toHaveLength(READ_CAP);
      expect.soft(report?.results?.slice(0, 2)).toMatchObject([
        { request: { url: WITHHELD } },
        { request: { url: WITHHELD, headers: { authorization: WITHHELD } } },
      ]);
    }
    expect(fractional?.response?.redirects).toEqual([{ status: 302, url: WITHHELD, location: WITHHELD }]);
  });

  it.each(["attempts", "assertions"] as const)("keeps block 1135 %s within the converted lengths", (field) => {
    const testCase = replayCase("report/1135-non-integer-lengths-no-throw");
    const rows = buildInput(testCase) as Array<{
      results?: Array<Partial<Record<typeof field, { length: unknown }>>>;
    }>;
    const lengths = rows.flatMap(({ results }) => {
      const list = results?.[0]?.[field];
      return list ? [list.length] : [];
    });
    expect(lengths).toEqual([-1, 0.5, 1.5, "1", "0", Number.NaN]);
  });

  it("preserves bounded malformed result slots and distinguishes warnings, attempts, and assertions", async () => {
    const untrusted = replayCase("report/1068-untrusted-length-no-throw");
    const out = await apifnDriver.run(untrusted, buildInput(untrusted));
    expect(out.details).toMatchObject({ complete: true, reportShape: true });
    const positions = out.value as Array<{ results?: Array<Record<string, unknown>> }>;
    for (const [i, field] of ["warnings", "attempts", "assertions"].entries()) {
      expect(positions[7 + i]?.results?.[0]).toMatchObject({ [field]: [] });
    }

    const fractional = replayCase("report/1135-non-integer-lengths-no-throw");
    const run = await apifnDriver.run(fractional, buildInput(fractional));
    const rows = run.value as unknown[];
    expect(run.details).toMatchObject({ complete: true, absent: true, reportShape: true });
    expect(rows.slice(12, 16)).toMatchObject([
      { results: [{ request: { url: WITHHELD } }] },
      { results: [{ warnings: [WITHHELD] }, { error: WITHHELD }] },
      { results: [{ attempts: [{ attempt: 1 }] }, { error: WITHHELD }] },
      { results: [{ assertions: [{ passed: true }] }, { error: WITHHELD }] },
    ]);
  });

  it("checks the exact two result slots of the integer-length guard", async () => {
    const guard = replayCase("report/1140-integer-length-guard");
    const input = buildInput(guard) as { results: Array<{ name?: string; error?: string }> };
    expect((await apifnDriver.run(guard, input)).details?.reportShape).toBe(true);
    input.results[0]!.name = "wrong";
    expect((await apifnDriver.run(guard, input)).details?.reportShape).toBe(false);
    input.results[0]!.name = "a";
    input.results[1]!.error = "wrong";
    expect((await apifnDriver.run(guard, input)).details?.reportShape).toBe(false);
  });

  it("withholds both results in the report and LogFn sinks for all three provenance losses", async () => {
    for (const id of ["report/1167-lost-provenance-caller-fields", "report/1167-lost-provenance-logfn"]) {
      const testCase = replayCase(id);
      const out = await apifnDriver.run(testCase, buildInput(testCase));
      const sinkCheck = id.endsWith("logfn") ? "lifecycleCheck" : "withheld";
      expect(out.value).toHaveLength(3);
      expect(out.details).toMatchObject({ absent: true, complete: true, [sinkCheck]: true });
    }
  });

  it("uses buffered diagnostics when completion cannot read the report and preserves its readable counts", async () => {
    const testCase = replayCase("logfn-boundary/0189-unreadable-report-withholds-buffered");
    const out = await apifnDriver.run(testCase, buildInput(testCase));
    expect(out.details).toMatchObject({ complete: true, lifecycleCheck: true });
    for (const row of out.value as Array<{ events: unknown[] }>) {
      expect(row.events).toContainEqual(expect.objectContaining({
        event: "collection_request_diagnostics", message: WITHHELD, payload: expect.objectContaining({ request_name: WITHHELD }),
      }));
    }
    const readable = await apifnDriver.run(testCase, {
      events: [{ op: "complete", reportMeta: { results: [{ name: "from report", status: "passed" }] } }],
    });
    expect(readable.value).toMatchObject([{ events: expect.arrayContaining([
      expect.objectContaining({ event: "collection_request_result", payload: expect.objectContaining({ request_name: "from report" }) }),
    ]) }]);
  });

  it("checks callback fields separately for configured, sequential, and abandoned runs", async () => {
    for (const [id, event] of [
      ["logfn-boundary/0232-overlapping-redact-headers-masked", "requestStart"],
      ["logfn-boundary/0232-sequential-redact-headers-kept", "requestStart"],
      ["logfn-boundary/0244-abandoned-run-does-not-withhold", "complete"],
    ] as const) {
      const testCase = replayCase(id);
      const input = structuredClone(testCase.input);
      const row = (Array.isArray(input) ? input[0] : input) as {
        events: Array<{ op: string; item?: { path?: string }; results?: Array<{ name?: string }> }>;
      };
      expect((await apifnDriver.run(testCase, input)).details?.lifecycleCheck).toBe(true);
      const changed = row.events.find((entry) => entry.op === event)!;
      if (event === "requestStart") changed.item!.path = "wrong path";
      else changed.results![0]!.name = "wrong name";
      expect((await apifnDriver.run(testCase, input)).details?.lifecycleCheck).toBe(false);
    }
  });

  it("emits one JSON body after collection and only builds a fallback on failure", async () => {
    const testCase = replayCase("families/2750-json-container-snapshot");
    const out = await apifnDriver.run(testCase, buildInput(testCase));
    expect(out.details).toMatchObject({ absent: true, expected: true, eitherCompleteOrEchoed: true });
    expect(out.value).toEqual(expect.arrayContaining([expect.objectContaining({ emitted: expect.objectContaining({ note: "safe sibling" }) })]));
    for (const row of out.value as Array<Record<string, unknown>>) {
      expect(row.request ?? row.response).toBeUndefined();
    }
    const nestedGetters = (buildInput(testCase) as Array<{ response?: { body?: { list?: unknown[] } } }>)
      .filter((row) => Object.values(Object.getOwnPropertyDescriptors(row.response?.body?.list?.[0] ?? {})).some((slot) => slot.get));
    expect(nestedGetters).toHaveLength(3);
    const nested = await apifnDriver.run(testCase, nestedGetters);
    for (const row of nested.value as Array<{ emitted: Record<string, unknown> }>) {
      expect(Object.keys(row.emitted).sort()).toEqual(["item", "note"]);
      expect(row.emitted.note).toBe("safe sibling");
    }
    const build = () => ({ note: "safe sibling" });
    const run = (body: object) => apifnDriver.run(testCase, { response: { body }, jsonBodyReplay: { side: "response", build } });
    expect((await run({ note: "wrong sibling" })).value).toMatchObject([{ emitted: { note: "wrong sibling" } }]);
    const broken = { get item() { throw new Error("unreadable"); } };
    expect((await run(broken)).value).toMatchObject([{ emitted: { note: "safe sibling" } }]);
  });

  it("anchors the credential attribute at the start of all three XML carriers", async () => {
    for (const carrier of ["text", "xml", "plain"]) {
      const testCase = replayCase(`families/2490-xml-start-tag-cred-${carrier}`);
      const input = [...testCase.input as string[]];
      expect((await apifnDriver.run(testCase, input)).details?.matches).toBe(true);
      input[0] = `leading text ${input[0]}`;
      expect((await apifnDriver.run(testCase, input)).details?.matches).toBe(false);
    }
  });

  it("uses the public URL redactor for the inherited base userinfo floor", async () => {
    const testCase = replayCase("families/2868-api71-userinfo-todo-url");
    const out = await apifnDriver.run(testCase, buildInput(testCase));
    expect(out.details).toMatchObject({ absent: true, targetCheck: true });
    const outputs = out.value as string[];
    expect(outputs).toHaveLength(20);
    expect(outputs.join("\n")).not.toMatch(/test-user|test-base-pass|test(?:%3a|:)base/i);
    if (!RECORD) expect(readFloor("apifn")?.implementation).toBe(apifnDriver.implementation);
  });

  it("checks API-71 per-row userinfo parts, XML tail/idempotence, shared JSON read-count/sibling, and exact kept counts", async () => {
    const hdrCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2865-api71-userinfo-headers")!;
    const colCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2865-api71-userinfo-collect")!;
    const todoUrlCase = replayCase("families/2868-api71-userinfo-todo-url");
    expect((await apifnDriver.run(hdrCase, hdrCase.input)).details?.targetCheck).toBe(true);
    const colRun = await apifnDriver.run(colCase, colCase.input);
    expect(colRun.details?.targetCheck).toBe(true);
    expect((colRun.value as Array<{ scrubbedUrl?: string }>)[0]?.scrubbedUrl).toBeDefined();
    // An absolutized output for a relative Location must fail targetCheck.
    const badRel = await apifnDriver.run(
      {
        ...hdrCase,
        context: {
          options: {
            provenance: false,
            bases: ["https://h.example.test/a/b"],
            shown: ["location"],
            targetCheck: [{ ref: `../cb?${ACCESS}=x1&ok=1`, hop: "https://h.example.test/a/b", relative: true, mustStayRelative: true, safeParam: ["ok", "1"] }],
          },
        },
      },
      [{ location: `https://h.example.test/cb?${ACCESS}=x1&ok=1` }],
    );
    expect(badRel.details?.targetCheck).toBe(false);
    // Decoded base userinfo spelling `test:base` on a percent-encoded row must fail targetCheck even when target host/path match.
    const leakedDecoded = await apifnDriver.run(
      {
        ...todoUrlCase,
        entry: "apifn.redactText",
        hidden: [],
        safe: [],
        context: {
          options: {
            provenance: false,
            targetCheck: [{ ref: `../cb?${ACCESS}=x1&ok=1`, hop: "https://h.example.test/a/b", relative: true, safeParam: ["ok", "1"], absent: ["test-user@x", "test:base"] }],
          },
        },
      },
      [["https://", "test", ":", "base", "@h.example.test/cb?ok=1"].join("")],
    );
    expect(leakedDecoded.details?.targetCheck).toBe(false);

    // Block 2923 unquoted client_secret redactText checks second-pass stability and end-of-output tail.
    const xml2923 = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2923-api71-xml-todo-unquoted-secret")!;
    expect((await apifnDriver.run(xml2923, xml2923.input)).details).toEqual({ keeps: true, matches: true, stable: true });
    const trailingExtra = await apifnDriver.run(
      { ...xml2923, context: { options: { provenance: false, matches: [" tail$"] } } },
      ["<password>x</password> tail extra"],
    );
    expect(trailingExtra.details?.matches).toBe(false);

    // Block 2985 checks collector read counts (1 or 2), capture-or-throw, absence, and per-row safe sibling (23/24 rows).
    const shared2985 = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2985-api71-shared-todo-getter")!;
    expect((await apifnDriver.run(shared2985, (shared2985.input as { build: () => unknown }).build())).details).toEqual({
      absent: true, eitherCompleteOrEchoed: true, keeps: true, verified: true,
    });
    const badReads2985 = await apifnDriver.run(
      { ...shared2985, hidden: [], safe: [], context: { options: { provenance: false, verified: true, eitherCompleteOrEchoed: true, shown: ["response.body"], keeps: ["safe sibling"] } } },
      { response: { headers: { "content-type": "application/json" }, body: { [ACCESS]: "test-s-val", note: "safe sibling" } }, echo: "echo test-s-val", verify: () => false },
    );
    expect(badReads2985.details).toEqual({ eitherCompleteOrEchoed: true, keeps: true, verified: false });
    const accessFirst2985 = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2985-api71-shared-todo-access-first")!;
    expect((await apifnDriver.run(accessFirst2985, (accessFirst2985.input as { build: () => unknown }).build())).details).toEqual({
      absent: true, verified: true,
    });

    // Block 2176 kept counts verify exact spelling and type via `expected`.
    const c2176 = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2176-count-spellings-kept")!;
    expect((await apifnDriver.run(c2176, c2176.input)).details).toEqual({ expected: true, parses: true });

    // Response with explicit `url: undefined` and a request.url getter still falls back to requestUrl once without double-reading the getter.
    let reqUrlReads = 0;
    const reqObj: Record<string, unknown> = { headers: {} };
    Object.defineProperty(reqObj, "url", { enumerable: true, get: () => ((reqUrlReads += 1), "https://h.example.test/a/b") });
    const fallbackRun = await apifnDriver.run(
      { ...shared2985, hidden: [], safe: [], context: { options: { provenance: false, echoed: ["echo [REDACTED]"] } } },
      { request: reqObj, response: { url: undefined, headers: { location: `../cb?${ACCESS}=test-fallback-val` } }, echo: "echo test-fallback-val" },
    );
    expect(reqUrlReads).toBe(1);
    expect(fallbackRun.details?.echoed).toBe(true);
  });

  it("checks suffix retention and uncapped second-pass stability on block 2007 and lenient per-output absent decoding", async () => {
    for (const id of ["apifn/families/2007-ledger-triggers-url", "apifn/families/2007-ledger-triggers-location", "apifn/families/2007-ledger-triggers-form"]) {
      const testCase = apifnFamilyPart2Cases.find((c) => c.id === id)!;
      expect(testCase.expect, id).toMatchObject({ suffixCheck: true, stable: true });
      const run = await apifnDriver.run(testCase, testCase.input);
      expect(run.details, id).toMatchObject({ suffixCheck: true, stable: true });
    }
    // Missing suffix on a non-structural row must fail suffixCheck.
    const url2007 = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2007-ledger-triggers-url")!;
    const missingSuffix = await apifnDriver.run(
      { ...url2007, context: { options: { provenance: false, registers: [["test-left/test-right"]], suffixCheck: { suffix: "r=a%2fb", present: [true] } } } },
      ["https://h.example.test/a/test-left/test-right/b"],
    );
    expect(missingSuffix.details?.suffixCheck).toBe(false);
    // One malformed UTF-8 percent escape in row 0 must not disable decoded absent checking on row 1.
    const malformedAbsent = await apifnDriver.run(
      { ...url2007, entry: "apifn.redactText", hidden: [], safe: ["ok"], context: { options: { provenance: false, absent: ["leaked"], decoded: true } } },
      ["ok %E0%A4 malformed", "ok %6Ceaked"],
    );
    expect(malformedAbsent.details?.absent).toBe(false);
    // In non-report mode, a throwing hop must not trigger a per-hop driver fallback that re-collects redirects.
    let hop0Reads = 0;
    const afterThrowVal = fake("test-", "after-throw-hop");
    const redirects: unknown[] = [undefined, { url: `${["https://u", afterThrowVal].join(":")}@h.example.test/v`, location: "https://h.example.test/w" }];
    Object.defineProperty(redirects, "0", { enumerable: true, get() { hop0Reads += 1; throw new Error("test-hop-throws"); } });
    const noFallback = await apifnDriver.run(
      { ...url2007, entry: "apifn.collectThenScrub", hidden: [], safe: ["ok"], context: { options: { provenance: false, complete: false, verified: true } } },
      { response: { url: "https://h.example.test/final", headers: {}, redirects }, verify: () => hop0Reads === 1 },
    );
    expect(noFallback.details).toEqual({ complete: true, verified: true });
  });

  it("runs a parsed value through redactJsonValue with its configured names, a root array as one value", async () => {
    const value = fake("test-", "json-leaf");
    const run = await apifnDriver.run(
      { ...apifnCases[0]!, entry: "apifn.redactJsonValue", context: { options: { provenance: false } }, hidden: [value] },
      { access_token: value, note: "keep-this" },
    );
    expect(run.value).toEqual({ access_token: "[REDACTED]", note: "keep-this" });
    const parsed = async (input: unknown) => (await apifnDriver.run(
      { ...apifnCases[0]!, entry: "apifn.redactJsonValue", context: { options: { redactHeaders: ["custom-count"] } }, hidden: [value] },
      input,
    )).value;
    expect(await parsed({ "return?custom-count": 1234 })).toEqual({ "return?custom-count": "[REDACTED]" });
    expect(await parsed(["custom-count", value])).toEqual(["custom-count", "[REDACTED]"]);
  });

  it.each([
    { state: "present", response: { body: '{"value":"test-body-value"}' } },
    { state: "absent", response: {} },
  ])("withholds required report fields and accepts the marker for a within check when the response body is $state", async ({ response }) => {
    const redirects = [{ status: 302, location: "/next" }, { status: 302, url: "https://example.test/next" }];
    const input = { request: {}, response: { ...response, redirects } };
    const testCase = apifnFamilyCases.find((entry) => entry.id === "apifn/families/0463-relative-hop-base")!;
    const run = await apifnDriver.run({
      ...testCase,
      context: { options: { report: true, member: ["within"], withheld: ["request.body"] } },
    }, input);

    expect(run.value).toMatchObject([{
      url: undefined,
      request: { url: WITHHELD, headers: undefined, body: undefined },
      response: {
        url: undefined,
        headers: undefined,
        body: WITHHELD,
        redirects: [{ url: WITHHELD, location: WITHHELD }, { url: WITHHELD, location: WITHHELD }],
      },
      sibling: undefined,
      echo: undefined,
    }]);
    expect(run.details).toEqual({ member: true, withheld: false });
  });

  it.each([
    ["report/1207-scheme-values-work-public", "redactUrl"],
  ] as const)("times the large work input of %s through public %s", async (id, entry) => {
    const testCase = replayCase(id);
    const work = workInputs.get(testCase.id)!;
    expect(work.publicRedactor).toBe(true);
    expect(work.mode).toBe("fastest-3");
    expect(work.sizes).toEqual([2000, 16_000]);
    const smallInput = work.at(work.sizes[0]);
    const largeInput = work.at(work.sizes[1]);
    const spy = vi.spyOn(redactors, entry);
    try {
      const run = await apifnDriver.run(testCase, buildInput(testCase));
      expect(spy.mock.calls.map(([input]) => input)).toEqual([
        largeInput, largeInput, largeInput,
        smallInput, smallInput, smallInput, smallInput,
      ]);
      expect(run.details?.linear).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("requires dedicated manifest entries for all 34 split-reference report blocks including 1207", () => {
    const dedicatedReportBlocks = [
      53, 138, 184, 193, 262, 281, 295, 357, 438, 445, 452, 544, 552,
      631, 648, 660, 818, 828, 838, 848, 861, 873, 990, 1017, 1028, 1048,
      1068, 1135, 1140, 1167, 1199, 1207, 1243, 1255,
    ];
    const reportCovered = new Set(
      apifnReportCases
        .filter((c) => c.origin.source === SPLIT_FAMILIES_SOURCE)
        .map((c) => Number(c.id.split("/")[2]!.split("-")[0])),
    );
    expect(dedicatedReportBlocks).toHaveLength(34);
    expect(dedicatedReportBlocks.filter((line) => !reportCovered.has(line))).toEqual([]);
  });

  it.each([
    ["report/1135-non-integer-lengths-capped-attempts", "attempts", { attempt: 1 }, { attempt: 2, error: WITHHELD }],
    ["report/1135-non-integer-lengths-capped-assertions", "assertions", { passed: true }, { passed: false, expected: WITHHELD }],
  ] as const)("keeps withheld %s fields and empty slots on block 1135 Infinity and 2**32 rows", async (id, field, slot0, slot1) => {
    const testCase = replayCase(id);
    const inputs = buildInput(testCase) as Array<{ results: Array<Record<string, { length: unknown }>> }>;
    expect(inputs.map((row) => row.results[0]![field]!.length)).toEqual([Number.POSITIVE_INFINITY, 2 ** 32]);
    const run = await apifnDriver.run(testCase, inputs);
    expect(run.details).toEqual({ absent: true, complete: true, reportShape: true });
    for (const report of run.value as Array<{ results: Array<Record<string, unknown>> }>) {
      const list = report.results[0]![field] as unknown[];
      expect(list).toHaveLength(READ_CAP);
      expect(list[0]).toEqual(slot0);
      expect(list[1]).toEqual(slot1);
      expect(list.slice(2).every((slot) => slot === undefined)).toBe(true);
      expect(JSON.parse(JSON.stringify(list.slice(0, 3)))).toEqual([slot0, slot1, null]);
      expect(report.results[1]!.error).toBe(WITHHELD);
    }
    // Reverting withholdListFields drops the withheld error/expected field, fills empty slots with WITHHELD, and fails reportShape.
    const withoutFields = await apifnDriver.run(
      { ...testCase, context: { ...testCase.context, options: { ...testCase.context?.options, withholdListFields: false } } },
      buildInput(testCase),
    );
    expect(withoutFields.details?.reportShape).toBe(false);
  }, 20_000);

  it.each([
    "2007-ledger-triggers-form-internal",
    "2030-dot-segment-form-internal",
    "2176-count-spellings-masked-internal",
    "2176-count-spellings-kept-internal",
    "2339-url-token-json-internal",
    "2339-url-token-form-internal",
  ] as const)("replays %s through redactBodyIn instead of public redactBody", async (id) => {
    const testCase = replayCase(`families/${id}`);
    const input = buildInput(testCase) as unknown[];
    const bodyInSpy = vi.spyOn(redactors, "redactBodyIn");
    const bodySpy = vi.spyOn(redactors, "redactBody");
    try {
      const run = await apifnDriver.run(testCase, input);
      expect(bodyInSpy.mock.calls.length).toBeGreaterThanOrEqual(input.length);
      expect(bodySpy).not.toHaveBeenCalled();
      if (testCase.expect) expect(expectedDetails(run.details, testCase.expect)).toEqual(testCase.expect);
    } finally {
      bodyInSpy.mockRestore();
      bodySpy.mockRestore();
    }
  });

  it("checks block 2339 internal form suffix after one strict decode and absence after a separate decode", async () => {
    const testCase = replayCase("families/2339-url-token-form-internal");
    const opts = testCase.context?.options as { decoded?: unknown; decodedKeeps?: unknown; keeps: string[]; registers: string[][] };
    expect(opts.decodedKeeps).toBe("strict-once");
    expect(opts.decoded).toBe("strict-then-safe");
    const inputs = buildInput(testCase) as string[];
    const queryRowIndex = inputs.findIndex((row) => row.includes("%3Fr%3D1"));
    expect(queryRowIndex).toBeGreaterThanOrEqual(0);
    const oneRowCase = {
      ...testCase,
      context: {
        ...testCase.context,
        options: {
          ...opts,
          keeps: [opts.keeps[queryRowIndex]],
          registers: [opts.registers[queryRowIndex]],
        },
      },
    };
    const spy = vi.spyOn(redactors, "redactBodyIn");
    try {
      spy.mockReturnValue("next=https%3A%2F%2Fh.example.test%2Fa%2F%5BREDACTED%5D%3Fr%253D1&x=1");
      const doubleEncodedSuffix = await apifnDriver.run(oneRowCase, [inputs[queryRowIndex]]);
      expect(doubleEncodedSuffix.details?.keeps).toBe(false);
      expect(doubleEncodedSuffix.details?.absent).toBe(true);
      spy.mockReturnValue("next=https%3A%2F%2Fh.example.test%2Fa%2F%2568idden%3Fr%3D1&x=1");
      const doubleEncodedSecret = await apifnDriver.run(oneRowCase, [inputs[queryRowIndex]]);
      expect(doubleEncodedSecret.details?.keeps).toBe(true);
      expect(doubleEncodedSecret.details?.absent).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("checks top-level other === 1 on block 2176 internal masked rows and rejects nested or string values", async () => {
    const testCase = replayCase("families/2176-count-spellings-masked-internal");
    const opts = testCase.context?.options as { jsonFields?: unknown; keeps: string[]; registers: string[][] };
    expect(opts.jsonFields).toEqual({ other: 1 });
    expect(testCase.expect?.jsonFields).toBe(true);
    const singleRow = {
      ...testCase,
      context: { ...testCase.context, options: { ...opts, keeps: [opts.keeps[0]], registers: [opts.registers[0]] } },
    };
    const [firstInput] = buildInput(testCase) as string[];
    const spy = vi.spyOn(redactors, "redactBodyIn");
    try {
      spy.mockReturnValue('{\n  "nested": {\n    "other": 1\n  }\n}');
      expect((await apifnDriver.run(singleRow, [firstInput])).details).toMatchObject({ parses: true, keeps: true, jsonFields: false });
      spy.mockReturnValue('{\n  "other": "1"\n}');
      expect((await apifnDriver.run(singleRow, [firstInput])).details).toMatchObject({ parses: true, jsonFields: false });
      spy.mockReturnValue('{\n  "other": 1\n}');
      expect((await apifnDriver.run(singleRow, [firstInput])).details).toMatchObject({ parses: true, keeps: true, jsonFields: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("checks block 2339 internal JSON absence with single strict-safe decode and fails on invalid %FF escapes", async () => {
    const testCase = replayCase("families/2339-url-token-json-internal");
    const opts = testCase.context?.options as { decoded?: unknown; keeps: string[]; registers: string[][] };
    expect(opts.decoded).toBe("strict-safe");
    const inputs = buildInput(testCase) as string[];
    const rowIdx = inputs.findIndex((row) => row.includes("?r=1"));
    expect(rowIdx).toBeGreaterThanOrEqual(0);
    const singleRow = {
      ...testCase,
      context: { ...testCase.context, options: { ...opts, keeps: [opts.keeps[rowIdx]], registers: [opts.registers[rowIdx]] } },
    };
    const spy = vi.spyOn(redactors, "redactBodyIn");
    try {
      spy.mockReturnValue(JSON.stringify({ next: "https://h.example.test/a/[REDACTED]%FF?r=1" }));
      expect((await apifnDriver.run(singleRow, [inputs[rowIdx]])).details).toMatchObject({ keeps: true, absent: false });
      spy.mockReturnValue(JSON.stringify({ next: "https://h.example.test/a/[REDACTED]%2?r=1" }));
      expect((await apifnDriver.run(singleRow, [inputs[rowIdx]])).details).toMatchObject({ keeps: true, absent: true });
      spy.mockReturnValue(JSON.stringify({ next: "https://h.example.test/a/%68idden?r=1" }));
      expect((await apifnDriver.run(singleRow, [inputs[rowIdx]])).details).toMatchObject({ keeps: true, absent: false });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["2140-candidate-masks-url", 1, 17, /;x=c:/g],
    ["2320-candidate-over-bound-url", 1, 80, /;x=c\d+:/g],
    ["2430-candidate-kinds-sibling-url", 12, 200, /;(?:access_token|token|x)=/g],
  ] as const)("replays %s through public redactUrl on a fresh reference apart from collection", async (id, rowCount, candidateCount, candidateRe) => {
    const testCase = replayCase(`families/${id}`);
    const inputs = buildInput(testCase) as string[];
    expect(inputs).toHaveLength(rowCount);
    for (const url of inputs) expect(url.match(candidateRe) ?? []).toHaveLength(candidateCount);
    const urlSpy = vi.spyOn(redactors, "redactUrl");
    const regSpy = vi.spyOn(redactors, "createCredentialRegistry");
    try {
      const run = await apifnDriver.run(testCase, inputs);
      expect(urlSpy).toHaveBeenCalledTimes(rowCount);
      expect(regSpy).not.toHaveBeenCalled();
      for (let i = 0; i < rowCount; i += 1) {
        expect(urlSpy.mock.calls[i]?.[0]).toBe(inputs[i]);
        expect(urlSpy.mock.calls[i]?.[1]?.registry).toBeUndefined();
      }
      expect(run.details).toEqual({ absent: true });
    } finally {
      urlSpy.mockRestore();
      regSpy.mockRestore();
    }
  });

  it("has a case for every redact-families block of lines 3197 to 4621 (all 111 blocks, API-80 todos included)", () => {
    // Block starts in apifn/core/__tests__/redact-families.test.ts at 93b96d34b, lines 3197 to 4621 (111 blocks).
    const blocks = [
      3221, 3235, 3239, 3247, 3257, 3270, 3282, 3298, 3313, 3322, 3330, 3354, 3370, 3397, 3418, 3432,
      3456, 3465, 3478, 3490, 3502, 3525, 3534, 3544, 3564, 3582, 3590, 3601, 3614, 3621, 3633, 3644, 3653, 3660, 3675,
      3700, 3717, 3734, 3748, 3762, 3782, 3789, 3799, 3822, 3841, 3863, 3881, 3897, 3910, 3920, 3931, 3968,
      3998, 4004, 4010, 4016, 4032, 4047, 4052, 4059, 4071, 4087, 4100, 4108, 4119, 4128, 4139, 4157, 4170, 4192, 4202,
      4227, 4241, 4252, 4271, 4289, 4290, 4306, 4320, 4334, 4335, 4336, 4337,
      4363, 4371, 4384, 4399, 4414, 4427, 4437, 4444, 4449, 4459, 4468, 4478, 4499, 4500,
      4519, 4528, 4536, 4542, 4548, 4559, 4565, 4581, 4587, 4591, 4595, 4605, 4609, 4616,
    ];
    const covered = new Set(apifnFamilyPart3Cases.map((testCase) => Number(testCase.id.split("/")[2]!.split("-")[0])));
    expect(blocks).toHaveLength(111);
    const uncovered = blocks.filter((start, index) => ![...covered].some((line) => line >= start && line < (blocks[index + 1] ?? 4622)));
    expect(uncovered).toEqual([]);
  });

  const api80Ids = new Set(apifnApi80Cases.map((testCase) => testCase.id));
  it.each([
    "apifn/api80/0032-walkjson-unreadable-slot-siblings",
    "apifn/api80/0032-walkjson-unreadable-slot-collect",
    "apifn/api80/0050-walkjson-shared-throwing-getter",
    "apifn/api80/0050-walkjson-shared-throwing-getter-walk",
    "apifn/api80/0069-walkjson-standalone-width-recheck-getter",
    "apifn/api80/0079-walkjson-standalone-width-recheck-proxy",
    "apifn/api80/0098-headermap-stops-at-first-new-name",
    "apifn/api80/0183-walkjson-unreadable-descriptor-collect",
    "apifn/api80/0204-walkjson-budget-exhausted",
    "apifn/api80/0213-walkjson-shared-array-width-per-owner",
    "apifn/api80/0224-walkjson-shared-getter-receivers-collect",
    "apifn/api80/0252-auth-scheme-case-variants",
    "apifn/api80/0252-auth-scheme-case-variants-collect",
    "apifn/api80/0261-auth-scheme-adjacent-and-prose",
    "apifn/api80/0261-auth-scheme-adjacent-and-prose-collect",
    "apifn/api80/0270-auth-scheme-label-at-token-end-collect",
    "apifn/api80/0281-auth-scheme-field-before-value-and-tab-collect",
    "apifn/api80/0300-auth-scheme-prose-not-registered-collect",
    "apifn/api80/0311-auth-scheme-challenge-param-not-registered-body",
    "apifn/api80/0311-auth-scheme-challenge-param-not-registered-collect",
    "apifn/api80/0320-auth-scheme-generated-and-short-encoded-collect",
    "apifn/api80/0320-auth-scheme-generated-only-collect",
    "apifn/api80/0344-auth-scheme-hyphenated-body",
    "apifn/api80/0353-auth-scheme-confirmed-vs-prose-and-metrics-collect",
    "apifn/api80/0353-auth-scheme-confirmed-short-values-collect",
    "apifn/api80/0373-auth-scheme-diagnostic-words-json-body",
    "apifn/api80/0390-header-join-same-key",
    "apifn/api80/0390-header-join-same-key-collect",
    "apifn/api80/0414-basic-decoded-password-both-cases",
    "apifn/api80/0414-basic-decoded-password-collect",
    "apifn/api80/0421-basic-short-password-word-boundaries-collect",
    "apifn/api80/0429-basic-unretainable-password-body",
    "apifn/api80/0429-basic-unretainable-password-collect",
    "apifn/api80/0443-standalone-derived-four-paths",
    "apifn/api80/0443-standalone-derived-four-paths-collect",
    "apifn/api80/0455-standalone-derived-hostname-behind-userinfo",
    "apifn/api80/0455-standalone-derived-hostname-behind-userinfo-collect",
    "apifn/api80/0455-standalone-derived-text-and-form-collect",
    "apifn/api80/0462-standalone-derived-double-equals",
    "apifn/api80/0466-standalone-derived-marker-adjacent-text",
    "apifn/api80/0466-standalone-derived-marker-adjacent-body",
    "apifn/api80/0466-standalone-derived-marker-adjacent-collect",
    "apifn/api80/0476-standalone-derived-registry-immutable",
    "apifn/api80/0482-standalone-derived-ambiguous-refusal",
    "apifn/api80/0486-standalone-derived-form-decoded",
    "apifn/api80/0486-standalone-derived-form-decoded-collect",
    "apifn/api80/0492-standalone-derived-dropped-json-and-numeric-collect",
    "apifn/api80/0492-standalone-derived-dropped-json-note-invalid-url",
    "apifn/api80/0492-standalone-derived-dropped-json-note-url-before-tag",
    "apifn/api80/0500-standalone-derived-dropped-json-password-body",
    "apifn/api80/0500-standalone-derived-dropped-json-password-collect",
    "apifn/api80/0506-standalone-derived-dropped-password-numeric-echo-body",
    "apifn/api80/0506-standalone-derived-dropped-password-numeric-echo-collect",
    "apifn/api80/0506-standalone-derived-kept-password-numeric-echo-body",
    "apifn/api80/0506-standalone-derived-kept-password-numeric-echo-collect",
    "apifn/api80/0514-standalone-derived-closing-tag-part-body",
    "apifn/api80/0514-standalone-derived-closing-tag-part-collect",
    "apifn/api80/0520-standalone-derived-explicit-text",
    "apifn/api80/0520-standalone-derived-explicit-text-body",
    "apifn/api80/0520-standalone-derived-explicit-text-collect",
    "apifn/api80/0529-standalone-derived-markup-echoes-collect",
    "apifn/api80/0568-standalone-derived-url-userinfo-elements-collect",
    "apifn/api80/0583-standalone-derived-nested-url-elements-collect",
    "apifn/api80/0583-standalone-derived-nested-url-elements-backslash-collect",
  ])("includes the API-80 corpus case %s", (required) => {
    expect(api80Ids.has(required)).toBe(true);
  });

  it.each([["request", "collectRequest"], ["response", "collectResponse"]] as const)("replays the API-80 metrics probe through public redactJsonValue after %s collection", async (side, method) => {
    const registry = redactors.createCredentialRegistry();
    const collector = vi.spyOn(registry, method);
    const createRegistry = vi.spyOn(redactors, "createCredentialRegistry").mockReturnValue(registry);
    const redactJson = vi.spyOn(redactors, "redactJsonValue");
    try {
      const testCase = replayCase(`api80/0362-auth-scheme-ordinary-metrics-after-${side}-collection`);
      const input = buildInput(testCase);
      expect((await apifnDriver.run(testCase, input)).details).toEqual({ expected: true });
      expect(collector).toHaveBeenCalledTimes(1);
      expect(collector).toHaveBeenCalledWith({ headers: { "content-type": "text/plain" }, body: "max_tokens: 100\nstatus: ok" });
      expect(redactJson).toHaveBeenCalledTimes(1);
      expect(redactJson).toHaveBeenCalledWith(input, { registry, redactHeaders: undefined });
      expect(collector.mock.invocationCallOrder[0]).toBeLessThan(redactJson.mock.invocationCallOrder[0]!);
    } finally {
      redactJson.mockRestore();
      createRegistry.mockRestore();
      collector.mockRestore();
    }
  });

  it("detects regressions in walkCapture, bodyCapture, headerMapCheck, formClass, jsonFields expect, collector join scrub, public redactJsonValue, and Node 18 Headers.prototype.forEach iterator behavior", async () => {
    // Block 3564: native Headers still reads real entries even when Headers.prototype.forEach delegates to `this[Symbol.iterator]`.
    const c3564 = replayCase("families/3564-headers-replaced-iterator");
    const spy = vi.spyOn(Headers.prototype, "forEach").mockImplementation(function (this: Headers, visit) {
      for (const [name, value] of this) visit(value, name, this);
    });
    try {
      const run = await apifnDriver.run(c3564, buildInput(c3564));
      expect(run.details?.headerMapCheck).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // Wrong formClass expectation must fail details.formClass.
    const c4252 = replayCase("families/4252-form-classification-table");
    const badForm = await apifnDriver.run(
      { ...c4252, context: { options: { provenance: false, contentTypes: ["text/plain"], formClass: [true] } } },
      ["a=1"],
    );
    expect(badForm.details?.formClass).toBe(false);
    // Wrong walkCapture unparsed, owner/kind, forbidden owner, or unparsedCount must fail details.walkCapture.
    const c3330 = replayCase("families/3330-dense-within-budget");
    const badWalk = await apifnDriver.run(
      { ...c3330, context: { options: { provenance: false, walkCapture: { unparsed: true } } } },
      { a: 1 },
    );
    expect(badWalk.details?.walkCapture).toBe(false);
    const c0213 = replayCase("api80/0213-walkjson-shared-array-width-per-owner");
    expect((await apifnDriver.run(c0213, buildInput(c0213))).details?.walkCapture).toBe(true);
    const wrongOwner = await apifnDriver.run(
      { ...c0213, context: { options: { provenance: false, walkCapture: { unparsedCount: 1, foundCalls: [["auth", ["test-fixture-123"], "nested"]] } } } },
      buildInput(c0213),
    );
    expect(wrongOwner.details?.walkCapture).toBe(false);
    const wrongKind = await apifnDriver.run(
      { ...c0213, context: { options: { provenance: false, walkCapture: { unparsedCount: 1, foundCalls: [["password", ["test-fixture-123"], "direct"]] } } } },
      buildInput(c0213),
    );
    expect(wrongKind.details?.walkCapture).toBe(false);
    const wrongCount = await apifnDriver.run(
      { ...c0213, context: { options: { provenance: false, walkCapture: { unparsedCount: 2 } } } },
      buildInput(c0213),
    );
    expect(wrongCount.details?.walkCapture).toBe(false);
    // Wrong bodyCapture unparsed, per-row unparsed, or missing found value must fail details.bodyCapture.
    const c4170 = replayCase("families/4170-form-quoted-bare-type-both");
    const badBodyUnparsed = await apifnDriver.run(
      { ...c4170, context: { options: { provenance: false, internalEmitter: true, contentType: "text/plain", bodyCapture: { unparsed: true } } } },
      ["safe=1"],
    );
    expect(badBodyUnparsed.details?.bodyCapture).toBe(false);
    const badBodyFound = await apifnDriver.run(
      { ...c4170, context: { options: { provenance: false, internalEmitter: true, contentType: "text/plain", bodyCapture: { found: ["test-missing-value"] } } } },
      ["safe=1"],
    );
    expect(badBodyFound.details?.bodyCapture).toBe(false);
    const c4271 = replayCase("families/4271-non-ascii-whitespace-quoted-type");
    expect((await apifnDriver.run(c4271, buildInput(c4271))).details?.bodyCapture).toBe(true);
    const badPerRowBody = await apifnDriver.run(
      { ...c4271, context: { options: { provenance: false, internalEmitter: true, contentTypes: ["text/plain", "text/plain"], bodyCapture: [{ unparsed: false }, { unparsed: true }] } } },
      ["safe=1", "safe=2"],
    );
    expect(badPerRowBody.details?.bodyCapture).toBe(false);
    // registryUnmutated passes when standalone redactText leaves supplied registry untouched, and fails if mutated.
    const c0476 = replayCase("api80/0476-standalone-derived-registry-immutable");
    expect((await apifnDriver.run(c0476, buildInput(c0476))).details).toEqual({ expected: true, registryUnmutated: true });
    const mutatedReg = await apifnDriver.run(
      { ...c0476, context: { knownSecrets: ["test-fixture-12Ab3"], options: { provenance: false, registryUnmutated: ["test-fixture-12Ab3"] } } },
      buildInput(c0476),
    );
    expect(mutatedReg.details?.registryUnmutated).toBe(false);
    // Block 4384 standalone body case calls public redactBody with both coalesced Content-Types and no registry.
    const c4384Body = replayCase("families/4384-coalesced-headers-element-body");
    const bodySpy = vi.spyOn(redactors, "redactBody");
    try {
      await apifnDriver.run(c4384Body, buildInput(c4384Body));
      expect(bodySpy).toHaveBeenCalledTimes(2);
      expect(bodySpy.mock.calls.map(([, opts]) => opts)).toEqual([
        { contentType: 'application/x-www-form-urlencoded; p="unfinished, text/plain; q=x"', redactHeaders: undefined, registry: undefined },
        { contentType: 'text/plain; p="unfinished, application/x-www-form-urlencoded; q=x"', redactHeaders: undefined, registry: undefined },
      ]);
    } finally {
      bodySpy.mockRestore();
    }
    // Case 3675 requires jsonFields in testCase.expect.
    expect(replayCase("families/3675-json-number-beside-escaped-quotes").expect).toEqual({ parses: true, jsonFields: true });
    // Case 0390 collector join check verifies scrub(joined) ran during collection itself, failing if headers do not join.
    const c0390 = replayCase("api80/0390-header-join-same-key-collect");
    expect((await apifnDriver.run(c0390, buildInput(c0390))).details).toEqual({ complete: true, verified: true });
    const unjoinedCalls: string[] = [];
    const unjoined = await apifnDriver.run(c0390, {
      request: { headers: [["x-test", "only one"]] },
      prepare: (registry: { scrub: (text: string) => string }) => {
        const orig = registry.scrub.bind(registry);
        registry.scrub = (text: string) => (unjoinedCalls.push(text), orig(text));
        return {};
      },
      verify: () => unjoinedCalls.includes("left field, right field"),
    });
    expect(unjoined.details?.verified).toBe(false);
    // Blocks 3465, 3478 and 4059 public redactJsonValue cases invoke public redactJsonValue directly (no capture).
    const jsonSpy = vi.spyOn(redactors, "redactJsonValue");
    try {
      for (const id of [
        "families/3465-getter-deletes-later-key-public",
        "families/3478-getter-deletes-array-index-public",
        "families/4059-w1-shrinking-proxy-pair",
      ]) {
        jsonSpy.mockClear();
        const tc = replayCase(id);
        await apifnDriver.run(tc, buildInput(tc));
        expect(jsonSpy, id).toHaveBeenCalledTimes(1);
      }
    } finally {
      jsonSpy.mockRestore();
    }
  });

  it.skipIf(RECORD)("commits no scanner-flagged or base64 Basic credential literals in floor/apifn.json", () => {
    const floorPath = new URL("./floor/apifn.json", import.meta.url);
    const raw = readFileSync(floorPath, "utf8");
    expect(createSecurityScanner().scanContent(raw, { path: "floor/apifn.json" })).toEqual([]);
    const parsed = JSON.parse(raw) as { cases: Record<string, { hidden?: string[]; missed?: string[]; kept?: string[]; lost?: string[] }> };
    const badLabels: string[] = [];
    for (const [id, entry] of Object.entries(parsed.cases)) {
      for (const label of [...(entry.hidden ?? []), ...(entry.missed ?? []), ...(entry.kept ?? []), ...(entry.lost ?? [])]) {
        if (!label.startsWith("exact:")) continue;
        const text = label.slice("exact:".length);
        if (credentialAssignments(text).length > 0) badLabels.push(`${id}: ${label}`);
        if (/^[A-Za-z0-9+/]{12,}={0,2}$/.test(text) && text.length % 4 === 0) {
          const decoded = Buffer.from(text, "base64").toString("utf8");
          if (Buffer.from(decoded, "utf8").toString("base64") === text && /^[^:\s]+:[^\s]+$/.test(decoded)) {
            badLabels.push(`${id}: base64-basic`);
          }
        }
      }
    }
    expect(badLabels).toEqual([]);
  });

  it("registers a line-start free-text X-Api-Key body equally for text/plain and absent Content-Type on dev", () => {
    const value = fake("test-", "plain-apikey-123");
    const body = `X-Api-Key: ${value}`;
    for (const contentType of ["text/plain", undefined] as const) {
      expect(redactors.redactBody(body, contentType ? { contentType } : {})).toBe("X-Api-Key: [REDACTED]");
      for (const collect of ["collectRequest", "collectResponse"] as const) {
        const registry = redactors.createCredentialRegistry();
        registry[collect](contentType ? { headers: { "content-type": contentType }, body } : { body });
        expect(registry.scrub(`echo ${value}`), `${String(contentType)} ${collect}`).toBe("echo [REDACTED]");
      }
    }
  });

  it.skipIf(RECORD)("hides every intended span on dev and shows the provenance and stability its source test asserts", () => {
    const floor = readFloor("apifn")!.cases;
    for (const testCase of apifnCases.filter((entry) => entry.status !== "shipped")) {
      const entry = floor[testCase.id];
      // A deferred case may miss its spans; its provenance still holds.
      if (testCase.status === "intended") expect({ missed: entry?.missed, lost: entry?.lost }, testCase.id).toEqual({ missed: [], lost: [] });
      if (testCase.expect) expect(expectedDetails(entry?.details, testCase.expect), `${testCase.id} details`).toEqual(testCase.expect);
    }
  });
});

await describeFloor(apifnDriver, apifnCases);
