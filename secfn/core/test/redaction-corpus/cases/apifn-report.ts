/**
 * The frozen ApiFn report-boundary and LogFn sink cases on `split-reference/api-60` (SEC-88):
 * - All 31 non-equivalent blocks of `apifn/core/__tests__/redact-families.test.ts` (26 unique report-boundary blocks
 *   plus the 5 same-titled blocks whose frozen expectations differ from `dev`; the other 59 equivalent blocks match
 *   SEC-31 entries and are named in README.md).
 * - All 14 blocks of `apifn/core/__tests__/logfn-boundary.test.ts`.
 */
import { fake, type RedactionCase } from "../schema.js";
import {
  ACCESS, AUTH, GET, H, KEYED, MARK,
  all, echoOf, location, makeRow, product, request, urlOf, val, word,
  type Exchange,
} from "./apifn-families.js";

export const SPLIT_FAMILIES_SOURCE = "apifn:split-reference:redact-families.test.ts";
export const SPLIT_LOGFN_SOURCE = "apifn:split-reference:logfn-boundary.test.ts";

const reportRow = makeRow("apifn/report", {
  source: SPLIT_FAMILIES_SOURCE,
  repository: "21nCo/superfunctions",
  ref: "split-reference/api-60@18a274a25ab",
  file: "apifn/core/__tests__/redact-families.test.ts",
});

const logfnRow = makeRow("apifn/logfn-boundary", {
  source: SPLIT_LOGFN_SOURCE,
  repository: "21nCo/superfunctions",
  ref: "split-reference/api-60@18a274a25ab",
  file: "apifn/core/__tests__/logfn-boundary.test.ts",
});

const throwing = (target: object, key: PropertyKey) =>
  Object.defineProperty(target, key, { enumerable: true, get: () => { throw new Error("unreadable"); } });

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

const badDescriptor = <T extends object>(target: T): T =>
  new Proxy(target, { getOwnPropertyDescriptor: (t, key) => { if (key === "first") throw new Error("unreadable"); return Reflect.getOwnPropertyDescriptor(t, key); } });

const sized = (items: unknown[], length: unknown): unknown =>
  new Proxy(items, { get: (target, key) => (key === "length" ? length : (target as never)[key]) });

