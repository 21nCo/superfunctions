/**
 * The frozen ApiFn report-boundary and LogFn sink cases on `split-reference/api-60` (SEC-88):
 * - 34 blocks of `apifn/core/__tests__/redact-families.test.ts` with their own entries. The 56 equivalent blocks
 *   use SEC-31 entries and are named in README.md.
 * - All 14 blocks of `apifn/core/__tests__/logfn-boundary.test.ts`.
 */
import { WITHHELD } from "../../../../../apifn/core/src/redact.js";
import { READ_CAP } from "../../../../../apifn/core/src/header-map.js";
import { fake, type RedactionCase } from "../schema.js";
import {
  ACCESS, AUTH, GET, H, JSON_TYPE, KEYED, MARK,
  all, echoOf, location, makeRow, post, product, request, urlOf, val, word,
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

function splitReportCases(): RedactionCase[] {
  const aliasValue = val("report", "json-alias");
  const aliasExchanges = [["app#code", "code"], ["code", "app#code"]].map((order): Exchange => {
    const shared = { inner: aliasValue };
    return {
      ...post(Object.fromEntries(order.map((key) => [key, shared]))),
      response: { headers: {}, body: echoOf(aliasValue) },
      assertions: [{ name: "echo", passed: false, actual: aliasValue, expected: "x", error: `expected x, got ${aliasValue}` }],
    };
  });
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
        reportMeta: { collection: echoOf(r5V), [level]: node },
      };
    }));

  const buildSlotListLoss = (): Exchange[] => {
    const buildList = (item: unknown) => { const list = [null, item]; throwing(list, 0); return list; };
    return [
      { warnings: buildList({ [ACCESS]: r5V }) },
      { attempts: buildList({ attempt: 2, details: { [ACCESS]: r5V } }) },
      { assertions: buildList({ passed: false, expected: { [ACCESS]: r5V } }) },
      { response: { headers: {}, body: "", redirects: buildList({ status: 302, url: `${H}/a`, location: `/cb?${ACCESS}=${r5V}` }) } },
    ].map((fields) => ({ results: [{ ...request(GET), ...fields }, { error: echoOf(r5V) }], echo: echoOf(r5V) }));
  };

  const many100k = () => Array.from({ length: 100_010 }, () => ({}));
  const capSibling = (): Exchange => ({ status: "error", reportMeta: { error: "echo zzz" } });
  const buildBudgetCap = (): Exchange[] => [
    { results: [request(`${H}/cap/summary`), capSibling()], reportMeta: { metadata: { note: echoOf(r5V) }, summary: { total: 1 } }, prepare: () => ({ reportMeta: { summary: { total: 1, items: many100k() }, metadata: { note: echoOf(r5V) } } }) },
    { results: [request(`${H}/cap/meta`), capSibling()], reportMeta: { metadata: { note: echoOf(r5V) } }, prepare: () => ({ reportMeta: { metadata: { items: many100k(), note: echoOf(r5V) } } }) },
    { results: [{ ...request(`${H}/cap/result`), reportMeta: { error: echoOf(r5V) }, prepare: () => ({ diagnostics: [many100k()] }) }, capSibling()] },
    { results: [{ ...request(`${H}/cap/body`), reportMeta: { error: echoOf(r5V) }, prepare: () => ({ request: { url: `${H}/cap/body`, headers: {}, body: many100k(), details: many100k() } }) }, capSibling()] },
  ];

  const withAuth = (v: string): Exchange => ({ status: "passed", request: { url: GET, headers: { [AUTH]: `Bearer ${v}` } } });

  const buildUnreadableResultsSlot = (): Exchange => {
    const results: unknown[] = [withAuth(r6V), { status: "error", siblingError: echoOf(r6V) }];
    throwing(results, 2);
    return {
      results,
      reportMeta: { collection: echoOf(r6V), summary: { total: 3 } },
      echo: echoOf(r6V),
    };
  };

  const buildUnreadableReportMember = (): Exchange => {
    const meta: Record<string, unknown> = {};
    throwing(meta, "metadata");
    return {
      results: [withAuth(r6V), { status: "error", siblingError: echoOf(r6V) }],
      reportMeta: { collection: echoOf(r6V), summary: { total: 2, duration: 51 }, extra: [meta] },
      echo: echoOf(r6V),
    };
  };

  const protoMember = { ["__proto__"]: { [ACCESS]: r6V } };
  const protoExchanges: Exchange[] = [
    { ...request(GET), ...protoMember },
    request(GET, protoMember),
    { attempts: [{ attempt: 1, ...protoMember }] },
  ].map((result) => ({ results: [result, { error: echoOf(r6V) }] }));

  const baseRevoked = (): Exchange => ({ status: "passed", ...request(GET) });
  const buildRevokedProxy = (): Exchange[] => [
    { results: [baseRevoked()], reportMeta: { summary: revoked() } },
    { results: [revoked(), baseRevoked()] },
    { results: revoked() },
    { results: [baseRevoked()], reportMeta: { metadata: revoked() } },
    { results: [{ ...baseRevoked(), diagnostics: [revoked()] }] },
    { results: [{ ...baseRevoked(), diagnostics: [[revoked()]] }] },
    { results: [{ status: "passed", request: { url: GET, headers: {}, body: revoked() } }] },
  ];

  const buildPastCapNoGetter = (): Exchange => {
    let reads = 0;
    return {
      results: [request(`${H}/cap/200k`)],
      reportMeta: { duration: 51, summary: { total: 1 } },
      prepare: () => {
        reads = 0;
        const items: unknown[] = Array.from({ length: 200_010 }, () => ({}));
        items.push(Object.defineProperty({}, "x", { enumerable: true, get: () => ((reads += 1), "y") }));
        return { reportMeta: { duration: 51, summary: { total: 1, items } } };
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
      { collection: `c ${r7V}` },
      { environment: `e ${r7V}` },
      { summary: { total: 2, note: `n ${r7V}` } },
      {},
    ];
    return losses.flatMap((mk) => metas.map((meta): Exchange => ({ ...mk(), reportMeta: meta, siblingError: echoOf(r7V) })));
  };

  const resultList = (v: string, field: "warnings" | "attempts" | "assertions", list: unknown): Exchange => ({
    results: [{ ...request(GET), [field]: list }, { ...request(GET), error: echoOf(v) }],
  });
  const untrustedLenPositions = (v: string, list: unknown): Exchange[] => [
    { reportMeta: { collection: `c ${v}` }, results: list },
    resultList(v, "warnings", list),
    resultList(v, "attempts", list),
    resultList(v, "assertions", list),
    { ...request(GET), response: { headers: {}, body: "", redirects: list }, siblingError: echoOf(v) },
    { request: { url: GET, headers: list }, siblingError: echoOf(v) },
  ];
  const buildUntrustedLengths = (): Exchange[] => {
    const huge = () => sized([], 2 ** 32);
    const odd = () => sized([], { valueOf: () => { throw new Error("unreadable"); } });
    return [huge, odd].flatMap((mk) => untrustedLenPositions(r7V, mk()));
  };

  const isCappedLength = (length: unknown): boolean => length === Number.POSITIVE_INFINITY || length === 2 ** 32;
  const badLengths: unknown[] = [-1, 0.5, 1.5, "1", "0", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32];
  const buildInvalidRangeLengths = (): Exchange[] => badLengths.flatMap((len): Exchange[] => [
    { reportMeta: { collection: echoOf(r8V) }, results: sized([request(GET), withAuth(r8V)], len) },
    resultList(r8V, "warnings", sized(["w", echoOf(r8V)], len)),
    // Dedicated capped rows for attempts and assertions (with withheld error/expected and preserved empty slots) live in 1135-non-integer-lengths-capped-{attempts,assertions}.
    ...(!isCappedLength(len) ? [
      resultList(r8V, "attempts", sized([{ attempt: 1 }, { attempt: 2, error: echoOf(r8V) }], len)),
      resultList(r8V, "assertions", sized([{ passed: true }, { passed: false, expected: { [ACCESS]: r8V } }], len)),
    ] : []),
    { ...request(GET), response: { headers: {}, body: "", redirects: sized([{ status: 302, url: GET, location: "/a" }, { status: 302, url: `${H}/a`, location: `/cb?${ACCESS}=${r8V}` }], len) }, siblingError: echoOf(r8V) },
    { request: { url: GET, headers: sized([["x-a", "1"], [AUTH, `Bearer ${r8V}`]], len) }, siblingError: echoOf(r8V) },
  ]);

  const buildValidRangeGuard = (): Exchange => ({
    results: [
      { name: "a", status: "passed", request: { url: GET, headers: sized([["x-a", "1"], [AUTH, `Bearer ${r8V}`]], 2) } },
      { status: "error", error: echoOf(r8V) },
    ],
  });

  const buildLostProvenanceFields = (logfn = false): Exchange[] => {
    const caller = { name: echoOf(r8V), path: `p/${r8V}`, error: echoOf(r8V), status: "error" };
    const own: Exchange = { ...caller, method: "GET", request: { url: GET, headers: { [AUTH]: `Bearer ${r8V}` } } };
    const sibling: Exchange = { ...caller, method: "POST", ...request(GET) };
    const d: Record<string, unknown> = {};
    throwing(d, "details");
    return [
      { ...own, response: { headers: {}, body: "x", incomplete: true } },
      { ...own, diagnostics: [d] },
      { ...own, diagnostics: [sized([], 2 ** 32)] },
    ].map((result): Exchange => {
      const results = [result, sibling];
      if (!logfn) return { results };
      return { events: [
        { op: "start" },
        { op: "complete", reportMeta: { duration: 1, summary: { total: 2 }, results } },
      ] };
    });
  };
  const lostProvenanceEvents = ["GET", "POST"].map((method) => ({
    level: "error", event: "collection_request_diagnostics", message: WITHHELD,
    payloadMatch: { method, request_name: WITHHELD },
  }));
  const absentCaller = [r8V, "echo ", "p/"];
  const rejectedListShapes = (lengths: unknown[], populated: boolean) => lengths.flatMap((length) => {
    const capped = isCappedLength(length);
    const count = capped ? READ_CAP : length === 1.5 ? 1 : 0;
    const first = populated && count > 0;
    const second = populated && capped;
    const listFields = (path: string, item0: unknown, item1: unknown): Record<string, unknown> => ({
      [`${path}.length`]: count,
      ...(first ? { [`${path}.0`]: item0 } : {}),
      ...(second ? { [`${path}.1`]: item1 } : {}),
    });
    const resultShape = (field: string, item0: unknown, item1?: unknown) => ({
      resultsLength: 2,
      fields: { ...listFields(`results.0.${field}`, item0, item1), "results.1.error": WITHHELD },
    });
    const withheldHop = { status: 302, url: WITHHELD, location: WITHHELD };
    return [
      {
        resultsLength: count,
        fields: {
          ...(first ? { "results.0.request.url": WITHHELD } : {}),
          ...(second ? { "results.1.request.url": WITHHELD, "results.1.request.headers.authorization": WITHHELD } : {}),
        },
      },
      resultShape("warnings", WITHHELD, WITHHELD),
      ...(!populated || !capped ? [
        resultShape("attempts", { attempt: 1 }),
        resultShape("assertions", { passed: true }),
      ] : []),
      { fields: listFields("response.redirects", withheldHop, withheldHop) },
      {},
    ];
  });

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

  const cappedLengths: readonly unknown[] = [Number.POSITIVE_INFINITY, 2 ** 32];
  const buildCappedListRows = (field: "attempts" | "assertions"): Exchange[] => cappedLengths.map((len) =>
    resultList(r8V, field, sized(
      field === "attempts"
        ? [{ attempt: 1 }, { attempt: 2, error: echoOf(r8V) }]
        : [{ passed: true }, { passed: false, expected: { [ACCESS]: r8V } }],
      len,
    )),
  );
  const cappedListShapes = (field: "attempts" | "assertions") => cappedLengths.map(() => ({
    resultsLength: 2,
    fields: {
      [`results.0.${field}.length`]: READ_CAP,
      [`results.0.${field}.0`]: field === "attempts" ? { attempt: 1 } : { passed: true },
      [`results.0.${field}.1`]: field === "attempts" ? { attempt: 2, error: WITHHELD } : { passed: false, expected: WITHHELD },
      "results.1.error": WITHHELD,
    },
    undefinedTailFrom: { [`results.0.${field}`]: 2 },
  }));
  const schemeRun1207 = (n: number) =>
    urlOf(`/x${Array.from({ length: n }, (_, i) => `;a=s${i}:`).join("")}/u:p@other.example.test/t`);

  const nestedDuplicates1243 = (n: number): string =>
    `{"name":"${ACCESS}","value":${'{"a":'.repeat(n)}{${Array.from({ length: n }, () => '"k":"s"').join(",")}}${"}".repeat(n)}}`;

  return [
    reportRow(53, "shared-json-emitted-response", "captures the shared configured JSON leaf before emitting the response body in both field orders", "apifn.collectThenScrub",
      aliasExchanges, [aliasValue],
      { options: { report: true, redactHeaders: ["code"], absent: [aliasValue], shown: all(aliasExchanges, "response.body"), expected: all(aliasExchanges, echoOf(MARK)) } }),
    // L138: on dev (post-round-11), a strong container records all text leaves (leaf, bearer, description); frozen expected "a bearer description" kept.
    reportRow(138, "container-punctuated-leaf", "records a punctuated leaf of a masked credential container, not its plain words (dev records all strong-container leaves)", "apifn.collectThenScrub",
      { response: { body: JSON.stringify({ [ACCESS]: { value: leaf, type: "bearer", note: "description" } }) }, echo: `echo ${leaf}`, secondEcho: "a bearer description" },
      [leaf],
      {
        options: {
          echoed: [`echo ${MARK}`],
          shown: ["secondEcho"],
          expected: [`a ${MARK} ${MARK}`],
          frozenExpected: ["a bearer description"],
        },
        expectOverrides: { frozenExpected: false },
      }),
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
    reportRow(357, "non-special-path-and-userinfo-capture-frozen", "captures the password of a spanning userinfo URL without throwing (frozen block 357 collector check)", "apifn.collectThenScrub",
      { request: { url: `${H}/a;next=//${ui(diff357V)}o.example.test/x`, headers: {} }, echo: echoOf(diff357V) },
      [diff357V],
      { options: { complete: true, echoed: [`echo ${MARK}`] } }),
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
      { options: { report: true, echoed: all(r4Positions, `echo ${MARK}`), absent: [firstRead, secondRead], verified: true } }),
    reportRow(631, "summary-metadata-loss-counts", "summary or metadata with loss keeps only the report's counts", "apifn.collectThenScrub",
      { build: buildLevelLoss }, [r5V],
      {
        options: {
          report: true,
          complete: false,
          absent: [r5V],
          reportShape: [
            { summaryEquals: { total: 2 }, undefinedPaths: ["reportMeta.collection"] },
            { summaryEquals: { total: 2 }, undefinedPaths: ["reportMeta.collection"] },
            { undefinedPaths: ["reportMeta.collection", "reportMeta.summary", "reportMeta.metadata"] },
            { undefinedPaths: ["reportMeta.collection", "reportMeta.summary", "reportMeta.metadata"] },
          ],
          withheld: ["request.url"],
        },
      }),
    reportRow(648, "unreadable-first-slot-siblings", "an unreadable first slot of warnings, attempts, assertions or redirects never hides the second", "apifn.collectThenScrub",
      { build: buildSlotListLoss }, [r5V],
      { options: { report: true, complete: false, echoed: Array(4).fill(echoOf(MARK)), withheld: ["results.1.error"], absent: [r5V] } }),
    reportRow(660, "snapshot-budget-exhausted", "past the snapshot budget in any position, the report returns with that level withheld", "apifn.collectThenScrub",
      { build: buildBudgetCap }, [r5V],
      {
        options: {
          report: true,
          complete: false,
          absent: [r5V],
          reportShape: [
            { resultsLength: 2, summaryEquals: { total: 1 }, undefinedPaths: ["reportMeta.metadata"] },
            { resultsLength: 2, undefinedPaths: ["reportMeta.metadata"] },
            { resultsLength: 2 },
            { resultsLength: 2, fields: { "results.0.request.body": WITHHELD } },
          ],
        },
      }),
    reportRow(818, "unreadable-results-slot", "an unreadable results slot never hides a readable one, and withholds report-level text", "apifn.collectThenScrub",
      { build: buildUnreadableResultsSlot }, [r6V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], absent: [r6V], reportShape: { resultsLength: 3, summaryEquals: { total: 3 }, undefinedPaths: ["reportMeta.collection"] } } }),
    reportRow(828, "unreadable-report-member", "an unreadable report member never hides the results or the counts", "apifn.collectThenScrub",
      { build: buildUnreadableReportMember }, [r6V],
      { options: { report: true, complete: false, echoed: [`echo ${MARK}`], absent: [r6V], reportShape: { resultsLength: 2, resultStatuses: ["passed", "error"], summaryEquals: { total: 2, duration: 51 }, undefinedPaths: ["reportMeta.collection"] } } }),
    reportRow(838, "own-proto-member", "collects an own __proto__ member of result, request or attempt as any other member", "apifn.collectThenScrub",
      protoExchanges, [r6V],
      { options: { report: true, absent: [r6V], shown: all(protoExchanges, "results.1.error"), expected: all(protoExchanges, echoOf(MARK)) } }),
    reportRow(848, "caller-provenance-incomplete", "applies the caller's provenanceIncomplete to report-level text", "apifn.collectThenScrub",
      { ...request(GET), reportMeta: { collection: echoOf(r6V), environment: `env ${r6V}`, summary: { total: 1, note: r6V } } },
      [r6V], { options: { report: true, provenanceIncomplete: true, absent: [r6V], reportShape: { summaryEquals: { total: 1 }, undefinedPaths: ["reportMeta.collection", "reportMeta.environment"] } } }),
    reportRow(861, "revoked-proxy-returns-report", "a revoked proxy in any report or result position returns a report without throwing", "apifn.collectThenScrub",
      { build: buildRevokedProxy }, [],
      {
        safe: ["passed"],
        options: {
          report: true,
          complete: false,
          reportShape: [
            { resultsLength: 1, summaryEquals: "[REDACTED: withheld because it could not be sanitized]" },
            { resultsLength: 2 },
            { resultsLength: 0 },
            { resultsLength: 1, undefinedPaths: ["reportMeta.metadata"] },
            { resultsLength: 1 },
            { resultsLength: 1 },
            { resultsLength: 1 },
          ],
        },
      }),
    reportRow(873, "past-cap-no-getter", "runs no getter of an object past the cap and keeps counts read before it", "apifn.collectThenScrub",
      { build: buildPastCapNoGetter }, [],
      { safe: ["51"], options: { report: true, complete: false, reportShape: { resultsLength: 1, durationEquals: 51, summaryEquals: { total: 1 } }, verified: true } }),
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
      {
        options: {
          report: true,
          complete: false,
          absent: [r7V, "echo "],
          reportShape: Array.from({ length: 3 }, () => [
            { undefinedPaths: ["reportMeta.collection"] },
            { undefinedPaths: ["reportMeta.environment"] },
            { summaryEquals: { total: 2 } },
            {},
          ]).flat(),
        },
      }),
    reportRow(1068, "untrusted-length-no-throw", "a list with length 2**32 or throwing valueOf returns a report with nothing echoed", "apifn.collectThenScrub",
      { build: buildUntrustedLengths }, [r7V], { options: { report: true, complete: false, absent: [r7V], reportShape: rejectedListShapes([2 ** 32, undefined], false) } }),
    reportRow(1135, "non-integer-lengths-no-throw", "a list with non-integer or out-of-range length returns a report with nothing echoed", "apifn.collectThenScrub",
      { build: buildInvalidRangeLengths }, [r8V], { options: { report: true, complete: false, absent: [r8V], reportShape: rejectedListShapes(badLengths, true) } }),
    reportRow(1135, "non-integer-lengths-capped-attempts", "attempts with length Infinity or 2**32 returns a report with withheld error and nothing echoed", "apifn.collectThenScrub",
      { build: () => buildCappedListRows("attempts") }, [r8V],
      { options: { report: true, complete: false, absent: [r8V], withholdListFields: true, reportShape: cappedListShapes("attempts") } }),
    reportRow(1135, "non-integer-lengths-capped-assertions", "assertions with length Infinity or 2**32 returns a report with withheld expected and nothing echoed", "apifn.collectThenScrub",
      { build: () => buildCappedListRows("assertions") }, [r8V],
      { options: { report: true, complete: false, absent: [r8V], withholdListFields: true, reportShape: cappedListShapes("assertions") } }),
    reportRow(1140, "integer-length-guard", "guard: an integer length in range is complete and every slot is read", "apifn.collectThenScrub",
      { build: buildValidRangeGuard }, [r8V],
      { safe: ["a"], options: { report: true, complete: true, reportShape: { resultsLength: 2, fields: { "results.0.name": "a", "results.1.error": echoOf(MARK) } } } }),
    reportRow(1167, "lost-provenance-caller-fields", "under lost provenance name, path and error are withheld on own result and sibling", "apifn.collectThenScrub",
      { build: buildLostProvenanceFields }, [r8V],
      { options: { report: true, complete: false, absent: absentCaller, withheld: [0, 1].flatMap((i) => ["name", "path", "error"].map((field) => `results.${i}.${field}`)) } }),
    reportRow(1167, "lost-provenance-logfn", "under lost provenance LogFn withholds own-result and sibling caller text", "apifn.collectThenScrub",
      { build: () => buildLostProvenanceFields(true) }, [r8V],
      { options: { report: true, complete: false, absent: absentCaller, lifecycleCheck: all([1, 2, 3], { errorCalls: 2, hasEvent: lostProvenanceEvents }) } }),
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
    reportRow(1207, "scheme-values-work-public", "stays linear over a run of distinct scheme values before userinfo (public redactUrl)", "apifn.redactUrl",
      schemeRun1207, [], { safe: ["h.example.test"], work: [2000, 16_000], workPublic: true, workMode: "fastest-3" }),
    reportRow(1243, "nested-duplicates-pair-linear-frozen", "D nested objects with D duplicates under a pair value: linear (frozen 4k/1k < 10x contract)", "apifn.collectThenScrub",
      (n: number) => post(nestedDuplicates1243(n), GET), [],
      { safe: [GET], work: [1_000, 4_000], times: "request", workMaxRatio: 10 }),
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

  const buildUnreadableReport = (): Exchange[] => {
    const base = { duration: 1, summary: { total: 1 } };
    const metadata = { [AUTH]: `Bearer ${sevenV}` };
    return [
      throwing({ ...base, metadata }, "results"),
      { ...base, metadata, results: revoked() },
      throwing({ ...base, note: `Bearer ${sevenV}` }, "metadata"),
    ].map((reportMeta) => ({
      events: [
        { op: "start" },
        { op: "requestComplete", result: { url: GET, method: "GET", status: "error", duration: 1, name: "b", error: echoOf(sevenV) } },
        { op: "complete", reportMeta },
      ],
    }));
  };

  const reqStartEight = { name: echoOf(eightH), path: `p/${eightH}`, request: { url: GET, headers: { "x-src": eightH } } };
  const startEvent = (value: string) => ({
    level: "debug", event: "collection_request_start", payloadEquals: { name: echoOf(value), path: `p/${value}` },
  });
  const diagnosticEvent = (message: string, name: string) => ({
    level: "error", event: "collection_request_diagnostics", message, payloadMatch: { request_name: name },
  });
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

  const failedResult = (name: string, url: string, error: string): Exchange => ({
    name, method: "GET", url, status: "failed", duration: 5,
    assertions: [{ name: "status", passed: false, actual: error, error }],
  });
  const block63Results: Exchange[] = [
    failedResult("one", `${H}/a`, "expected 200"),
    { name: "two", method: "GET", url: `${H}/b`, status: "error", duration: 1, assertions: [], error: "connection reset" },
    { name: "three", method: "GET", url: `${H}/c`, status: "passed", duration: 1, assertions: [] },
  ];
  const block79Result: Exchange = {
    ...failedResult(`call ${directV}`, `${H}/a?${ACCESS}=${directV}`, `got ${directV}`),
    error: `rejected ${directV}`,
  };
  const block91First: Exchange = failedResult(echoOf(laterV), `${H}/echo/${laterV}`, `body was ${laterV}`);
  const block91Second: Exchange = {
    name: "login", method: "POST", url: `${H}/login`, status: "passed", duration: 1, assertions: [],
    request: { method: "POST", url: `${H}/login`, headers: { [AUTH]: `Bearer ${laterV}` } },
  };

  return [
    logfnRow(34, "metadata-seeded", "sanitizes collection, environment and item names and paths seeded from inline or named env", "apifn.collectThenScrub",
      [
        {
          events: [
            { op: "start", named: [{ apiKey: envV }, { sessionToken: overV }], collection: `Collection ${envV}`, environment: `env ${envV}` },
            { op: "requestStart", item: { name: `Item ${overV}`, path: `auth/${envV}/token=${pathV}.yml` } },
          ],
        },
        {
          events: [
            { op: "start", named: [{ apiKey: envV }, { sessionToken: overV }], collection: `Collection ${envV}`, environment: "staging" },
            { op: "requestStart", item: { name: `Item ${overV}`, path: `auth/${envV}/token=${pathV}.yml` } },
          ],
        },
      ],
      [envV, overV, pathV],
      {
        options: {
          absent: [envV, overV, pathV],
          lifecycleCheck: Array.from({ length: 2 }, () => ({
            infoCalls: 1,
            debugCalls: 1,
            hasEvent: [
              { level: "info", event: "collection_run_start", payloadMatch: { collection: `Collection ${MARK}` } },
              { level: "debug", event: "collection_request_start", payloadMatch: { name: `Item ${MARK}`, path: `auth/${MARK}/token=${MARK}` } },
            ],
          })),
        },
      }),
    logfnRow(52, "benign-names-kept", "keeps benign names unchanged", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{ region: "eu" }], collection: `${safeWord} API`, environment: "staging" },
          { op: "requestStart", item: { name: "List users", path: "users/list.yml" } },
        ],
      },
      [],
      {
        safe: [`${safeWord} API`, "staging", "List users", "users/list.yml"],
        options: {
          lifecycleCheck: [{
            infoCalls: 1,
            debugCalls: 1,
            hasEvent: [
              { level: "info", event: "collection_run_start", payloadMatch: { collection: `${safeWord} API`, environment: "staging" } },
              { level: "debug", event: "collection_request_start", payloadMatch: { name: "List users", path: "users/list.yml" } },
            ],
          }],
        },
      }),
    logfnRow(63, "failed-errored-diagnostics", "logs one error-level event per failed or errored request with its diagnostics", "apifn.collectThenScrub",
      {
        events: [
          ...block63Results.map((result) => ({ op: "requestComplete" as const, result })),
          { op: "complete", results: block63Results, reportMeta: { duration: 7, summary: { total: 3, passed: 1 } } },
        ],
      },
      [],
      {
        safe: ["connection reset", `${H}/b`, "expected 200"],
        options: {
          lifecycleCheck: [{
            errorCalls: 2,
            warnCalls: 2,
            errorEvents: ["collection_request_diagnostics", "collection_request_diagnostics"],
            hasEvent: [{
              level: "error",
              event: "collection_request_diagnostics",
              message: "connection reset",
              payloadMatch: { request_name: "two", url: `${H}/b` },
            }],
          }],
        },
      }),
    logfnRow(79, "direct-request-complete", "logs no raw credential from a direct onRequestComplete without onStart", "apifn.collectThenScrub",
      {
        events: [
          { op: "requestComplete", result: block79Result },
          { op: "complete", reportMeta: { duration: 1, summary: { total: 1, passed: 0 } } },
        ],
      },
      [directV],
      {
        options: {
          absent: [directV],
          lifecycleCheck: [{ errorCalls: 1, warnCalls: 1, errorEvents: ["collection_request_diagnostics"] }],
        },
      }),
    logfnRow(91, "later-request-reveals", "never logs a value a later request reveals as a credential", "apifn.collectThenScrub",
      {
        events: [
          { op: "requestComplete", result: block91First },
          { op: "requestComplete", result: block91Second },
          { op: "complete", results: [block91First, block91Second], reportMeta: { duration: 2, summary: { total: 2, passed: 1 } } },
        ],
      },
      [laterV],
      {
        options: {
          absent: [laterV],
          lifecycleCheck: [{ errorCalls: 1, warnCalls: 1, errorEvents: ["collection_request_diagnostics"] }],
        },
      }),
    logfnRow(116, "reused-reporter-no-replay", "never replays an earlier run's raw results in a reused reporter", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{ apiKey: reuseV }] },
          { op: "requestComplete", result: { name: "one", method: "GET", url: `${H}/a`, status: "error", duration: 1, error: echoOf(reuseV) } },
          { op: "start", named: [{}] },
          { op: "complete" },
        ],
      },
      [reuseV], { options: { absent: [reuseV], lifecycleCheck: [{ threw: false, errorCalls: 0 }] } }),
    logfnRow(127, "release-after-throw", "releases a run's raw results even when its onComplete throws", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", named: [{}] },
          { op: "requestComplete", result: { name: "one", method: "GET", url: `${H}/a`, status: "error", duration: 1, error: echoOf(reuseV) } },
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
          { op: "complete", results: [{ name: "safe", method: "GET", url: `${H}/safe`, status: "passed", duration: 1 }] },
        ],
      },
      [sevenV],
      {
        safe: [`${H}/safe`],
        options: {
          keeps: [`${H}/safe`],
          lifecycleCheck: [{ hasEvent: [{ level: "info", event: "collection_request_result", payloadMatch: { request_name: "safe", url: `${H}/safe` } }] }],
        },
      }),
    logfnRow(189, "unreadable-report-withholds-buffered", "a report with an unreadable getter or revoked proxy withholds buffered results and keeps counts", "apifn.collectThenScrub",
      { build: buildUnreadableReport }, [sevenV],
      {
        safe: ["1"],
        options: {
          report: true,
          complete: false,
          absent: [sevenV],
          lifecycleCheck: Array.from({ length: 3 }, () => ({
            errorCalls: 1,
            hasEvent: [
              diagnosticEvent(WITHHELD, WITHHELD),
              { level: "info", event: "collection_run_complete", payloadMatch: { duration_ms: 1, summary: { total: 1 } } },
            ],
          })),
        },
      }),
    logfnRow(199, "streamed-fields-not-leaked", "a streamed method, status or duration echoing a value a later request reveals is never streamed", "apifn.collectThenScrub",
      (["method", "status", "duration"] as const).map((field): Exchange => ({
        events: [
          { op: "start", named: [{}] },
          { op: "requestComplete", result: { name: "a", method: "GET", url: `${H}/a`, status: "passed", duration: 1, assertions: [], [field]: sevenV } },
          { op: "requestComplete", result: { name: "login", method: "POST", url: `${H}/login`, status: "passed", duration: 1, assertions: [], request: { method: "POST", url: `${H}/login`, headers: { [AUTH]: `Bearer ${sevenV}` } } } },
          { op: "complete", reportMeta: { duration: 1, summary: { total: 2 } } },
        ],
      })),
      [sevenV], { options: { absent: [sevenV] } }),
    logfnRow(232, "overlapping-redact-headers-masked", "overlapping or B-configured redactHeaders masks B's credential across all overlap orders", "apifn.collectThenScrub",
      [...cfgOpen, ...cfgSeqMasked], [eightH], { options: {
        absent: [eightH],
        lifecycleCheck: all([...cfgOpen, ...cfgSeqMasked], {
          debugCalls: 1, errorCalls: 1, hasEvent: [startEvent(MARK), diagnosticEvent(echoOf(MARK), echoOf(MARK))],
        }),
      } }),
    logfnRow(232, "sequential-redact-headers-kept", "sequential runs keep their own redactHeaders: A-only config leaves B's x-src unmasked", "apifn.collectThenScrub",
      cfgSeqKept, [], { safe: [eightH], options: { lifecycleCheck: [{ debugCalls: 1, hasEvent: [startEvent(eightH)] }] } }),
    logfnRow(244, "abandoned-run-does-not-withhold", "an abandoned run withholds nothing from the runs after it", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", redactHeaders: [] },
          ...["B", "C", "D"].flatMap((n) => {
            const safeRes: Exchange = { name: `safe ${n}`, method: "GET", url: `${H}/ok`, status: "error", duration: 1, error: `safe error ${n}` };
            return [
              { op: "start", redactHeaders: [] },
              { op: "requestComplete", result: safeRes },
              { op: "complete", results: [safeRes] },
            ];
          }),
        ],
      },
      [], { safe: ["safe error B", "safe error C", "safe error D"], options: {
        lifecycleCheck: [{ threw: false, errorCalls: 3, hasEvent: ["B", "C", "D"].map((n) => diagnosticEvent(`safe error ${n}`, `safe ${n}`)) }],
      } }),
    logfnRow(257, "overlap-no-results-drops-streamed", "guard: a report without its own results while runs overlap does not log mixed streamed results", "apifn.collectThenScrub",
      {
        events: [
          { op: "start", redactHeaders: [] },
          { op: "start", redactHeaders: [] },
          { op: "requestComplete", result: { name: "b", method: "GET", url: GET, status: "error", duration: 1, error: "safe error b" } },
          { op: "complete", reportMeta: { duration: 1, summary: { total: 1 } } },
        ],
      },
      [{ text: "safe error b", exact: true }], { options: { absent: ["safe error b"], lifecycleCheck: [{ threw: false, errorCalls: 0 }] } }),
  ];
}

export const apifnReportCases: RedactionCase[] = [...splitReportCases(), ...logfnBoundaryCases()];
