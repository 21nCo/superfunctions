import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { WITHHELD } from "../../../../apifn/core/src/redact.js";
import { allCases } from "./cases/index.js";
import { apifnFamilyCases } from "./cases/apifn-families.js";
import { apifnCases, fill, VECTORS_PATH } from "./cases/apifn.js";
import { apifnDriver } from "./drivers/apifn.js";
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