// All 26 unique test blocks of `split-reference/api-60:apifn/core/__tests__/redact-families.test.ts`.
function splitReportCases(): RedactionCase[] {
  const leaf = ["test", "auth", "value"].join("!");
  const clipV = val("report", "clipped");
  const r2V = val("report", "r2");
  const r3V = val("report", "r3");
  const r4V = val("report", "r4");
  const r5V = val("report", "r5");
  const r6V = val("report", "r6");
  const r7V = val("report", "r7");
  const r8V = val("report", "r8");
  const long70k = fake("test-", "long-", "x".repeat(70_000));

  const diagForms: Array<() => unknown> = [
    () => ({ name: ACCESS, value: r3V }),
    () => [ACCESS, r3V],
    () => ({ [ACCESS]: r3V }),
    () => ({ a: { b: [{ [ACCESS]: r3V }] } }),
  ];
  const diagPositions: Array<(node: unknown) => Exchange> = [
    (node) => ({ ...request(GET), diagnostics: [node] }),
    (node) => ({ request: { url: GET, headers: {}, details: node } }),
    (node) => ({ ...request(GET), response: { headers: {}, body: "", details: node } }),
    (node) => ({ ...request(GET), response: { headers: {}, body: "", redirects: [{ status: 302, url: GET, location: "/x" }] }, diagnostics: [{ details: node }] }),
    (node) => ({ ...request(GET), diagnostics: [[node]] }),
    (node) => ({ ...request(GET), diagnostics: [[{ attempt: 1, details: node }]] }),
    (node) => ({ ...request(GET), diagnostics: [[{ passed: false, expected: node }]] }),
    (node) => ({ ...request(GET), diagnostics: [[{ passed: false, details: node }]] }),
    (node) => ({ ...request(GET), reportMeta: { metadata: node } }),
    (node) => ({ ...request(GET), reportMeta: { summary: { total: 2, details: node } } }),
  ];
  const diagCases = diagForms.flatMap((mk) => diagPositions.map((pos): Exchange => ({ ...pos(mk()), echo: echoOf(r3V) })));

  const r4Positions: Array<(node: unknown) => Exchange> = [
    (node) => ({ ...request(GET), reportMeta: { error: "check failed" }, diagnostics: [node] }),
    (node) => ({ request: { url: GET, headers: {}, details: node }, reportMeta: { error: "check failed" } }),
    (node) => ({ ...request(GET), reportMeta: { error: "check failed" }, diagnostics: [[{ attempt: 1, details: node }]] }),
    (node) => ({ ...request(GET), reportMeta: { error: "check failed" }, diagnostics: [[{ passed: false, expected: node }]] }),
    (node) => ({ ...request(GET), reportMeta: { error: "check failed", metadata: node } }),
    (node) => ({ ...request(GET), reportMeta: { error: "check failed", summary: { total: 2, details: node } } }),
  ];

  const [firstRead, secondRead] = [val("first", "read"), val("second", "read")];
  const buildSingleRead = (): Exchange[] => r4Positions.map((pos) => {
    let reads = 0;
    const node: Record<string, unknown> = { name: ACCESS };
    Object.defineProperty(node, "value", { enumerable: true, get: () => ((reads += 1), reads === 1 ? firstRead : secondRead) });
    return { ...pos(node), echo: echoOf(firstRead), verify: () => reads === 1 };
  });

  const buildUnreadableNode = (): Exchange => {
    const expected: Record<string, unknown> = { name: ACCESS, value: r3V };
    throwing(expected, "broken");
    return { ...request(GET), diagnostics: [[{ passed: false, expected }]], reportMeta: { error: "check failed" }, siblingError: echoOf(r3V), echo: echoOf(r3V) };
  };

  const buildThrowingHeaderPair = (): Exchange => {
    const bad: unknown[] = ["x", "y"];
    throwing(bad, 1);
    return { ...request(GET), response: { headers: [bad, [AUTH, `Bearer ${r3V}`]], body: "" }, siblingError: echoOf(r3V), echo: echoOf(r3V) };
  };

  const buildLevelLoss = (): Exchange[] => (["summary", "metadata"] as const).flatMap((level) =>
    (["unreadable", "oversized"] as const).map((loss): Exchange => {
      const node: Record<string, unknown> = { total: 2, note: echoOf(r5V) };
      if (loss === "unreadable") throwing(node, "details");
      else node.details = { [ACCESS]: long70k };
      return {
        ...request(GET),
        reportMeta: { collection: echoOf(r5V), [level]: node, counts: { total: 2 } },
      };
    }));

  const buildSlotListLoss = (): Exchange[] => {
    const buildList = (item: unknown) => { const list = [null, item]; throwing(list, 0); return list; };
    return [
      { ...request(GET), diagnostics: [buildList({ [ACCESS]: r5V })], siblingError: echoOf(r5V), echo: echoOf(r5V) },
      { ...request(GET), diagnostics: [buildList({ attempt: 2, details: { [ACCESS]: r5V } })], siblingError: echoOf(r5V), echo: echoOf(r5V) },
      { ...request(GET), diagnostics: [buildList({ passed: false, expected: { [ACCESS]: r5V } })], siblingError: echoOf(r5V), echo: echoOf(r5V) },
      { ...request(GET), response: { headers: {}, body: "", redirects: buildList({ status: 302, url: `${H}/a`, location: `/cb?${ACCESS}=${r5V}` }) }, siblingError: echoOf(r5V), echo: echoOf(r5V) },
    ];
  };

  const many100k = () => Array.from({ length: 100_010 }, () => ({}));
  const buildBudgetCap = (): Exchange[] => [
    { ...request(`${H}/cap/summary`), reportMeta: { metadata: { note: echoOf(r5V) }, counts: { total: 1 } }, prepare: () => ({ reportMeta: { summary: { total: 1, items: many100k() }, metadata: { note: echoOf(r5V) }, counts: { total: 1 } } }) },
    { ...request(`${H}/cap/meta`), reportMeta: { metadata: { note: echoOf(r5V) } }, prepare: () => ({ reportMeta: { metadata: { items: many100k(), note: echoOf(r5V) } } }) },
    { ...request(`${H}/cap/result`), reportMeta: { error: echoOf(r5V) }, prepare: () => ({ diagnostics: [many100k()] }) },
    { ...request(`${H}/cap/body`), reportMeta: { error: echoOf(r5V) }, prepare: () => ({ request: { url: `${H}/cap/body`, headers: {}, body: many100k(), details: many100k() } }) },
  ];

  const withAuth = (v: string): Exchange => ({ status: "passed", request: { url: GET, headers: { [AUTH]: `Bearer ${v}` } } });

  const buildUnreadableResultsSlot = (): Exchange => {
    const results: unknown[] = [withAuth(r6V), { status: "error", siblingError: echoOf(r6V) }];
    throwing(results, 2);
    return {
      results,
      reportMeta: { collection: echoOf(r6V), counts: { total: 3 } },
      echo: echoOf(r6V),
    };
  };

  const buildUnreadableReportMember = (): Exchange => {
    const meta: Record<string, unknown> = {};
    throwing(meta, "metadata");
    return {
      results: [withAuth(r6V), { status: "error", siblingError: echoOf(r6V) }],
      reportMeta: { collection: echoOf(r6V), extra: [meta], counts: { total: 2, duration: 51 } },
      echo: echoOf(r6V),
    };
  };

  const protoJson = JSON.stringify({ [ACCESS]: r6V });
  const protoExchanges: Exchange[] = [
    { ...request(GET), diagnostics: [JSON.parse(`{"name":"a","__proto__":${protoJson}}`)], echo: echoOf(r6V) },
    { request: { url: GET, headers: {}, details: JSON.parse(`{"__proto__":${protoJson}}`) }, echo: echoOf(r6V) },
    { ...request(GET), diagnostics: [[JSON.parse(`{"attempt":1,"__proto__":${protoJson}}`)]], echo: echoOf(r6V) },
  ];

  const buildRevokedProxy = (): Exchange[] => [
    { ...request(GET), reportMeta: { summary: revoked(), counts: { total: 1 } } },
    { ...request(GET), reportMeta: { results: [revoked()], counts: { total: 1 } } },
    { ...request(GET), reportMeta: { results: revoked(), counts: { total: 1 } } },
    { ...request(GET), reportMeta: { metadata: revoked(), counts: { total: 1 } } },
    { ...request(GET), diagnostics: [revoked()], reportMeta: { counts: { total: 1 } } },
    { ...request(GET), diagnostics: [[revoked()]], reportMeta: { counts: { total: 1 } } },
    { request: { url: GET, headers: {}, body: revoked() }, reportMeta: { counts: { total: 1 } } },
  ];

  const buildPastCapNoGetter = (): Exchange => {
    let reads = 0;
    return {
      ...request(`${H}/cap/200k`),
      reportMeta: { counts: { duration: 51, total: 1 } },
      prepare: () => {
        reads = 0;
        const items: unknown[] = Array.from({ length: 200_010 }, () => ({}));
        items.push(Object.defineProperty({}, "x", { enumerable: true, get: () => ((reads += 1), "y") }));
        return { reportMeta: { summary: { total: 1, items }, counts: { duration: 51, total: 1 } } };
      },
      verify: () => reads === 0,
    };
  };

  const buildFlakyHeaders = (): Exchange[] => {
    let reads = 0;
    const flaky = new Proxy([["x-a", "1"], [AUTH, `Bearer ${r7V}`]], {
      get: (target, key) => { if (key === "length" && reads++ > 0) throw new Error("unreadable"); return (target as never)[key]; },
    });
    return [
      { request: { url: GET, headers: flaky }, echo: echoOf(r7V) },
      { request: { url: GET, headers: badDescriptor({ first: "1", [AUTH]: `Bearer ${r7V}` }) }, echo: echoOf(r7V) },
      { request: { url: GET, headers: { [AUTH]: `Bearer ${r7V}` } }, diagnostics: [badDescriptor({ first: 1, ok: true })], echo: echoOf(r7V) },
      { ...request(GET), response: { headers: badDescriptor({ first: "1", [AUTH]: `Bearer ${r7V}` }), body: "" }, echo: echoOf(r7V) },
    ];
  };

  const buildThrowingReportDescriptor = (): Exchange => ({
    ...request(GET),
    reportMeta: { extra: [badDescriptor({ first: 1, metadata: { [ACCESS]: r7V } })] },
    echo: echoOf(r7V),
  });

  const buildResultLossWithholds = (): Exchange[] => {
    const losses: Array<() => Exchange> = [
      () => ({ ...request(GET), response: { headers: {}, body: "x", incomplete: true } }),
      () => ({ request: { url: GET, headers: { "x-count": 1 } } }),
      () => { const d: Record<string, unknown> = {}; throwing(d, "details"); return { ...request(GET), diagnostics: [d] }; },
    ];
    const metas = [
      { collection: `c ${r7V}`, counts: { total: 2 } },
      { environment: `e ${r7V}`, counts: { total: 2 } },
      { summary: { total: 2, note: `n ${r7V}` }, counts: { total: 2 } },
      { counts: { total: 2 } },
    ];
    return losses.flatMap((mk) => metas.map((meta): Exchange => ({ ...mk(), reportMeta: meta, siblingError: echoOf(r7V) })));
  };

  const untrustedLenPositions = (v: string, list: unknown): Exchange[] => [
    { ...request(GET), reportMeta: { collection: `c ${v}`, results: list, counts: { total: 1 } }, siblingError: echoOf(v) },
    { ...request(GET), diagnostics: [list], siblingError: echoOf(v) },
    { ...request(GET), diagnostics: [list], siblingError: echoOf(v) },
    { ...request(GET), diagnostics: [list], siblingError: echoOf(v) },
    { ...request(GET), response: { headers: {}, body: "", redirects: list }, siblingError: echoOf(v) },
    { request: { url: GET, headers: list }, siblingError: echoOf(v) },
  ];
  const buildUntrustedLengths = (): Exchange[] => {
    const huge = () => sized([], 2 ** 32);
    const odd = () => sized([], { valueOf: () => { throw new Error("unreadable"); } });
    return [huge, odd].flatMap((mk) => untrustedLenPositions(r7V, mk()));
  };

  const badLengths: unknown[] = [-1, 0.5, 1.5, "1", "0", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32];
  const buildInvalidRangeLengths = (): Exchange[] => badLengths.flatMap((len): Exchange[] => [
    { ...request(GET), reportMeta: { collection: echoOf(r8V), results: sized([request(GET), withAuth(r8V)], len) }, siblingError: echoOf(r8V) },
    { ...request(GET), diagnostics: [sized(["w", echoOf(r8V)], len)], siblingError: echoOf(r8V) },
    { ...request(GET), diagnostics: [sized([{ attempt: 1 }, { attempt: 2, error: echoOf(r8V) }], len)], siblingError: echoOf(r8V) },
    { ...request(GET), diagnostics: [sized([{ passed: true }, { passed: false, expected: { [ACCESS]: r8V } }], len)], siblingError: echoOf(r8V) },
    { ...request(GET), response: { headers: {}, body: "", redirects: sized([{ status: 302, url: GET, location: "/a" }, { status: 302, url: `${H}/a`, location: `/cb?${ACCESS}=${r8V}` }], len) }, siblingError: echoOf(r8V) },
    { request: { url: GET, headers: sized([["x-a", "1"], [AUTH, `Bearer ${r8V}`]], len) }, siblingError: echoOf(r8V) },
  ]);

  const buildValidRangeGuard = (): Exchange => ({
    request: { url: GET, headers: sized([["x-a", "1"], [AUTH, `Bearer ${r8V}`]], 2) },
    reportMeta: { name: "a" },
    echo: echoOf(r8V),
  });

  const buildLostProvenanceFields = (): Exchange[] => {
    const ownMeta = { name: echoOf(r8V), path: `p/${r8V}`, error: echoOf(r8V) };
    const ownBase = (): Exchange => ({ request: { url: GET, headers: { [AUTH]: `Bearer ${r8V}` } }, reportMeta: ownMeta, siblingError: echoOf(r8V) });
    const d: Record<string, unknown> = {};
    throwing(d, "details");
    return [
      { ...ownBase(), response: { headers: {}, body: "x", incomplete: true } },
      { ...ownBase(), diagnostics: [d] },
      { ...ownBase(), diagnostics: [sized([], 2 ** 32)] },
    ];
  };

  // Five frozen blocks whose titles match SEC-31 but whose frozen expectations differ from dev (pre-round 14/15).
  const ui = (v: string) => `${["u", v].join(":")}@`;
  const diff262V = val("report", "diff", "262");
  const diff357V = val("report", "diff", "357");
  const diff990S = ["test", "seven", "path", "value"].join("/");
  const diff990Locs = [
    `/%2Fother.example.test/${diff990S}`, `/a%2Fb/${diff990S}`, `/a%5Cb/${diff990S}`,
    `/%2F%2Fother.example.test/x/${diff990S}`, `/a%20b/${diff990S}/tail%2F`, `/a/${diff990S.replace("seven", "s%65ven")}/tail`,
  ];
  const diff990DevMasked = diff990S.split("/").map(() => MARK).join("/");
  const diff1199V = val("report", "diff", "1199");
  const encHex = (text: string) => Array.from(text, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
  const diff1255Rows: Array<[string, string, string]> = [
    [`/a/%41${encHex("test secret")}/value/tail`, `/a/%41${MARK}/${MARK}/tail`, `/a/%41${MARK}/tail`],
    [`/a/${encHex("test secret")}/valu%65%42/tail`, `/a/${MARK}/${MARK}%42/tail`, `/a/${MARK}%42/tail`],
    [`/a/%41te%73t%20secret/value%42`, `/a/%41${MARK}/${MARK}%42`, `/a/%41${MARK}%42`],
    [`/a/%C3%A9${encHex("test secret")}/value`, `/a/%C3%A9${MARK}/${MARK}`, `/a/%C3%A9${MARK}`],
    [`/a/${encHex("test secret")}/value`, `/a/${MARK}/${MARK}`, `/a/${MARK}`],
  ];

  return [
    // L138: on dev (post-round-11), a strong container records all text leaves (leaf, bearer, description).
    reportRow(138, "container-punctuated-leaf", "records a punctuated leaf of a masked credential container (dev records all strong-container leaves)", "apifn.collectThenScrub",
      { response: { body: JSON.stringify({ [ACCESS]: { value: leaf, type: "bearer", note: "description" } }) }, echo: `echo ${leaf}` },
      [leaf], { options: { echoed: [`echo ${MARK}`] } }),
    reportRow(184, "clipped-body-dangling-prefix", "drops the end of a body the runner clipped when it begins a known value, on every pass", "apifn.collectThenScrub",
      { response: { headers: {}, body: `ok ${clipV.slice(0, 7)}`, size: 23 } }, [clipV.slice(0, 7)],
      { register: [clipV], safe: ["ok "], options: { bodyLimit: 10, shown: ["response.body"], expected: ["ok "], stable: true } }),
    reportRow(193, "whole-body-kept", "keeps a body whose size says it is whole", "apifn.collectThenScrub",
      { response: { headers: {}, body: `ok ${clipV.slice(0, 7)}`, size: `ok ${clipV.slice(0, 7)}`.length } }, [],
      { register: [clipV], safe: [`ok ${clipV.slice(0, 7)}`], options: { bodyLimit: 10, shown: ["response.body"], expected: [`ok ${clipV.slice(0, 7)}`] } }),
    reportRow(262, "url-syntax-unregistered-frozen", "never registers URL syntax while collecting diagnostics (frozen expectation cut tail whole; dev keeps segments)", "apifn.collectThenScrub",
      [{ url: `${H}/${KEYED}https://${ui(diff262V)}o.example.test/cb`, response: { headers: {}, body: echoOf(diff262V) }, diagnostics: [[{ actual: diff262V }]], echo: echoOf(diff262V) }],
      [diff262V],
      { options: { report: true, shown: ["url"], echoed: [`echo ${MARK}`], expected: [`${H}/${KEYED}${MARK}//${MARK}/${MARK}`], frozenExpected: [`${H}/${KEYED}${MARK}`] }, expectOverrides: { frozenExpected: false } }),
    reportRow(281, "assertion-collected-before-emit", "collects assertion values before emitting any field (report-diagnostic-credential-capture)", "apifn.collectThenScrub",
      { ...request(GET), reportMeta: { error: `mismatch ${r2V}` }, diagnostics: [[{ passed: false, expected: { name: ACCESS, value: r2V }, actual: r2V }]] },
      [r2V], { options: { absent: [r2V] } }),
    reportRow(295, "clipped-body-no-limit", "drops a clipped body's dangling credential prefix with no byte limit (report-redaction-upstream-truncation)", "apifn.collectThenScrub",
      { request: { url: `${GET}?${ACCESS}=${r2V}`, headers: {} }, response: { headers: {}, body: `ok ${r2V.slice(0, 9)}`, size: 40 } },
      [r2V, r2V.slice(0, 9)], { safe: ["ok "], options: { bodyLimit: Number.POSITIVE_INFINITY, shown: ["response.body"], expected: ["ok "] } }),
    reportRow(357, "non-special-path-and-userinfo-cut-frozen", "keeps a non-special scheme's path with an @ and cuts spanning userinfo URL (frozen expectation cut both whole; dev removes userinfo in place)", "apifn.redactUrl",
      [`${H}/a;next=custom:/users@example.test/profile`, `${H}/a;next=//${ui(diff357V)}o.example.test/x`, `${H}/a;next=https://u%2F${diff357V}%40o.example.test/x`],
      [diff357V],
      {
        safe: [`${H}/a;next=custom:/users@example.test/profile`],
        options: {
          expected: [`${H}/a;next=custom:/users@example.test/profile`, `${H}/a;next=//o.example.test/x`, `${H}/a;next=${MARK}//${MARK}/${MARK}`],
          frozenExpected: [`${H}/a;next=custom:/users@example.test/profile`, `${H}/a;next=${MARK}`, `${H}/a;next=${MARK}`],
        },
        expectOverrides: { frozenExpected: false },
      }),
    reportRow(438, "diagnostic-members-all-positions", "every diagnostic member at any depth is registered before emission", "apifn.collectThenScrub",
      diagCases, [r3V], { options: { echoed: all(diagCases, `echo ${MARK}`) } }),
    reportRow(445, "unreadable-node-keeps-siblings", "marks a result with an unreadable node incomplete and still reads its siblings", "apifn.collectThenScrub",
      { build: buildUnreadableNode }, [r3V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], withheld: ["sibling.error", "reportMeta.error"] } }),
    reportRow(452, "throwing-header-pair-siblings", "reads every readable pair of a header list after one that throws", "apifn.collectThenScrub",
      { build: buildThrowingHeaderPair }, [r3V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], withheld: ["sibling.error"] } }),
    reportRow(544, "unregistrable-value-withholds", "a value the collector cannot register in any position withholds the result's echo", "apifn.collectThenScrub",
      r4Positions.map((pos) => { const ex = pos({ [ACCESS]: long70k }); return { ...ex, reportMeta: { ...ex.reportMeta, error: `got ${long70k}` } }; }),
      [long70k], { options: { report: true, complete: false, absent: ["got"], withheld: ["reportMeta.error"] } }),
    reportRow(552, "getter-read-once", "a getter in any diagnostic position is read once and registered", "apifn.collectThenScrub",
      { build: buildSingleRead }, [firstRead],
      { options: { echoed: all(r4Positions, `echo ${MARK}`), absent: [firstRead, secondRead], verified: true } }),
    reportRow(631, "summary-metadata-loss-counts", "summary or metadata with loss keeps only the report's counts", "apifn.collectThenScrub",
      { build: buildLevelLoss }, [r5V],
      { options: { report: true, complete: false, absent: [r5V], reportShape: { summaryEquals: { total: 2 }, undefinedPaths: ["reportMeta.collection"] }, withheld: ["request.url"] } }),
    reportRow(648, "unreadable-first-slot-siblings", "an unreadable first slot of warnings, attempts, assertions or redirects never hides the second", "apifn.collectThenScrub",
      { build: buildSlotListLoss }, [r5V],
      { options: { report: true, complete: false, echoed: Array(4).fill(`echo ${MARK}`), withheld: ["sibling.error"] } }),
    reportRow(660, "snapshot-budget-exhausted", "past the snapshot budget in any position, the report returns with that level withheld", "apifn.collectThenScrub",
      { build: buildBudgetCap }, [r5V], { options: { report: true, complete: false, absent: [r5V] } }),
    reportRow(818, "unreadable-results-slot", "an unreadable results slot never hides a readable one, and withholds report-level text", "apifn.collectThenScrub",
      { build: buildUnreadableResultsSlot }, [r6V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], absent: [r6V], reportShape: { resultsLength: 3, summaryEquals: { total: 3 }, undefinedPaths: ["reportMeta.collection"] } } }),
    reportRow(828, "unreadable-report-member", "an unreadable report member never hides the results or the counts", "apifn.collectThenScrub",
      { build: buildUnreadableReportMember }, [r6V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], absent: [r6V], reportShape: { resultsLength: 2, resultStatuses: ["passed", "error"], summaryEquals: { total: 2, duration: 51 } } } }),
    reportRow(838, "own-proto-member", "collects an own __proto__ member of result, request or attempt as any other member", "apifn.collectThenScrub",
      protoExchanges, [r6V], { options: { echoed: Array(3).fill(`echo ${MARK}`) } }),
    reportRow(848, "caller-provenance-incomplete", "applies the caller's provenanceIncomplete to report-level text", "apifn.collectThenScrub",
      { ...request(GET), reportMeta: { collection: echoOf(r6V), environment: `env ${r6V}`, summary: { total: 1, note: r6V }, counts: { total: 1 } } },
      [r6V], { options: { report: true, provenanceIncomplete: true, absent: [r6V], reportShape: { summaryEquals: { total: 1 }, undefinedPaths: ["reportMeta.collection", "reportMeta.environment"] } } }),
    reportRow(861, "revoked-proxy-returns-report", "a revoked proxy in any report or result position returns a report without throwing", "apifn.collectThenScrub",
      { build: buildRevokedProxy }, [],
      { safe: ["1"], options: { report: true, complete: false, reportShape: { summaryEquals: { total: 1 } } } }),
    reportRow(873, "past-cap-no-getter", "runs no getter of an object past the cap and keeps counts read before it", "apifn.collectThenScrub",
      { build: buildPastCapNoGetter }, [],
      { safe: ["51"], options: { report: true, complete: false, reportShape: { summaryEquals: { duration: 51, total: 1 } }, verified: true } }),
    reportRow(990, "location-encoded-segments-frozen", "only masked spans change so Location keeps target (frozen expectation single marker; dev masks per segment)", "apifn.redactHeaders",
      diff990Locs.map(location), ["seven", "s%65ven"],
      {
        register: [diff990S],
        options: {
          base: "https://example.test/",
          expected: diff990Locs.map((one) => JSON.stringify(location(one.replace(diff990S.replace("seven", "s%65ven"), diff990DevMasked).replace(diff990S, diff990DevMasked)))),
          frozenExpected: diff990Locs.map((one) => JSON.stringify(location(one.replace(diff990S.replace("seven", "s%65ven"), MARK).replace(diff990S, MARK)))),
        },
        expectOverrides: { frozenExpected: false },
      }),
    reportRow(1017, "flaky-length-and-throwing-descriptor", "flaky length or throwing descriptor still captures readable Authorization", "apifn.collectThenScrub",
      { build: buildFlakyHeaders }, [r7V],
      { options: { report: true, complete: false, echoed: Array(4).fill(`echo ${MARK}`) } }),
    reportRow(1028, "report-throwing-descriptor", "a report with one throwing descriptor still collects its readable members", "apifn.collectThenScrub",
      { build: buildThrowingReportDescriptor }, [r7V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`] } }),
    reportRow(1048, "result-loss-withholds-levels", "incomplete response, non-text header or unreadable member withholds report text and sibling error", "apifn.collectThenScrub",
      { build: buildResultLossWithholds }, [r7V],
      { options: { report: true, complete: false, absent: [r7V, "echo "], reportShape: { summaryEquals: { total: 2 }, undefinedPaths: ["reportMeta.collection", "reportMeta.environment"] } } }),
    reportRow(1068, "untrusted-length-no-throw", "a list with length 2**32 or throwing valueOf returns a report with nothing echoed", "apifn.collectThenScrub",
      { build: buildUntrustedLengths }, [r7V], { options: { report: true, complete: false, absent: [r7V] } }),
    reportRow(1135, "non-integer-lengths-no-throw", "a list with non-integer or out-of-range length returns a report with nothing echoed", "apifn.collectThenScrub",
      { build: buildInvalidRangeLengths }, [r8V], { options: { report: true, complete: false, absent: [r8V] } }),
    reportRow(1140, "integer-length-guard", "guard: an integer length in range is complete and every slot is read", "apifn.collectThenScrub",
      { build: buildValidRangeGuard }, [r8V],
      { safe: ["a"], options: { report: true, complete: true, echoed: [`echo ${MARK}`], keeps: ["a"] } }),
    reportRow(1167, "lost-provenance-caller-fields", "under lost provenance name, path and error are withheld on own result and sibling", "apifn.collectThenScrub",
      { build: buildLostProvenanceFields }, [r8V],
      { options: { report: true, complete: false, absent: [r8V, "echo ", "p/"], withheld: ["reportMeta.name", "reportMeta.path", "reportMeta.error", "sibling.error"] } }),
    reportRow(1199, "matrix-parameter-kept-frozen", "keeps outer matrix parameter after nested URL (frozen expectation re-encoded nested URL; dev removes userinfo in place)", "apifn.redactUrl",
      [`${H}/x;next=%2F;mode=1/${ui(diff1199V)}other.example.test/t`], [diff1199V],
      {
        safe: [";mode=1", "other.example.test"],
        options: {
          expected: [`${H}/x;next=%2F;mode=1/other.example.test/t`],
          frozenExpected: [`${H}/x;next=%2F%2Fother.example.test%2Ft;mode=1`],
        },
        expectOverrides: { frozenExpected: false },
      }),
    reportRow(1255, "escape-spans-frozen", "span maps to escapes encoding it (frozen expectation collapsed slash to single marker; dev keeps segments)", "apifn.redactUrl",
      diff1255Rows.map(([path]) => urlOf(path)), [encHex("test secret")],
      {
        register: ["test secret/value"],
        options: {
          expected: diff1255Rows.map(([, devOut]) => urlOf(devOut)),
          frozenExpected: diff1255Rows.map(([, , frozenOut]) => urlOf(frozenOut)),
        },
        expectOverrides: { frozenExpected: false },
      }),
  ];
}

// All 14 test blocks of `split-reference/api-60:apifn/core/__tests__/logfn-boundary.test.ts`.
function logfnBoundaryCases(): RedactionCase[] {
  const envV = val("logfn", "env");
  const overV = val("logfn", "override");
  const pathV = val("logfn", "path");
  const directV = val("logfn", "direct");
  const laterV = val("logfn", "revealed", "later");
  const reuseV = val("logfn", "reuse");
  const sevenV = val("logfn", "seven");
  const eightH = val("logfn", "header", "eight");
  const safeWord = word("safe", "users");

  const overlapEchoes: Exchange[] = [
    { status: "error", reportMeta: { name: "one", error: echoOf(sevenV) }, url: `${H}/a` },
    { status: "passed", reportMeta: { name: "one" }, url: `${H}/users/${sevenV}` },
    { status: "passed", reportMeta: { name: `n ${sevenV}` }, url: `${H}/a` },
  ];
  const overlapOrderRows: Exchange[] = overlapEchoes.flatMap((ex): Exchange[] => [
    // A completes first
    {
      events: [
        { op: "start", named: [{ apiKey: sevenV }] },
        { op: "start", named: [{}] },
        { op: "requestComplete", result: ex },
        { op: "complete", results: [ex] },
        { op: "complete", results: [] },
      ],
    },
    // B completes first
    {
      events: [
        { op: "start", named: [{ apiKey: sevenV }] },
        { op: "start", named: [{}] },
        { op: "requestComplete", result: ex },
        { op: "complete", results: [] },
        { op: "complete", results: [ex] },
      ],
    },
  ]);

  const buildUnreadableReport = (): Exchange[] => [
    {
      events: [
        { op: "start", named: [{}] },
        { op: "requestComplete", result: { url: GET, status: "error", reportMeta: { name: "b", error: echoOf(sevenV) } } },
        {
          op: "complete",
          reportMeta: {
            metadata: { [AUTH]: `Bearer ${sevenV}` },
            extra: [(() => { const o: Record<string, unknown> = {}; throwing(o, "results"); return o; })()],
            counts: { duration_ms: 1, total: 1 },
          },
        },
      ],
    },
    {
      events: [
        { op: "start", named: [{}] },
        { op: "requestComplete", result: { url: GET, status: "error", reportMeta: { name: "b", error: echoOf(sevenV) } } },
        {
          op: "complete",
          reportMeta: { metadata: { [AUTH]: `Bearer ${sevenV}` }, results: revoked(), counts: { duration_ms: 1, total: 1 } },
        },
      ],
    },
    {
      events: [
        { op: "start", named: [{}] },
        { op: "requestComplete", result: { url: GET, status: "error", reportMeta: { name: "b", error: echoOf(sevenV) } } },
        {
          op: "complete",
          reportMeta: {
            extra: [(() => { const o: Record<string, unknown> = { note: `Bearer ${sevenV}` }; throwing(o, "metadata"); return o; })()],
            counts: { duration_ms: 1, total: 1 },
          },
        },
      ],
    },
  ];

  const reqStartEight = { name: echoOf(eightH), path: `p/${eightH}`, request: { url: GET, headers: { "x-src": eightH } } };
  const resultEight: Exchange = {
    status: "error",
    request: { url: `${H}/a`, headers: { "x-src": eightH } },
    reportMeta: { name: echoOf(eightH), error: echoOf(eightH) },
  };
  const cfgOpen = product(
    ["concurrent-a", "concurrent-b", "abandoned"] as const,
    [["A", ["x-src"], []], ["B", [], ["x-src"]], ["both", ["x-src"], ["x-src"]]] as const,
  ).map(([order, [, a, b]]): Exchange => ({
    events: order === "concurrent-a"
      ? [
          { op: "start", redactHeaders: a },
          { op: "start", redactHeaders: b },
          { op: "requestStart", item: reqStartEight },
          { op: "requestComplete", result: resultEight },
          { op: "complete", results: [] },
          { op: "complete", results: [resultEight] },
        ]
      : order === "concurrent-b"
        ? [
            { op: "start", redactHeaders: a },
            { op: "start", redactHeaders: b },
            { op: "requestStart", item: reqStartEight },
            { op: "requestComplete", result: resultEight },
            { op: "complete", results: [resultEight] },
            { op: "complete", results: [] },
          ]
        : [
            { op: "start", redactHeaders: a },
            { op: "start", redactHeaders: b },
            { op: "requestStart", item: reqStartEight },
            { op: "requestComplete", result: resultEight },
            { op: "complete", results: [resultEight] },
          ],
  }));
  const cfgSeqMasked: Exchange[] = [["B", [], ["x-src"]], ["both", ["x-src"], ["x-src"]]].map(([, a, b]) => ({
    events: [
      { op: "start", redactHeaders: a },
      { op: "complete", results: [] },
      { op: "start", redactHeaders: b },
      { op: "requestStart", item: reqStartEight },
      { op: "requestComplete", result: resultEight },
      { op: "complete", results: [resultEight] },
    ],
  }));
  const cfgSeqKept: Exchange = {
    events: [
      { op: "start", redactHeaders: ["x-src"] },
      { op: "complete", results: [] },
      { op: "start", redactHeaders: [] },
      { op: "requestStart", item: reqStartEight },
      { op: "requestComplete", result: resultEight },
      { op: "complete", results: [resultEight] },
    ],
  };

  return [
    logfnRow(34, "metadata-seeded", "sanitizes collection, environment and item names and paths seeded from inline or named env", "apifn.collectThenScrub",
      [
        { named: [{ apiKey: envV }, { sessionToken: overV }], reportMeta: { collection: `Collection ${envV}`, environment: `env ${envV}`, itemName: `Item ${overV}`, itemPath: `auth/${envV}/token=${pathV}.yml` } },
        { named: [{ apiKey: envV }, { sessionToken: overV }], reportMeta: { collection: `Collection ${envV}`, environment: "staging", itemName: `Item ${overV}`, itemPath: `auth/${envV}/token=${pathV}.yml` } },
      ],
      [envV, overV, pathV],
      { options: { keeps: [`Collection ${MARK}`, `Collection ${MARK}`], absent: [envV, overV, pathV] } }),
    logfnRow(52, "benign-names-kept", "keeps benign names unchanged", "apifn.collectThenScrub",
      { named: [{ region: "eu" }], reportMeta: { collection: `${safeWord} API`, environment: "staging", itemName: "List users", itemPath: "users/list.yml" } },
      [], { safe: [`${safeWord} API`, "staging", "List users", "users/list.yml"] }),
    logfnRow(63, "failed-errored-diagnostics", "logs one error-level event per failed or errored request with its diagnostics", "apifn.collectThenScrub",
      {
        results: [
          { url: `${H}/a`, diagnostics: [{ name: "status", passed: false, actual: "expected 200", error: "expected 200" }], reportMeta: { name: "one", error: "expected 200" } },
          { url: `${H}/b`, reportMeta: { name: "two", error: "connection reset" } },
          { url: `${H}/c`, reportMeta: { name: "three" } },
        ],
      },
      [], { safe: ["connection reset", `${H}/b`, "expected 200"] }),
    logfnRow(79, "direct-request-complete", "logs no raw credential from a direct onRequestComplete without onStart", "apifn.collectThenScrub",
      {
        url: `${H}/a?${ACCESS}=${directV}`,
        diagnostics: [{ name: "status", passed: false, actual: `got ${directV}`, error: `got ${directV}` }],
        reportMeta: { name: `call ${directV}`, error: `rejected ${directV}` },
      },
      [directV], { options: { absent: [directV] } }),
    logfnRow(91, "later-request-reveals", "never logs a value a later request reveals as a credential", "apifn.collectThenScrub",
      {
        results: [
          { url: `${H}/echo/${laterV}`, diagnostics: [{ actual: `body was ${laterV}` }], reportMeta: { name: echoOf(laterV), error: `body was ${laterV}` } },
          { request: { url: `${H}/login`, headers: { [AUTH]: `Bearer ${laterV}` } }, reportMeta: { name: "login" } },
        ],
      },
      [laterV], { options: { absent: [laterV] } }),
    logfnRow(116, "reused-reporter-no-replay", "never replays an earlier run's raw results in a reused reporter", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{ apiKey: reuseV }] },
          { op: "requestComplete", result: { url: `${H}/a`, status: "error", reportMeta: { error: echoOf(reuseV) } } },
          { op: "start", named: [{}] },
          { op: "complete" },
        ],
      },
      [reuseV], { options: { absent: [reuseV], lifecycleCheck: [{ threw: false, errorCalls: 0 }] } }),
    logfnRow(127, "release-after-throw", "releases a run's raw results even when its onComplete throws", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{}] },
          { op: "requestComplete", result: { url: `${H}/a`, status: "error", reportMeta: { error: echoOf(reuseV) } } },
          { op: "complete", sinkThrows: true },
          { op: "complete" },
        ],
      },
      [reuseV], { options: { absent: [reuseV], lifecycleCheck: [{ threw: true, errorCalls: 1 }] } }),
    logfnRow(155, "overlapping-runs-env", "overlapping runs on one reporter: A's credential in error, path or name is never logged in either completion order", "apifn.collectThenScrub",
      overlapOrderRows,
      [sevenV], { options: { absent: [sevenV] } }),
    logfnRow(168, "closed-runs-isolated", "guard: once every run has closed, the next run is sanitized on its own and keeps its safe text", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{ apiKey: sevenV }] },
          { op: "start", named: [{}] },
          { op: "complete", results: [] },
          { op: "complete", results: [] },
          { op: "start", named: [{}] },
          { op: "complete", results: [{ url: `${H}/safe`, status: "passed", reportMeta: { name: "safe" } }] },
        ],
      },
      [sevenV], { safe: [`${H}/safe`], options: { keeps: [`${H}/safe`] } }),
    logfnRow(189, "unreadable-report-withholds-buffered", "a report with an unreadable getter or revoked proxy withholds buffered results and keeps counts", "apifn.collectThenScrub",
      { build: buildUnreadableReport }, [sevenV],
      { safe: ["1"], options: { report: true, complete: false, absent: [sevenV], keeps: Array(3).fill("1") } }),
    logfnRow(199, "streamed-fields-not-leaked", "a streamed method, status or duration echoing a value a later request reveals is never streamed", "apifn.collectThenScrub",
      (["method", "status", "duration"] as const).map((field): Exchange => ({
        results: [
          { url: `${H}/a`, diagnostics: [{ [field]: sevenV }] },
          { request: { url: `${H}/login`, headers: { [AUTH]: `Bearer ${sevenV}` } } },
        ],
      })),
      [sevenV], { options: { absent: [sevenV] } }),
    logfnRow(232, "overlapping-redact-headers-masked", "overlapping or B-configured redactHeaders masks B's credential across all overlap orders", "apifn.collectThenScrub",
      [...cfgOpen, ...cfgSeqMasked], [eightH], { options: { absent: [eightH], keeps: Array(11).fill(`echo ${MARK}`) } }),
    logfnRow(232, "sequential-redact-headers-kept", "sequential runs keep their own redactHeaders: A-only config leaves B's x-src unmasked", "apifn.collectThenScrub",
      cfgSeqKept, [], { safe: [eightH], options: { keeps: [eightH] } }),
    logfnRow(244, "abandoned-run-does-not-withhold", "an abandoned run withholds nothing from the runs after it", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", redactHeaders: [] },
          ...["B", "C", "D"].flatMap((n) => {
            const safeRes: Exchange = { url: `${H}/ok`, status: "error", reportMeta: { name: `safe ${n}`, error: `safe error ${n}` } };
            return [
              { op: "start", redactHeaders: [] },
              { op: "requestComplete", result: safeRes },
              { op: "complete", results: [safeRes] },
            ];
          }),
        ],
      },
      [], { safe: ["safe error B", "safe error C", "safe error D"], options: { keeps: [["safe error B", "safe error C", "safe error D"]], lifecycleCheck: [{ threw: false, errorCalls: 3 }] } }),
    logfnRow(257, "overlap-no-results-drops-streamed", "guard: a report without its own results while runs overlap does not log mixed streamed results", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", redactHeaders: [] },
          { op: "start", redactHeaders: [] },
          { op: "requestComplete", result: { url: GET, status: "error", reportMeta: { name: "b", error: "safe error b" } } },
          { op: "complete", reportMeta: { counts: { total: 1 } } },
        ],
      },
      [{ text: "safe error b", exact: true }], { options: { absent: ["safe error b"], lifecycleCheck: [{ threw: false, errorCalls: 0 }] } }),
  ];
}

export const apifnReportCases: RedactionCase[] = [...splitReportCases(), ...logfnBoundaryCases()];
