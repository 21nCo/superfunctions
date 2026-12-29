import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { WITHHELD } from "../../../../apifn/core/src/redact.js";
import { allCases } from "./cases/index.js";
import { apifnFamilyPart2Cases } from "./cases/apifn-families-part2.js";
import { ACCESS, apifnFamilyCases } from "./cases/apifn-families.js";
import { apifnReportCases, SPLIT_FAMILIES_SOURCE, SPLIT_LOGFN_SOURCE } from "./cases/apifn-report.js";
import { apifnCases, fill, VECTORS_PATH } from "./cases/apifn.js";
import { apifnDriver, runSourceCheck } from "./drivers/apifn.js";
import { RECORD, describeFloor, expectCoverage, expectSpansLocated, expectedDetails, readFloor } from "./floor-suite.js";
import { fake, validateManifest } from "./schema.js";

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
    expect(runSourceCheck({ file: "apifn/core/src/redact.ts", check: "no-reader-scrub", sourceOverride: "function redactPiece() { r.scrub(x); }\n" }).passed).toBe(false);
  });

  it("has a case for every unique and differing split-reference report block (31 of 90) and every logfn-boundary block (14)", () => {
    const uniqueReportBlocks = [
      138, 184, 193, 281, 295, 438, 445, 452, 544, 552,
      631, 648, 660, 818, 828, 838, 848, 861, 873, 1017,
      1028, 1048, 1068, 1135, 1140, 1167,
    ];
    const differingReportBlocks = [262, 357, 990, 1199, 1255];
    const equivalentReportBlocks = [
      27, 39, 53, 81, 90, 103, 113, 128, 146, 169, 205, 217, 223, 248, 257, 268, 274, 287, 302, 345,
      352, 368, 397, 404, 462, 497, 508, 521, 574, 607, 614, 618, 683, 697, 741, 747, 754, 763, 788, 794,
      798, 885, 894, 910, 944, 950, 975, 981, 1079, 1084, 1090, 1097, 1194, 1202, 1207, 1214, 1225, 1239, 1243,
    ];
    const reportBlocks = [...uniqueReportBlocks, ...differingReportBlocks];
    // 26 unique + 5 differing + 59 equivalent = all 90 test declarations in split-reference/api-60@18a274a25ab.
    expect(new Set([...reportBlocks, ...equivalentReportBlocks]).size).toBe(90);
    expect(reportBlocks.length + equivalentReportBlocks.length).toBe(90);
    const logfnBlocks = [34, 52, 63, 79, 91, 116, 127, 155, 168, 189, 199, 232, 244, 257];
    const reportCovered = new Set(
      apifnReportCases.filter((c) => c.origin.source === SPLIT_FAMILIES_SOURCE).map((c) => Number(c.id.split("/")[2]!.split("-")[0])),
    );
    const logfnCovered = new Set(
      apifnReportCases.filter((c) => c.origin.source === SPLIT_LOGFN_SOURCE).map((c) => Number(c.id.split("/")[2]!.split("-")[0])),
    );
    expect(reportBlocks.filter((line) => !reportCovered.has(line))).toEqual([]);
    expect(logfnBlocks.filter((line) => !logfnCovered.has(line))).toEqual([]);
    // Each of the 5 differing blocks records dev's expected output separately from its frozen split-reference expectation.
    for (const line of differingReportBlocks) {
      const entry = apifnReportCases.find((c) => c.origin.source === SPLIT_FAMILIES_SOURCE && c.id.startsWith(`apifn/report/${String(line).padStart(4, "0")}-`));
      expect(entry?.expect, String(line)).toMatchObject({ expected: true, frozenExpected: false });
      expect((entry?.context?.options as { frozenExpected?: unknown } | undefined)?.frozenExpected, String(line)).toBeDefined();
    }
  });

  it("drives report collection and emission from one results list and checks shape at actual paths (blocks 818 and 828)", async () => {
    const c818 = apifnReportCases.find((c) => c.id === "apifn/report/0818-unreadable-results-slot")!;
    const input818 = (c818.input as { build: () => unknown }).build();
    const run818 = await apifnDriver.run(c818, input818);
    expect(run818.details?.reportShape).toBe(true);
    const out818 = (run818.value as Array<Record<string, unknown>>)[0]!;
    expect(out818.results).toHaveLength(3);
    expect((out818.reportMeta as Record<string, unknown>).collection).toBeUndefined();
    expect((out818.reportMeta as Record<string, unknown>).summary).toEqual({ total: 3 });
    // A 2-slot results list must fail the 3-slot reportShape assertion.
    const twoSlots = await apifnDriver.run(c818, { results: [{ request: { url: "https://h.example.test/" } }, {}], reportMeta: { counts: { total: 3 } } });
    expect(twoSlots.details?.reportShape).toBe(false);

    const c828 = apifnReportCases.find((c) => c.id === "apifn/report/0828-unreadable-report-member")!;
    const run828 = await apifnDriver.run(c828, (c828.input as { build: () => unknown }).build());
    expect(run828.details?.reportShape).toBe(true);
  });

  it("exercises real LogFn lifecycle transitions for blocks 127, 232 and 257 and preserves collected values when widening", async () => {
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

  it("checks parsed target invariants and relative preservation on API-71 inherited userinfo cases (blocks 2865 and 2868)", async () => {
    const hdrCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2865-api71-userinfo-headers")!;
    const colCase = apifnFamilyPart2Cases.find((c) => c.id === "apifn/families/2865-api71-userinfo-collect")!;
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
