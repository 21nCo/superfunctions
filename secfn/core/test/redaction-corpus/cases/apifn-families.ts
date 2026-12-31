/**
 * The ApiFn redact-families suite, lines 1 to 1956 (SEC-31). One case per source test block, built from that block's
 * own tables: a batch holds the block's rows, each redacted on its own. A case ID starts with the block's source line.
 * A block that needs several registries or options is split into several cases with the same line.
 */
import { fake, type CaseContext, type CaseEntry, type CaseOrigin, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

export const FAMILIES_SOURCE = "apifn:redact-families.test.ts";
const ORIGIN = {
  source: FAMILIES_SOURCE, repository: "21nCo/superfunctions", ref: "linear/api-60@93b96d34b",
  file: "apifn/core/__tests__/redact-families.test.ts",
} as const;
export const MARK = "[REDACTED]";

export interface Extra {
  /** Options of the driver run; `keeps` lists per input what its output holds, `expected` what each output is. */
  options?: Record<string, unknown>;
  /** Values registered before the run. */
  register?: string[];
  safe?: SafeSpec[];
  /** A work block: the source's two (or more) sizes; `input` then builds the rows at a size, the case's at the smaller. */
  work?: readonly [number, number, ...number[]];
  /** Custom work input builder when the work mode expects structured parameters rather than the case's own `input`. */
  workAt?: (n: number) => unknown;
  /** A work block whose source times one collector alone. */
  times?: "request" | "response";
  /** How the work block measures scaling (default `"time"`). */
  workMode?: Work["mode"];
  /** The source measures the public redactor, including its final pass. */
  workPublic?: boolean;
  /** For `"url-chars"`: plain baseline input at the larger size. */
  workPlain?: (n: number) => unknown;
  /** For `"batch-ratio"`: reference registry input to compare against. */
  workReference?: () => unknown;
  /** Minimum denominator in ms for timing-based work checks (default 0.05; source uses 1 for rounds 16-17). */
  workMinBaseMs?: number;
  /** Maximum ratio allowed for timing-based work checks (default 24; frozen block 1243 uses 10). */
  workMaxRatio?: number;
  /** Direct-entry post-run verification hook (checked as `details.verified`). */
  verify?: (outputs: unknown[]) => boolean;
  /** Expected detail overrides (e.g. `{ frozenExpected: false }` when dev intentionally diverges from a frozen expectation). */
  expectOverrides?: Record<string, unknown>;
}

/** A work block's rows at any size: the driver checks scaling across both sizes (`details.linear`). */
export interface Work {
  sizes: readonly [number, number, ...number[]];
  at: (n: number) => unknown;
  only?: "request" | "response";
  mode?: "time" | "url-chars" | "view-chars" | "batch-ratio" | "fastest-3" | "scrub-calls" | "scrub-chars" | "form-proxy-reads" | "form-array-visits";
  publicRedactor?: boolean;
  plain?: (n: number) => unknown;
  reference?: () => unknown;
  minBaseMs?: number;
  maxRatio?: number;
}
export const workInputs = new Map<string, Work>();
export const postChecks = new Map<string, (outputs: unknown[]) => boolean>();

const CHECK_KEYS = [
  "expected", "frozenExpected", "keeps", "absent", "unchanged", "stable", "parses", "jsonFields", "segments", "sameCount", "member",
  "complete", "parity", "echoed", "matches", "withheld", "levels", "finalUrlThrows", "eitherCompleteOrEchoed", "verified",
  "targetCheck", "suffixCheck", "reportShape", "lifecycleCheck", "walkCapture", "bodyCapture", "registryUnmutated", "headerMapCheck", "formClass",
] as const;

export function makeRow(prefix: string, origin: Omit<CaseOrigin, "test">) {
  return function buildRow(line: number, name: string, test: string, entry: CaseEntry, input: unknown, hidden: HiddenSpec[], extra: Extra = {}): RedactionCase {
    const id = `${prefix}/${String(line).padStart(4, "0")}-${name}`;
    const context: CaseContext = {
      ...(extra.register ? { knownSecrets: extra.register } : {}),
      options: { provenance: false, ...extra.options },
    };
    const checks: string[] = CHECK_KEYS.filter((key) => extra.options?.[key] !== undefined);
    if (entry === "apifn.sourceCheck") checks.push("sourceCheck");
    if (extra.verify) {
      postChecks.set(id, extra.verify);
      if (!checks.includes("verified")) checks.push("verified");
    }
    if (extra.work) {
      workInputs.set(id, {
        sizes: extra.work, at: extra.workAt ?? (input as Work["at"]), only: extra.times,
        publicRedactor: extra.workPublic,
        mode: extra.workMode, plain: extra.workPlain, reference: extra.workReference, minBaseMs: extra.workMinBaseMs, maxRatio: extra.workMaxRatio,
      });
      checks.push("linear");
    }
    const [small] = extra.work && !extra.workAt ? extra.work : [];
    const expect = checks.length || extra.expectOverrides
      ? { ...Object.fromEntries(checks.map((key) => [key, true])), ...extra.expectOverrides }
      : undefined;
    return {
      id, origin: { ...origin, test }, status: "intended", product: "apifn",
      entry, context, input: small === undefined ? input : { build: () => (input as Work["at"])(small) }, hidden, safe: extra.safe ?? [],
      ...(expect ? { expect } : {}),
    };
  };
}

export const row = makeRow("apifn/families", ORIGIN);

export const word = (...parts: string[]): string => parts.join("-");
export const val = (...parts: string[]): string => fake("test-", parts.join("-"), "-value");
export const product = <A, B>(a: readonly A[], b: readonly B[]): Array<[A, B]> => a.flatMap((x) => b.map((y): [A, B] => [x, y]));
export const replaceFirst = (text: string, from: string, to: string): string => {
  const at = text.indexOf(from);
  return at < 0 ? text : text.slice(0, at) + to + text.slice(at + from.length);
};
export const encode = encodeURIComponent;
export const ACCESS = ["access", "token"].join("_");
export const SECRET = ["client", "secret"].join("_");
export const AUTH = ["author", "ization"].join("");
export const JSON_TYPE = { "content-type": "application/json" };
export const FORM = "application/x-www-form-urlencoded";
/** A keyed path segment head, built at runtime so the file commits no credential assignment. */
export const KEYED = fake("tok", "en=");
export const H = "https://h.example.test";
export const GET = `${H}/`;

/** A URL at each report position, as an exchange to collect and then scrub, with a later echo of `value`. */
export type Exchange = {
  url?: string;
  name?: string;
  path?: string;
  method?: unknown;
  status?: unknown;
  duration?: unknown;
  error?: string;
  assertions?: unknown[];
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  diagnostics?: unknown[];
  named?: Array<Record<string, unknown>>;
  reportMeta?: Record<string, unknown>;
  results?: unknown;
  events?: Array<Record<string, unknown>>;
  scrubUrl?: { ref: string; base: string };
  siblingError?: string;
  echo?: string;
  secondEcho?: string;
  emit?: string;
  emitValue?: unknown;
  jsonBodyReplay?: { side: "request" | "response"; build: () => unknown };
  controls?: Exchange[];
  prepare?: (registry: { collectRequest: (r: Record<string, unknown>) => void; collectResponse: (r: Record<string, unknown>) => void }) => Partial<Exchange>;
  verify?: () => boolean;
};
export const echoOf = (value: string): string => `echo ${value}`;
export const request = (url: string, more: Record<string, unknown> = {}): Exchange => ({ request: { url, headers: {}, ...more } });
export const response = (more: Record<string, unknown>, url = GET): Exchange => ({ request: { url, headers: {} }, response: { headers: {}, body: "", ...more } });
export const post = (body: unknown, url = `${H}/t`): Exchange => ({ request: { url, headers: JSON_TYPE, body } });
export type Position = (url: string) => Exchange;
export const REQUEST_URL: Position = (url) => request(url);
export const RESULT_URL: Position = (url) => ({ url });
export const LOCATION: Position = (url) => response({ headers: { location: url } });
export const HOP_LOCATION: Position = (url) => response({ redirects: [{ status: 302, url: `${H}/a`, location: url }] });
export const HOP_URL: Position = (url) => response({ redirects: [{ status: 302, url, location: "/next" }] });
export const FOUR = [REQUEST_URL, RESULT_URL, LOCATION, HOP_LOCATION];
export const collected = (value: string, exchanges: Exchange[]): Exchange[] => exchanges.map((exchange) => ({ ...exchange, echo: echoOf(value) }));
/** Exchanges whose registry then scrubs an echo of `value`; the source collects into a bare registry. */
export const captured = (line: number, name: string, test: string, value: string, exchanges: Exchange[], extra: Extra & { hidden?: string[] } = {}) =>
  row(line, name, test, "apifn.collectThenScrub", collected(value, exchanges), extra.hidden ?? [value],
    { ...extra, options: { echoed: all(exchanges, `echo ${MARK}`), ...extra.options } });
/** The same where the source runs the exchange through its `engineReport` helper, whose withholding rule then applies. */
export const report: typeof captured = (line, name, test, value, exchanges, extra = {}) =>
  captured(line, name, test, value, exchanges, { ...extra, options: { report: true, ...extra.options } });

// Blocks at lines 101 to 355: XML elements, shared JSON objects, nested hosts, written numbers, round 2.
function opening(): RedactionCase[] {
  const xml = val("xml");
  const own = val("xml", "own");
  const json = val("json", "alias", "0001");
  const segment = val("path", "seg");
  const host = `${val("host")}.example`;
  const SEGMENT = segment.toUpperCase();
  const HOST = host.toUpperCase();
  const written = ["123456", "e1"].join("");
  const leaf = ["test", "auth", "value"].join("!");
  const label = word("test", "crédential", "value");
  const R = val("redaction");
  const two = val("round", "two", "0002");
  const element = (inner: string) => `<root><password>${inner}</password><note>kept diagnostics</note></root>`;
  const nested = [
    `https://api.example.test/cb/next=${encode(`https://idp.example.test/x?${ACCESS}=${two}`)}`,
    `https://api.example.test/cb;next=https:/idp.example.test/x%3F${ACCESS}%3D${two}/more`,
  ];
  const kept = `https://api.example.test/cb/next=${encode("https://idp.example.test/x/y")}/z`;
  const grant = `{"grant_type":"authorization_code","code":"${two}","grant_type":"client_credentials"}`;
  const number = 99887766;
  const manyHops = (n: number): Exchange[] => [response({ redirects: Array.from({ length: n }, () => ({ status: 302, location: "#f" })) }, `${H}/${"a".repeat(n * 5)}`)];
  return [
    row(101, "xml-own-close", "XML credential elements: masks through the element's own close and keeps the text after it", "apifn.redactText", [
      element(`${xml}<password/>${xml}`), element(`${xml}<password />${xml}`), element(`${xml}<x hint="</password>">${xml}</x>`),
      element(`${xml}<!-- </password> -->${xml}`), element(`${xml}<![CDATA[</password>]]>${xml}`),
    ], [xml], { options: { keeps: Array(5).fill("<note>kept diagnostics</note></root>") } }),
    row(113, "xml-fail-closed", "XML credential elements: fails closed, masking the rest of the text", "apifn.redactText", [
      `<password>${xml}<x hint="</password> ${xml} tail`, `<password>${xml}</password a="1">${xml}</password> tail`, `<password>${xml}<!-- </password> ${xml} tail`,
    ], [xml, "tail"]),
    report(127, "shared-json-alias", "shared JSON objects: captures a leaf a configured name aliases with an unconfigured code", json,
      [["app#code", "code"], ["code", "app#code"]].map((order): Exchange => {
        const shared = { inner: json };
        return {
          request: { url: `${H}/x`, headers: JSON_TYPE, body: Object.fromEntries(order.map((key) => [key, shared])) },
          response: { headers: {}, body: echoOf(json) }, diagnostics: [[{ name: "echo", actual: json, expected: "x", error: `expected x, got ${json}` }]],
        };
      }), { options: { redactHeaders: ["code"] } }),
    row(155, "host-like-segment-kept", "nested URL hosts in a path: keeps a case-sensitive segment no parser reads as a host", "apifn.redactUrl",
      [`https://h.example.test/files/x:/${SEGMENT}/v`, `https://h.example.test/files/next=x:/${SEGMENT}/v`], [], { register: [segment, host], options: { unchanged: true }, safe: [SEGMENT] }),
    row(155, "host-like-segment-kept-relative", "nested URL hosts in a path: keeps a case-sensitive segment no parser reads as a host", "apifn.redactUrl",
      `../x:/${SEGMENT}/v?a=1`, [], { register: [segment, host], options: { base: `${H}/a/b/c`, unchanged: true }, safe: [SEGMENT] }),
    row(164, "nested-host", "nested URL hosts in a path: masks a known host the parser reads from a nested URL, without case", "apifn.redactUrl", [
      `${H}/a;next=https://${HOST}/x`, `${H}/a;next=https:/${HOST}:8443/x`, `${H}/a/next=https:///${HOST}/x`, `${H}/a/next=HTTPS://${replaceFirst(HOST, "T", "%54")}/x`,
    ], [HOST], { register: [segment, host], options: { expected: [
      `${H}/a;next=https://${MARK}/x`, `${H}/a;next=https:/${MARK}:8443/x`, `${H}/a/next=https:///${MARK}/x`, `${H}/a/next=HTTPS://${MARK}/x`,
    ] } }),
    row(177, "xml-real-close", "XML own start tag and instructions: masks through the real close and keeps the text after it", "apifn.redactText",
      [`<password hint="a> </password> b">${own}</password> safe text`, `<password>${own}<?pi </password> ?>${own}</password> safe text`], [own],
      { options: { stable: true, keeps: Array(2).fill("</password> safe text") } }),
    row(187, "xml-open-constructs", "XML own start tag and instructions: fails closed, masking the rest of the text", "apifn.redactText", [
      `<password hint="a> </password> ${own}</password> tail`, `<password>${own}<?pi </password> ${own} tail`, `<password>${own}<!x </password> >${own}</password> tail`,
    ], [own, "tail"]),
    row(202, "written-number", "written numbers and masked containers: records the written spelling of a masked number", "apifn.collectThenScrub",
      [`{"name":"${ACCESS}","value":${written}}`, `["${ACCESS}",${written}]`, `{"${ACCESS}":${written}}`]
        .map((body): Exchange => ({ response: { body }, echo: `got ${written} and 1234560` })), [written, "1234560"],
      { options: { echoed: Array(3).fill(`got ${MARK} and ${MARK}`) } }),
    row(212, "container-leaves", "written numbers and masked containers: records every text leaf of a strong credential container", "apifn.collectThenScrub",
      { response: { body: JSON.stringify({ [ACCESS]: { value: leaf, type: "testplainword", note: "description" } }) }, echo: `echo ${leaf} a testplainword description` },
      [leaf, "testplainword", "description"], { options: { echoed: [`echo ${MARK} a ${MARK} ${MARK}`] } }),
    row(220, "long-inherited-name", "written numbers and masked containers: classifies a long inherited credential name once", "apifn.collectThenScrub",
      (n: number): Exchange => ({ response: { body: JSON.stringify({ [`${"x".repeat(n)}_${ACCESS}`]: Array.from({ length: n }, () => "abcd1234") }) }, echo: "echo abcd1234" }),
      ["abcd1234"], { work: [1000, 8000], times: "response" }),
    row(243, "host-label", "registered host labels: never emits the label or its Punycode form", "apifn.redactUrl", [
      `https://${label}.example.test/x`, `https://${label}.example.test/x?${ACCESS}=abcd1234`,
      `https://${label.toUpperCase()}.example.test/x?${ACCESS}=abcd1234`, `https://${encode(label)}.example.test/x?${ACCESS}=abcd1234`,
    ], [label, "abcd1234"], { register: [label], options: { keeps: Array(4).fill("/x"), absent: ["cr\u00e9dential", "credential", "cr%C3%A9dential", "xn--"] } }),
    row(258, "base-keyword-extent", "free-text base parity: masks a base keyword value as far as the base did", "apifn.redactText", [
      `label token=${R}&page=2`, `token=${R} healthy`, `x;token=${R}/rest== tail`, `token=${MARK}/${R}#top`, `see ${H}/cb?${ACCESS}=${R}#top now`,
    ], [R], { options: { stable: true, expected: [
      `label token=${MARK}&page=2`, `token=${MARK} healthy`, `x;token=${MARK} tail`, `token=${MARK}`, `see ${H}/cb?${ACCESS}=${MARK} now`,
    ] } }),
    row(270, "auth-scheme-extent", "free-text base parity: keeps the fail-closed extent for an auth scheme before its credential", "apifn.redactText",
      `${AUTH}=Bearer ${R} rest`, [R]),
    row(276, "interleaved-add-scrub", "registry work: does not rebuild every value on each add", "apifn.registry", (n: number) => ({
      add: Array.from({ length: n }, (_, i) => val("interleaved", String(i).padStart(6, "0"))), interleave: "a short report line",
      texts: [val("interleaved", "000000")],
    }), [val("interleaved", "000000")], { work: [1000, 8000] }),
    report(301, "nested-url-echo", "round 2: reads a keyed or matrix value as a nested URL and masks its echo", two,
      nested.map((url) => request(url)), { safe: ["/cb/next=https%3A%2F%2Fidp.example.test%2Fx%3F", "/cb;next="] }),
    row(310, "keyed-url-kept", "round 2: keeps a keyed path segment holding a URL with nothing to mask", "apifn.collectThenScrub",
      { ...request(kept), url: kept, diagnostics: [`failed ${two}`] }, [],
      { options: { shown: ["request.url"], expected: [kept] }, safe: [kept] }),
    report(315, "url-syntax-unregistered", "round 2: never registers URL syntax while collecting diagnostics", two, [{
      url: `${H}/${KEYED}https://u:${two}@o.example.test/cb`, response: { headers: {}, body: echoOf(two) }, diagnostics: [[{ actual: two }]],
    }], { options: { shown: ["url"], expected: [`${H}/${KEYED}${MARK}//${MARK}/${MARK}`] } }),
    report(322, "dropped-grant", "round 2: captures a code when any grant_type member makes the body an exchange", two,
      [{ request: { url: "https://idp.example.test/token", headers: JSON_TYPE, body: grant }, response: { headers: {}, body: `invalid code ${two}` }, diagnostics: [`bad ${two}`] }]),
    row(328, "number-leaf", "round 2: captures a number leaf inside a masked credential container", "apifn.collectThenScrub",
      { ...post(JSON.stringify({ [SECRET]: [val("x!y"), number] })), diagnostics: [`got ${number}`], echo: `echo ${number}` }, [String(number)]),
    report(335, "pairs-after-malformed", "round 2: reads the readable pairs after a malformed one", two,
      [{ request: { url: GET, headers: {} }, response: { headers: [[], [AUTH, `Bearer ${two}`]], body: "" } }]),
    row(343, "fragment-hops-work", "round 2: resolves fragment-only hops without a URL in linear work", "apifn.collectThenScrub", manyHops, ["h.example.test"], { work: [2000, 16_000], options: { report: true, withheld: ["request.url"] } }),
  ];
}

// Rounds 3 to 6.
function captureRounds(): RedactionCase[] {
  const three = val("round", "three", "0003");
  const four = val("round", "four", "0004");
  const five = val("round", "five", "0005");
  const six = val("round", "six", "0006");
  const api = "https://api.example.test";
  const build = (paths: readonly string[], positions: readonly Position[]) => product(paths, positions).map(([path, position]) => position(`${api}${path}`));
  const nestedUrl = `https://safe.example.test/x?${ACCESS}=${three}`;
  const spanning = `https:/safe.example.test/x%3F${ACCESS}%3D${three}`;
  const threeForms = [
    `/cb/next=${encode(nestedUrl)}`, `/cb/next=${spanning}`, `/cb/next=${spanning}/more`, `/cb;next=${encode(nestedUrl)}`, `/cb;next=${spanning}`,
    `/cb;next=https://safe.example.test/x%3F${ACCESS}%3D${three}`,
  ];
  const threePositions = [REQUEST_URL, RESULT_URL, HOP_URL, LOCATION];
  const threeShown = ["request.url", "url", "response.redirects.0.url", "response.headers.location"];
  const spanningKept = `${api}/cb/next=https:/safe.example.test/x/y`;
  const run = (segment: string, n: number): Exchange[] => {
    const url = `${api}/${Array.from({ length: n }, () => segment).join("/")}`;
    return [{ url, request: { url, headers: {} }, diagnostics: [`failed ${url}`] }];
  };
  const G = "authorization_code";
  const exchange = (body: unknown): Exchange => ({ request: { url: "https://idp.example.test/token", headers: JSON_TYPE, body } });
  const exchangeBodies = [
    `{"grant_type":"${G}","code":"${three}"}`, `[["grant_type","${G}"],["code","${three}"]]`,
    `[{"name":"grant_type","value":"${G}"},{"name":"code","value":"${three}"}]`, `{"params":{"grant_type":"${G}","code":"${three}"}}`,
    `{"grant_type":"${G}","code":"${three}","grant_type":"client_credentials"}`,
  ];
  const digits = "99887766";
  const relativeHops = [
    [{ status: 302, location: "http://h2.example.test/b" }, { status: 302, url: "http://h2.example.test/b", location: "/c" }],
    [{ status: 302, location: "http://h2.example.test/b" }],
    [{ status: 302, location: "/b" }],
  ];
  const schemes = ["htt%09ps:", "https%09:", "%09https:", "ht%0Atps:", "https%0D:", "%20https:"];
  const schemePaths = schemes.flatMap((scheme) => [`/cb/next=${scheme}/`, `/cb;next=${scheme}/`, `/cb/next=${scheme}//`, `/cb;next=${scheme}//`]
    .map((head) => `${head}safe.example.test/x%3F${ACCESS}%3D${four}`));
  const C = val("plain", "code");
  const pairBodies = [
    `[{"name":"grant_type","value":"${G}","value":"client_credentials"},{"name":"code","value":"${C}"}]`,
    `[{"name":"grant_type","value":"client_credentials","value":"${G}"},{"name":"code","value":"${C}"}]`,
    `[{"name":"grant_type","name":"kind","value":"${G}"},{"name":"code","value":"${C}"}]`,
    `{"params":[{"name":"grant_type","value":"${G}","value":"x"},{"name":"code","value":"${C}"}]}`,
  ];
  const wide = (): unknown[] => [{ [ACCESS]: four }, ...Array.from({ length: 200_000 }, () => 0)];
  const unknownBase = [`/cb?${ACCESS}=${four}`, `cb;${ACCESS}=${four}`, `/cb/${ACCESS}=${four}`, `?${ACCESS}=${four}`, `http:/${ACCESS}=${four}`];
  const hops = unknownBase.flatMap((location) => [[{ status: 302, location }], [{ status: 302, url: `${H}/a`, location: "/x" }, { status: 302, location }]]);
  const outer = [
    `/cb/next=//safe.example.test/x%3F${ACCESS}%3D${five}`, `/cb;next=//safe.example.test/x%3F${ACCESS}%3D${five}`,
    `/cb/next=%09//safe.example.test/x%3F${ACCESS}%3D${five}`,
  ];
  const cutScheme = [`/cb/next=https:;session=${five}/safe.example.test/x%3F${ACCESS}%3D${val("inner")}`, `/cb/next=https:;session=${five}//safe.example.test/x`];
  const alias = val("alias", "code");
  const aliasBodies = [
    [{ name: "other", [fake("k", "ey")]: "grant_type", value: G }, { name: "code", value: alias }],
    [{ name: "grant_type", value: "client_credentials", content: G }, { name: "code", value: alias }],
    { params: [{ field: "grant_type", val: "x", values: G }, { name: "code", value: alias }] },
  ];
  const headerBase = product(["referer", "location", "content-location"], [["http://example.test/a/b", "http"], ["https://example.test/a/b", "https"], [undefined, "http"], [undefined, "https"]] as const)
    .map(([header, [url, scheme]]): Exchange => ({ url, request: { headers: { [header]: `${scheme}:/${ACCESS}=${five}` } } }));
  const code = val("exchange", "code");
  const grants: string[] = [
    JSON.stringify({ grant_type: G }),
    ...["name", "key", "header", "field", "param", "parameter"].flatMap((name) => ["value", "values", "val", "content"].map((value) => JSON.stringify({ [name]: "grant_type", [value]: G }))),
    JSON.stringify(["grant_type", G]), JSON.stringify(["grant_type", G, "x"]), JSON.stringify({ name: "grant_type", values: [G] }),
    JSON.stringify({ grant_type: [G] }), JSON.stringify({ grant_type: { value: G } }),
  ];
  const dropped = [`{"grant_type":"${G}","grant_type":"client_credentials"}`, `{"name":"grant_type","value":"${G}","value":"client_credentials"}`];
  const carriers: unknown[] = [{ code }, { name: "code", value: code }, ["code", code]];
  const exchangeText = product([...grants, ...dropped], carriers).map(([grant, carrier]) => `[${grant},${JSON.stringify(carrier)}]`);
  const exchangeParsed = product([...grants, "tuple with a property"], carriers).map(([grant, carrier]) =>
    [grant === "tuple with a property" ? Object.assign(["grant_type", G], { note: "x" }) : JSON.parse(grant) as unknown, carrier]);
  const generic = val("generic");
  const sixShapes = [
    `/cb/next=/%2Fsafe.example.test%2Fx%3F${ACCESS}%3D${six}`, `/cb/next=%2F/safe.example.test/x%3F${ACCESS}%3D${six}`,
    `/cb;next=/%2Fsafe.example.test%2Fx%3F${ACCESS}%3D${six}`, `/cb/next=%5C/safe.example.test/x%3F${ACCESS}%3D${six}`,
    `/cb/next=/%5Csafe.example.test/x%3F${ACCESS}%3D${six}`, `/cb;next=https:;session=x//safe.example.test/x%3F${ACCESS}%3D${six}`,
    `/cb;next=htt%09ps:;y=1//safe.example.test/x%3F${ACCESS}%3D${six}`,
  ];
  const P = val("xml", "password");
  const past = (attribute: string) => `<password ${attribute}>${six}</password> tail`;
  return [
    report(386, "nested-url", "round 3: keyed head and matrix values are masked, captured and keep their safe parts", three, build(threeForms, threePositions), { safe: ["safe.example.test"], options: { shown: product(threeForms, threeShown).map(([, field]) => field), keeps: Array(threeForms.length * 4).fill("safe.example.test") } }),
    row(393, "spanning-url-kept", "round 3: keeps a spanning URL with nothing to mask as written", "apifn.collectThenScrub",
      threePositions.map((position) => position(spanningKept)), [], { safe: [spanningKept], options: { shown: threeShown, expected: Array(4).fill(spanningKept) } }),
    row(398, "non-special-path-kept", "round 3: keeps a non-special scheme's path, cuts a spanning userinfo URL whole", "apifn.redactUrl", [
      `${H}/a;next=custom:/users@example.test/profile`, `${H}/a;next=https://u%2F${three}%40o.example.test/x`, `${H}/a;next=//u:${three}@o.example.test/x`,
    ], [three], { options: { expected: [`${H}/a;next=custom:/users@example.test/profile`, `${H}/a;next=${MARK}//${MARK}/${MARK}`, `${H}/a;next=//o.example.test/x`] } }),
    report(398, "userinfo-password-captured", "round 3: captures the password of a userinfo the parser reads", three, [REQUEST_URL(`${H}/a;next=//u:${three}@o.example.test/x`)]),
    row(409, "segment-run-work", "round 3: reads a run of scheme segments in linear work", "apifn.collectThenScrub",
      (n: number) => [...run("a;x=https:", n), ...run("next=https%3A", n)], [], { work: [250, 2000], safe: ["a;x=https:", "next=https%3A"] }),
    report(438, "code-exchange-forms", "round 3: a code exchange in every pair form the walker reads", three,
      [...exchangeBodies.map(exchange), ...exchangeBodies.slice(0, 4).map((body) => exchange(JSON.parse(body)))]),
    row(448, "number-and-bigint-leaf", "round 3: captures a number or bigint leaf inside a masked container in every diagnostic position", "apifn.collectThenScrub",
      product([Number(digits), BigInt(digits)], ["expected", "actual"]).map(([leaf, place]): Exchange => ({ diagnostics: [[{ passed: false, [place]: { [SECRET]: [leaf] } }]], echo: echoOf(digits) })),
      [digits]),
    report(463, "relative-hop-base", "round 3: a URL header after a hop without its URL is captured", three,
      relativeHops.map((redirects) => ({ ...response({ headers: { location: `http:/${ACCESS}=${three}` }, redirects }), siblingError: echoOf(three) })),
      { options: { complete: true, withheld: ["response.headers.location", "sibling.error"] } }),
    report(494, "scheme-as-parsed", "round 4: a path's scheme test reads the value as the URL parser does", four,
      build(schemePaths, [REQUEST_URL, LOCATION]), { safe: ["safe.example.test"], options: { keeps: Array(schemePaths.length * 2).fill("safe.example.test") } }),
    report(510, "duplicate-pair-members", "round 4: a duplicate member in a grant pair makes the body an exchange", C, pairBodies.map(exchange)),
    report(522, "wide-container", "round 4: captures a credential in a container wider than any argument list", four,
      [JSON.stringify(wide()), wide(), { items: wide() }].map((body) => post(body))),
    report(538, "unknown-hop-base", "round 4: a hop Location with an unknown base is collected", four,
      hops.map((redirects) => ({ ...response({ redirects }), siblingError: echoOf(four) })),
      { options: { complete: true, withheld: ["sibling.error"] } }),
    report(569, "outer-and-nested", "round 5: the outer path reader and the nested reading both apply", five, build([...outer, ...cutScheme], FOUR), { safe: ["safe.example.test"], options: { keeps: product([...outer.map(() => "safe.example.test"), ...cutScheme.map(() => "")], FOUR).map(([kept]) => kept) } }),
    row(576, "outer-matrix-no-registry", "round 5: masks an outer matrix credential with no registry", "apifn.redactUrl",
      [`${api}/cb/next=https:;session=${five}/safe.example.test/x`, `${api}/cb/next=//safe.example.test/x;session=${five}`], [five]),
    row(580, "scheme-relative-kept", "round 5: keeps a scheme-relative value with nothing to mask", "apifn.redactUrl",
      [`${api}/cb/next=//safe.example.test/x`, `${api}/cb;next=//safe.example.test/x`], [], { options: { unchanged: true }, safe: ["/x"] }),
    report(595, "name-value-aliases", "round 5: every name alias with every value alias makes the body an exchange", alias,
      aliasBodies.flatMap((body) => [exchange(JSON.stringify(body)), exchange(body)])),
    report(609, "request-header-base", "round 5: collect and emit resolve a request header against the same base", five, headerBase),
    report(651, "grant-by-value", "round 6: the capturing traversal decides the exchange by value", code,
      [...exchangeText, ...exchangeParsed].map((body) => ({ request: { url: "https://idp.example.test/token", headers: {}, body } }))),
    report(657, "form-grant-by-value", "round 6: decides a form body by any value", code,
      [{ request: { url: "https://idp.example.test/token", headers: { "content-type": FORM }, body: `scope=x&type=${G}&code=${code}` } }]),
    row(668, "no-exchange-unregistered", "round 6: never registers a code outside a code exchange", "apifn.collectThenScrub", [
      { request: { url: "https://idp.example.test/token", headers: {}, body: { code: generic } }, echo: echoOf(generic) },
      { request: { url: "https://idp.example.test/token", headers: {}, body: { grant_type: "client_credentials", code: generic } }, echo: echoOf(generic) },
      response({ body: JSON.stringify({ grant_type: G, code: generic }) }),
    ].map((one): Exchange => ({ ...one, echo: echoOf(generic) })), [], { safe: [echoOf(generic)], options: { keeps: Array(3).fill(echoOf(generic)) } }),
    report(698, "segment-joined-url", "round 6: a nested URL as the parser reads the value with its segments", six, build(sixShapes, FOUR)),
    row(704, "segment-joined-kept", "round 6: keeps a joined value with nothing to mask", "apifn.redactUrl",
      ["/cb/next=/%2Fsafe.example.test/x", "/cb/next=%5C/safe.example.test/x", "/cb;next=https:;y=1/safe.example.test/x"].map((path) => `${api}${path}`), [],
      { options: { unchanged: true }, safe: ["safe.example.test/x"] }),
    row(708, "matrix-run-work", "round 6: reads a run of matrix segments in linear work", "apifn.collectThenScrub",
      (n: number) => [...run("a;x=https:;y=1", n), ...run("next=/%2Fh", n), ...run("a;x=;x=;x=", n)], [], { work: [250, 2000], safe: ["a;x=https:;y=1"] }),
    report(726, "cookie-pieces", "round 6: a cookie with a 140k-piece quoted value still captures the pair after it", six,
      ["cookie", "set-cookie"].map((header) => request(GET, { headers: { [header]: `a="${Array(140_000).fill("a").join("\\\\")}"; sid=${six}` } }))),
    row(741, "start-tag-past-window", "round 6: a start tag past the window fails closed", "apifn.redactText", [
      past(`a="${"x".repeat(300)}"`), past(`a='${"x".repeat(300)}'`), `<password hint="</password>">${P}</password> safe tail`, `<password>${P}</password> safe tail`,
    ], [six, P], { options: { stable: true, keeps: ["</password> tail", "</password> tail", "</password> safe tail", "</password> safe tail"] } }),
    row(741, "start-tag-past-element-window", "round 6: a start tag past the window fails closed", "apifn.redactText", past(`a="${"x".repeat(700)}"`), [six], { options: { stable: true } }),
    row(755, "marked-base-value", "round 6: a marked base value ends where the base pattern ends", "apifn.redactText",
      [`token=${MARK}${six}&page=2 tail`, `x;token=${MARK}/${six}#top&page=1 tail`, `token=${MARK}${six} tail`], [six],
      { options: { expected: [`token=${MARK}&page=2 tail`, `x;token=${MARK}&page=1 tail`, `token=${MARK} tail`] } }),
  ];
}

/** Percent-decodes as the WHATWG URL parser does, for a value registered at runtime. */
const decodeLoose = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))));
export const urlOf = (path: string): string => `${H}${path}`;
export const location = (value: string) => ({ location: value });
/** A pattern for an output ending in `text`; "" asks nothing. */
export const endsWith = (text: string): string => (text ? `${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$` : "");
/** Rows that each must hold `value` in their output. */
export const all = <T>(rows: readonly unknown[], value: T): T[] => rows.map(() => value);
export const HOP = "https://example.test/a/b/c";

// Rounds 7 to 9.
function middleRounds(): RedactionCase[] {
  const seven = val("round", "seven", "0007");
  const eight = val("round", "eight", "0008");
  const nine = val("round", "nine", "0009");
  const dup = (value: string) => `{"k":"${value}","k":"safe"}`;
  const owners: Array<(inner: string) => string> = [
    (inner) => `{"${ACCESS}":${inner}}`, (inner) => `{"name":"${ACCESS}","value":${inner}}`, (inner) => `{"value":${inner},"name":"${ACCESS}"}`,
    (inner) => `["${ACCESS}",${inner}]`, (inner) => `{"params":[{"name":"x","value":"y"},{"name":"${ACCESS}","value":${inner}}]}`,
  ];
  const deep = (inner: string) => `{"a":[1,${inner}]}`;
  const segmentShapes = [
    `/x;next=%2F;mode=1/safe.example.test/x%3F${ACCESS}%3D${seven}`, `/x;a=1;next=x/safe.example.test/x%3F${ACCESS}%3D${seven}`,
    `/k=1;next=x/safe.example.test/x%3Fq%3D1%26${ACCESS}%3D${seven}`, `/a/b%3F${ACCESS}%3D${seven}`, `/a/b%23${ACCESS}%3D${seven}`,
  ];
  const bareResult: Position = (url) => ({ url });
  const slashHop: Position = (url) => response({ redirects: [{ status: 302, url: GET, location: url }] });
  const positions = [REQUEST_URL, bareResult, LOCATION, slashHop];
  const S = ["test", "seven", "path", "value"].join("/");
  const locations = [
    `/%2Fother.example.test/${S}`, `/a%2Fb/${S}`, `/a%5Cb/${S}`, `/%2F%2Fother.example.test/x/${S}`, `/a%20b/${S}/tail%2F`,
    `/a/${S.replace("seven", "s%65ven")}/tail`,
  ];
  const masked = S.split("/").map(() => MARK).join("/");
  const spaced = product(["\t", "\n", "\r", " "], ["", 'hint="public"', `a="${"x".repeat(300)}"`]).map(([space, attribute]) => `<password${space}${attribute}>\n${seven}\n</password> tail`);
  const chars = ["\\", "(", "{", "[", "<", '"', "'"];
  const ones = (k: number) => "1".repeat(k);
  const run68 = `${ones(68)} `.repeat(Math.ceil(25_000 / 69));
  const long68 = `${ones(68)} `.repeat(Math.ceil(400_000 / 69));
  const onesValues = Array.from({ length: 65 }, (_, i) => ones(i + 4));
  const matrix = [
    `/x;next=%2F;mode=1/u:${eight}@other.example.test/t`, `/x;a=1;next=%2F/u:${eight}@other.example.test/t`,
    `/x;next=%2F;mode=1/safe.example.test/x%3F${ACCESS}%3D${eight}`, `/x;a=1;next=%2F/safe.example.test/x%3F${ACCESS}%3D${eight}`,
    `/x;next=%2F;mode=1/safe.example.test/x%23${ACCESS}%3D${eight}`, `/x;a=1;next=%2F/safe.example.test/x%23${ACCESS}%3D${eight}`,
  ];
  const schemeRun = (n: number) => urlOf(`/x${Array.from({ length: n }, (_, i) => `;a=s${i}:`).join("")}/u:p@other.example.test/t`);
  const prefixes = ["", "ns:", `${"p".repeat(70)}:`, "é:"];
  const tagged = prefixes.flatMap((p) => [" ", "\t", "\r", "\n"].flatMap((space) => ["", 'hint="a>b"'].map((a) => `<${p}password${space}${a}>\n${eight}\n</${p}password> tail`)));
  const slot = (nest: (inner: string) => string, tail = "") => post(`["${ACCESS}",${nest(dup(eight))}${tail}]`);
  const nestedDuplicates = (n: number) => `{"name":"${ACCESS}","value":${'{"a":'.repeat(n)}{${Array.from({ length: n }, () => '"k":"s"').join(",")}}${"}".repeat(n)}}`;
  const secret = "test secret/value";
  const enc = (text: string) => Array.from(text, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
  const escapes: Array<[string, string]> = [
    [`/a/%41${enc("test secret")}/value/tail`, `/a/%41${MARK}/${MARK}/tail`], [`/a/${enc("test secret")}/valu%65%42/tail`, `/a/${MARK}/${MARK}%42/tail`],
    [`/a/%41te%73t%20secret/value%42`, `/a/%41${MARK}/${MARK}%42`], [`/a/%C3%A9${enc("test secret")}/value`, `/a/%C3%A9${MARK}/${MARK}`],
    [`/a/${enc("test secret")}/value`, `/a/${MARK}/${MARK}`],
  ];
  const host = `${nine}.example`;
  const spellings = [host, host.toUpperCase(), host.replace("round", "RoUnD"), replaceFirst(host.toUpperCase(), "T", "%54")];
  const hostForms: Array<(h: string) => string> = [
    (h) => `/a;next=https://${h}/x`, (h) => `/a;next=//${h}/x`, (h) => `/a;next=%2F;mode=1/${h}/x`, (h) => `/a/next=/%2F${h}/x`,
    (h) => `/a/next=%5C/${h}/x`, (h) => `/a;next=https:;m=1//${h}/x`, (h) => `/a/next=%2F%2F${h}/x`, (h) => `/a;next=%20//${h}/x`,
  ];
  const qualified = ["", "ns:", "token:", "password:", `${"p".repeat(70)}:`, "é:"]
    .flatMap((p) => ["", ' hint="a>b"', "\t"].flatMap((a) => [nine, `\n${nine}\n`].map((content) => `<${p}password${a}>${content}</${p}password> tail`)));
  const sequences = ["%C3%A9", "%E2%82%AC", "%F0%9F%98%80", "%E2%82", "%F0%9F%98", "%E2%82%41", "%C0%AF", "%80", "%e2%82%ac"];
  const written = sequences.map((sequence) => `test-${sequence}-value`);
  const offsets = written.map((value) => `/a%2Fb/${value}/tail%2F`);
  const offsetOut = `/a%2Fb/${MARK}/tail%2F`;
  const matrixPaths = [
    (n: number) => `/x${";a=q".repeat(n)}/${"b".repeat(n)}`, (n: number) => `/x${";a=q".repeat(n)}/${"%62".repeat(n)}`,
    (n: number) => `/x${";a=".repeat(n)}/${"b".repeat(n)}`, (n: number) => `/x${";a=".repeat(n)}${"/".repeat(n)}b`,
  ];
  const matrixRows = (n: number): string[] => matrixPaths.map((path) => urlOf(path(n)));
  const elements: Array<[string, string]> = [["<password>", "</password>"], ["<password a='1'>", "</password>"], ["<ns:password>", "</ns:password>"]];
  return [
    report(785, "dropped-duplicate-owner", "round 7: a dropped duplicate keeps the owner the walker gives the kept member", seven,
      product(owners, [(inner: string) => inner, deep]).map(([wrap, nest]) => post(wrap(nest(dup(seven)))))),
    row(791, "dropped-duplicate-guard", "round 7: a pair or tuple naming no credential registers nothing", "apifn.collectThenScrub",
      [`{"name":"note","value":${dup(seven)}}`, `["note",${dup(seven)}]`].map((body): Exchange => ({ ...post(body), echo: echoOf(seven) })), [],
      { safe: [echoOf(seven)], options: { keeps: Array(2).fill(echoOf(seven)) } }),
    report(816, "decoded-segments", "round 7: every segment's decoded text is read on its own", seven,
      product(segmentShapes, positions).map(([path, position]) => position(urlOf(path)))),
    row(822, "encoded-question-kept", "round 7: an encoded ? with no parameter stays as written", "apifn.redactUrl", urlOf("/a/what%3F/b"), [], { options: { unchanged: true }, safe: ["what%3F"] }),
    row(838, "location-segments", "round 7: only masked spans change, so a Location names the same target", "apifn.redactHeaders", locations.map(location),
      ["seven", "s%65ven"], { register: [S], options: { base: "https://example.test/", expected: locations.map((one) => JSON.stringify(location(one.replace(S.replace("seven", "s%65ven"), masked).replace(S, masked)))) } }),
    row(855, "xml-whitespace-start", "round 7: any XML whitespace after the name starts a tag", "apifn.redactText", spaced, [seven], { options: { stable: true } }),
    row(860, "tab-pair", "round 7: a tab-separated pair still masks its value", "apifn.redactText", `password\t${seven} tail`, [seven]),
    row(866, "marker-then-character", "round 7: a marked value ends where the base pattern ends, whatever follows the marker", "apifn.redactText",
      chars.map((c) => `token=${MARK}${c}${seven}&x=2 rest`), [seven], { options: { expected: all(chars, `token=${MARK}&x=2 rest`) } }),
    row(876, "registry-linear-runs", "round 7: a scrub is linear for any registry and never throws", "apifn.registry",
      { add: onesValues, texts: [ones(25_000), run68] }, [], { safe: [ones(25_000)], options: { expected: [ones(25_000), `${MARK} `.repeat(run68.length / 69)] } }),
    // The source asks only that these two do not throw.
    row(876, "registry-long-runs", "round 7: a scrub is linear for any registry and never throws", "apifn.registry",
      { add: onesValues, texts: [ones(400_000), long68] }, [], { safe: [ones(400_000)] }),
    row(876, "registry-linear-runs-text", "round 7: a scrub is linear for any registry and never throws", "apifn.redactText", [ones(25_000), run68], [], { register: onesValues, safe: [ones(68)] }),
    report(914, "matrix-values", "round 8: every matrix value, not only the last, gets the spanning readings", eight,
      product(matrix, positions).map(([path, position]) => position(urlOf(path)))),
    row(919, "matrix-parameter-kept", "round 8: keeps the outer matrix parameter after the nested URL it masks", "apifn.redactUrl", urlOf(matrix[0]), [eight],
      { options: { expected: [urlOf("/x;next=%2F;mode=1/other.example.test/t")] } }),
    row(923, "encoded-slash-kept", "round 8: an encoded slash in an earlier matrix value stays as written and complete", "apifn.collectThenScrub",
      request(urlOf("/x;a=%2F;b=1/safe/path")), [], { safe: [urlOf("/x;a=%2F;b=1/safe/path")], options: { complete: true } }),
    row(928, "scheme-values-work", "round 8: stays linear over a run of distinct scheme values before userinfo", "apifn.redactUrl", schemeRun, [], { work: [2000, 16_000], safe: ["h.example.test"] }),
    row(935, "segment-scan-work", "round 8: the segment parameter test is one linear pass", "apifn.collectThenScrub",
      (n: number) => ["%3F", "%23"].map((unit) => request(urlOf(`/${unit.repeat(n)}`))), [], { work: [8000, 64_000], safe: ["h.example.test"] }),
    row(946, "namespaced-start", "round 8: a start tag is recognized whatever its namespace prefix", "apifn.redactText", tagged, [eight], { options: { stable: true } }),
    captured(960, "tuple-slot", "round 8: a duplicate in slot 1 of a [name, value] pair is registered", eight, [slot((inner) => inner), slot(deep)]),
    row(960, "three-element-slot", "round 8: a duplicate in a three-element array is not registered", "apifn.collectThenScrub",
      [slot((inner) => inner, ",false"), slot(deep, ",false")].map((one): Exchange => ({ ...one, echo: echoOf(eight) })), [], { safe: [echoOf(eight)], options: { keeps: Array(2).fill(echoOf(eight)) } }),
    row(964, "nested-duplicates-work", "round 8: D nested objects with D duplicates under a pair value are read in linear work", "apifn.collectThenScrub",
      (n: number) => post(nestedDuplicates(n)), [], { work: [1000, 8000], times: "request", safe: [`${H}/t`] }),
    row(983, "escape-spans", "round 8: a span maps to exactly the escapes that encode it", "apifn.redactUrl", escapes.map(([path]) => urlOf(path)), [enc("test secret")],
      { register: [secret], options: { expected: escapes.map(([, out]) => urlOf(out)) } }),
    row(1019, "nested-host-case", "round 9: every nested reading compares its host as the explicit https: form does", "apifn.redactUrl",
      product(hostForms, spellings).map(([form, h]) => urlOf(form(h))), [host], { register: [host], options: { absent: [nine, "%54est"], matches: Array(hostForms.length * spellings.length).fill(endsWith("/x")) } }),
    row(1026, "nested-host-port", "round 9: keeps the written port of a scheme-relative host", "apifn.redactUrl", urlOf(`/a/next=//${host.toUpperCase()}:8443/x?q=1`), [host.toUpperCase()],
      { register: [host], options: { expected: [urlOf(`/a/next=//${MARK}:8443/x?q=1`)] } }),
    row(1030, "unknown-host-kept", "round 9: an unknown host stays as written", "apifn.redactUrl", hostForms.map((form) => urlOf(form("safe.example.test"))), [],
      { register: [host], options: { unchanged: true }, safe: ["safe.example.test"] }),
    row(1041, "qualified-start", "round 9: a qualified start tag is a tag whatever its prefix spells", "apifn.redactText", qualified, [nine],
      { options: { stable: true, matches: all(qualified, endsWith("password> tail")) } }),
    row(1067, "offset-map-url", "round 9: the offset map decodes exactly as percentDecode does", "apifn.redactUrl", offsets.map(urlOf), written,
      { options: { registers: written.map((text) => [decodeLoose(text)]), expected: all(offsets, urlOf(offsetOut)) } }),
    row(1067, "offset-map-location", "round 9: the offset map decodes exactly as percentDecode does", "apifn.redactHeaders", offsets.map(location), written,
      { options: { registers: written.map((text) => [decodeLoose(text)]), base: `${H}/a/`, expected: all(offsets, JSON.stringify(location(offsetOut))) } }),
    row(1088, "matrix-read-work", "round 9: a path's matrix values are emitted in linear work", "apifn.redactUrl", matrixRows, [], { work: [2000, 16_000], safe: ["h.example.test"] }),
    row(1088, "matrix-collect-work", "round 9: a path's matrix values are collected in linear work", "apifn.collectThenScrub", (n: number) => matrixRows(n).map((url) => request(url)), [], { work: [2000, 16_000], times: "request", safe: ["h.example.test"] }),
    row(1093, "matrix-among-many", "round 9: a matrix value among many still masks its nested URL's credential", "apifn.redactUrl",
      urlOf(`/x${";a=q".repeat(50)};next=//safe.example.test/x%3F${ACCESS}%3D${nine}`), [nine], { safe: ["safe.example.test"] }),
    row(1107, "adjacent-elements", "round 9: adjacent elements each have their content masked", "apifn.redactText", elements.map(([open, close]) => `${open}${nine}${close}`.repeat(3)), [nine],
      { options: { expected: elements.map(([open, close]) => `${open}${MARK}${close}`.repeat(3)) } }),
    row(1107, "adjacent-elements-work", "round 9: adjacent elements are read in one forward pass", "apifn.redactText", (n: number) => elements.map(([open, close]) => `${open}masked${close}`.repeat(n)), ["masked"], { work: [1000, 8000] }),
  ];
}

// Rounds 10 and 11.
function laterRounds(): RedactionCase[] {
  const ten = val("round", "ten", "0010");
  const member = val("round", "ten", "member");
  const unicode = val("crédential", "ten");
  const punycode = new URL(`https://${unicode}/`).hostname;
  const nestedHost = (h: string, extra: boolean) => `https%3A%2F%2F${h}%2Fy${extra ? `%3F${ACCESS}%3D${member}` : ""}`;
  const tail = (extra: boolean) => (extra ? `?${ACCESS}=${member}` : "");
  const locationForms: Array<(h: string, extra: boolean) => string> = ["///", "/\\/", "\\\\\\", "//"].map((lead) => (h: string, extra: boolean) => `${lead}${h}/x${tail(extra)}`);
  const urlForms: Array<(h: string, extra: boolean) => string> = [
    (h, x) => `/a/${nestedHost(h, x)}`, (h, x) => `/a/b%3Fnext%3D${nestedHost(h, x)}`, (h, x) => `/a/b%23next%3D${nestedHost(h, x)}`,
    (h, x) => `/a/next=https:/safe.example.test/x%3Fnext%3D${nestedHost(h, x)}`, (h, x) => `/a;next=https://safe.example.test/x%3Fnext%3D${nestedHost(h, x)}`,
  ];
  const hosts = [ten, ten.toUpperCase(), ten.replace("round", "RoUnD"), unicode, punycode];
  const hostRows = (forms: typeof urlForms) => forms.flatMap((form) => product(hosts, [false, true]).map(([h, extra]) => form(h, extra)));
  const hostHidden = [ten, unicode, punycode, member];
  const hostBase = "https://h.example.test/a/b/c";
  const safeHost = "safe-host.example.test";

  const unions: Array<[string, string[], string]> = [
    ["prefix", [word("test", "auth"), word("test", "auth", "token")], "test-auth%2Dtoken"],
    ["overlap", [word("test", "left", "mid"), word("mid", "right", "value")], "test-left-mid%2Dright-value"],
    ["nested", [word("test", "inner"), word("pre", "test", "inner", "post")], "pre-test-inner%2Dpost"],
  ];
  const unionUrls = (p: string) => [urlOf(`/a%2Fb/${p}/tail%2F`), urlOf(`/a?q=${p}&r=a%2Fb`), urlOf(`/a#f=${p}&r=a%2Fb`), urlOf(`/x;m=${p};r=a%2Fb/tail`)];
  const unionLocation = (p: string) => location(`../a%2Fb/${p}/tail%2F`);
  const unionForm = (p: string) => `q=${p}&r=a%2Fb`;
  const union = (line: number, name: string, title: string, piece: string, out: string, hidden: string[], extra: Extra): RedactionCase[] => {
    const options = (rows: unknown[], expected: string[], more: Record<string, unknown> = {}) =>
      ({ ...extra, options: { ...more, ...(hidden.length ? { expected } : { unchanged: true }) }, ...(hidden.length ? {} : { safe: [piece] }) });
    const urls = unionUrls(piece);
    return [
      row(line, `${name}-url`, title, "apifn.redactUrl", urls, hidden, options(urls, unionUrls(out))),
      row(line, `${name}-location`, title, "apifn.redactHeaders", unionLocation(piece), hidden, { ...extra, options: { base: hostBase, expected: [JSON.stringify(unionLocation(out))] }, ...(hidden.length ? {} : { safe: [piece] }) }),
      row(line, `${name}-form`, title, "apifn.redactBody", unionForm(piece), hidden, options([], [unionForm(out)], { contentType: FORM })),
    ];
  };

  const containers: Array<(inner: string) => string> = [
    (inner) => `{"${ACCESS}":{"${inner}":"${ten}"}}`, (inner) => `{"name":"${ACCESS}","value":{"${inner}":"${ten}"}}`, (inner) => `["${ACCESS}",{"${inner}":"${ten}"}]`,
  ];
  const paths = product(containers, ["code", "state", "id", "note"]).flatMap(([body, inner]): Exchange[] => [
    { request: { url: `${H}/x`, headers: JSON_TYPE, body: body(inner) } }, { response: { headers: JSON_TYPE, body: body(inner) } },
  ]);
  const names = product(["", `,"name":"label"`], [10, 255, 300, 10_000])
    .map(([rest, length]): Exchange => ({ response: { headers: JSON_TYPE, body: `{"name":"${"x".repeat(length - 6)}_token","value":"${ten}"${rest}}` } }));
  const lengthRows = [1, 64, 300, 10_000].flatMap((length) => ["p".repeat(length), `${"p".repeat(Math.max(0, length - 5))}token`].flatMap((p) =>
    [`test?${ten}`, `test#${ten}`, `//h.example.test/${ten}`, ten].flatMap((content) =>
      ["", ' hint="a>b"', "\t"].map((a) => ({ length, text: `<${p}:password${a}>\n${content}\n</${p}:password> tail` })))));
  const windows = [
    "<password a='a>b'>x</password>", '<password a="a>b">x</password>', `<password a=${"u".repeat(200)}>x</password>`,
    `<password a='${"s".repeat(200)}'>x</password>`, `<password a="${"d".repeat(200)}">x</password>`, "<password>x</password>",
  ];

  const hostName = word("test", "crédential", "host");
  const accented = hostName.replace("test", "tést");
  const puny = new URL(`https://${hostName}`).hostname;
  const written = [hostName, hostName.toUpperCase(), accented, puny.toUpperCase()];
  const forbidden = [hostName, puny, accented, new URL(`https://${accented}`).hostname, "cr%C3%A9dential", "CR%C3%89DENTIAL", "t%C3%A9st", "T%C3%89ST"];
  const encodeLead = (text: string) => text.replace(/:/g, "%3A").replace(/\//g, "%2F").replace(/\\/g, "%5C");
  const atPositions = (lead: string, h: string): string[] => [
    ...(lead.startsWith("/") ? [] : [`/a/${lead}${h}/keep-after`]), `/a/${encodeLead(lead)}${h}/keep-after`,
    `/a/x%3Fq%3D${encodeLead(lead)}${h}/keep-after`, `/a/x;next=${encodeLead(lead)}${h};m=1/keep-after`,
  ];
  const special = product(["https:", "https:/", "https:\\", "https://", "http:/", "//"], written)
    .flatMap(([lead, h]) => atPositions(lead, h).flatMap((path) => [urlOf(path), path]));

  const inner = word("test", "inner", "value");
  const separators = ["=", ":", ";", "&"];
  const outers = separators.map((separator) => `${word("test", "prefix")}${separator}${inner}`);
  const spelledOuters = separators.flatMap((separator) => {
    const outer = `${word("test", "prefix")}${separator}${inner}`;
    return [
      separator === "&" ? replaceFirst(outer, "&", "%26") : outer,
      replaceFirst(replaceFirst(outer, "inner-", "inner%2D"), "&", "%26"),
      replaceFirst(outer, separator, encode(separator)),
    ];
  });
  const componentUrls = spelledOuters.flatMap((value) => [
    urlOf(`/x?q=${value}&r=keep-after`), `/x?q=${value}&r=keep-after`, urlOf(`/x#q=${value}&r=keep-after`),
    urlOf(`/x;m=${value.replace(/[;/]/g, (c) => encode(c))};r=1/keep-after`), urlOf(`/x/${value}/keep-after`), urlOf(`/x?next=${encode(`/cb?q=${value}`)}&r=keep-after`),
  ]);
  const componentForms = spelledOuters.map((value) => `q=${value}&r=keep-after`);
  const component = (name: string, withInner: boolean): RedactionCase[] => {
    // Each row's registry holds its own outer value (three spellings per separator), and the inner one when registered.
    const registers = spelledOuters.map((_value, i) => [outers[Math.floor(i / 3)], ...(withInner ? [inner] : [])]);
    const title = "round 11: a component's matches are read before any nested pass replaces text in it";
    const hidden = [word("test", "prefix"), word("test", "inner")];
    return [
      row(1324, `component-${name}-url`, title, "apifn.redactUrl", componentUrls, hidden, { options: { registers: registers.flatMap((one) => Array(6).fill(one)), base: `${H}/a/`, keeps: all(componentUrls, "keep-after") } }),
      row(1324, `component-${name}-form`, title, "apifn.redactBody", componentForms, hidden, { options: { registers, contentType: FORM, keeps: all(componentForms, "keep-after") } }),
    ];
  };

  const values: Array<string | number> = [word("test", "shaped", "Value9"), "testonlyletters", 12345678];
  const nests: Array<(value: unknown) => unknown> = [(value) => ({ code: value }), (value) => ({ state: value }), (value) => ({ x: value }), (value) => value];
  const wraps: Array<(inner: unknown) => unknown> = [(one) => ({ [ACCESS]: one }), (one) => ({ name: ACCESS, value: one }), (one) => [ACCESS, one]];
  const strong = wraps.flatMap((wrap) => nests.flatMap((nest) => values.flatMap((value) => {
    const body = JSON.stringify(wrap(nest(value)));
    return [{ request: { url: `${H}/x`, body } }, { response: { body } }].map((side): Exchange => ({ ...side, echo: `echo ${value} end` }));
  })));
  const hidden = word("test", "hidden", "value");
  const members = [10, 300, 10_000].flatMap((length) => {
    const pair = `{"name":"${"x".repeat(length)}_token","value":"${hidden}","name":"label"}`;
    return [pair, `[${pair}]`];
  });
  const xml = word("test", "xml", "value");
  const attributed = ["https://safe.test?x=1", "https://safe.test#f=1", "https://safe.test?x=a>b", "a>b", "plain"].flatMap((attribute) =>
    ['"', "'"].flatMap((quote) => ["password", "ns:password"].flatMap((tag) => [xml, urlOf(`/x?q=${xml}`)].map((content) => `x <${tag} hint=${quote}${attribute}${quote}>${content}</${tag}> tail`))));

  return [
    row(1150, "selected-host-location", "round 10: every host the parser selects is compared against the run registry", "apifn.redactHeaders",
      hostRows(locationForms).map(location), hostHidden, { register: [ten, unicode], options: { base: hostBase, absent: hostHidden } }),
    row(1150, "selected-host-url", "round 10: every host the parser selects is compared against the run registry", "apifn.redactUrl",
      hostRows(urlForms).map(urlOf), hostHidden, { register: [ten, unicode], options: { absent: hostHidden } }),
    row(1155, "unknown-selected-host-location", "round 10: an unknown host is kept", "apifn.redactHeaders", locationForms.map((form) => location(form(safeHost, false))), [],
      { register: [ten, unicode], safe: [safeHost], options: { base: hostBase, keeps: all(locationForms, safeHost) } }),
    row(1155, "unknown-selected-host-url", "round 10: an unknown host is kept", "apifn.redactUrl", urlForms.map((form) => urlOf(form(safeHost, false))), [],
      { register: [ten, unicode], safe: [safeHost], options: { keeps: all(urlForms, safeHost) } }),
    row(1159, "path-segment-case", "round 10: a path segment is not a host, so another case of a value is kept", "apifn.redactUrl", urlOf(`/a/${ten.toUpperCase()}/x`), [],
      { register: [ten, unicode], safe: [ten.toUpperCase()], options: { unchanged: true } }),
    ...unions.flatMap(([name, registered, piece]) => union(1180, `union-${name}`, "round 10: matches as written and decoded are masked as their union", piece, MARK, [piece], { register: registered })),
    ...union(1186, "union-unregistered", "round 10: with nothing registered a value stays as written", "test-auth%2Dtoken", "test-auth%2Dtoken", [], {}),
    captured(1204, "owner-per-path", "round 10: capture and emission share one owner decision per path", ten, paths),
    captured(1218, "long-pair-name", "round 10: a long pair name is classified with the walker's rule", ten, names),
    row(1225, "weak-member-unregistered", "round 10: a response's weak member outside a credential container stays unregistered", "apifn.collectThenScrub",
      { response: { headers: JSON_TYPE, body: `{"result":{"code":"${ten}"}}` }, echo: echoOf(ten) }, [], { safe: [echoOf(ten)], options: { keeps: [echoOf(ten)] } }),
    row(1239, "name-length-start", "round 10: a start tag is classified whatever its name length", "apifn.redactText", lengthRows.map((one) => one.text), [ten],
      { options: { stable: true, matches: lengthRows.map((one) => endsWith(one.length <= 64 ? "password> tail" : "")) } }),
    row(1246, "element-over-url-token", "round 10: an element takes precedence over a coincident URL token", "apifn.redactText",
      `<ns:password>test?${ten}</ns:password> and ${H}/?token=${member}`, [ten, member], { options: { expected: [`<ns:password>${MARK}</ns:password> and ${H}/?token=${MARK}`] } }),
    row(1261, "element-window-work", "round 10: every per-element read stays in the element's own tag window", "apifn.redactText",
      (n: number) => windows.map((element) => element.repeat(n)), [], { work: [1000, 8000], safe: ["</password>"] }),
    row(1293, "special-scheme-host", "round 11: a special scheme then any slashes is read for its host at every nested position", "apifn.redactUrl",
      special, written, { register: [hostName, accented], options: { base: `${H}/z/`, absent: forbidden, keeps: all(special, "keep-after") } }),
    row(1300, "special-scheme-unknown", "round 11: an unknown host in any of these positions stays as written", "apifn.redactUrl",
      ["/a/https%3Asafe.example.test/x", "/a/https:safe.example.test/x", "/a/x;next=https%3A%5Csafe.example.test;m=1/t"].map(urlOf), [],
      { register: [hostName, accented], safe: ["safe.example.test"], options: { unchanged: true } }),
    ...component("inner-registered", true),
    ...component("outer-only", false),
    row(1334, "component-inner-only", "round 11: without a registered outer value only the inner value is masked", "apifn.redactUrl",
      [urlOf(`/x?q=test-prefix=${inner}&r=keep-after`), urlOf(`/x;m=test-prefix=${inner};r=1/keep-after`)], [inner],
      { register: [inner], options: { expected: [urlOf(`/x?q=test-prefix=${MARK}&r=keep-after`), urlOf(`/x;m=test-prefix=${MARK};r=1/keep-after`)] } }),
    row(1339, "component-union-work", "round 11: work stays linear with a union in every part", "apifn.redactUrl",
      (n: number) => urlOf(`/x?${Array.from({ length: n }, (_, i) => `k${i}=test-prefix:test-inner%2Dvalue`).join("&")}`), ["test-inner"],
      { register: [inner, outers[0], outers[1]], work: [1000, 8000] }),
    row(1362, "strong-ancestor", "round 11: what a strong ancestor masks is registered", "apifn.collectThenScrub", strong, values.map(String),
      { options: { echoed: strong.map(() => `echo ${MARK} end`) } }),
    row(1378, "dropped-name-stateless", "round 11: the stateless emitter masks a dropped pair's value", "apifn.redactBody", members, [hidden],
      { options: { contentType: "application/json", keeps: all(members, "label") } }),
    row(1378, "dropped-name-collected", "round 11: the collected emitter masks a dropped pair's value", "apifn.collectThenScrub",
      members.map((body): Exchange => ({ response: { body } })), [hidden], { options: { keeps: all(members, "label") } }),
    row(1388, "body-without-drops", "round 11: a body without dropped members is emitted as before", "apifn.redactBody",
      JSON.stringify({ name: "label", value: "keep-this" }), [], { safe: ["keep-this"], options: { contentType: "application/json", keeps: [JSON.stringify({ name: "label", value: "keep-this" }, null, 2)] } }),
    row(1403, "url-attribute-element", "round 11: a URL token in a credential element never cancels its content mask", "apifn.redactText", attributed, [xml],
      { options: { keeps: attributed.map(() => ["x <", "tail"]) } }),
    row(1410, "url-attribute-kept", "round 11: an attribute URL without a query keeps the attribute and the close tag", "apifn.redactText",
      `x <password hint="https://safe.test/x">${xml}</password> tail`, [xml], { options: { expected: [`x <password hint="https://safe.test/x">${MARK}</password> tail`] } }),
  ];
}

// Rounds 12 to 14.
function lastRounds(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const content = word("test", "element", "content");
  const password = word("test", "password");
  const inner = word("test", "inner");
  const json = "application/json";

  const weakPairs = product(["name first", "param first"], ["state", "x"]).flatMap(([order, weak]) => {
    const members = order === "name first" ? `"name":"${weak}","param":"code"` : `"param":"code","name":"${weak}"`;
    return [true, false].map((grant) => `{${members},"value":"testonlyletters"${grant ? ',"grant_type":"authorization_code"' : ""}}`);
  });
  const tokenRequest = (body: string): Exchange => ({ request: { url: `${H}/token`, headers: JSON_TYPE, body }, echo: "echo testonlyletters" });
  const tokenResponse = (body: string): Exchange => ({ response: { headers: JSON_TYPE, body }, echo: "echo testonlyletters" });

  const droppedValues: unknown[] = ["ab", "abc", "abcd", "https:", `test-long-${"x".repeat(65_527)}`, 4321, { k: inner }, [inner]];
  const droppedBodies = droppedValues.flatMap((item) => {
    const pair = `{"name":"${ACCESS}","value":${JSON.stringify(item)},"name":"label"}`;
    return [pair, `[${pair}]`];
  });

  const leaves = ["123456789", `"${hidden}"`, "12345678901234567890"];
  const leafShapes: Array<(leaf: string) => string> = [
    (leaf) => `{"${ACCESS}":${leaf}}`, (leaf) => `{"${ACCESS}":${leaf},"echo":${leaf}}`, (leaf) => `{"max_tokens":${leaf}}`,
    (leaf) => `{"name":"${ACCESS}","value":${leaf},"name":"label","echo":${leaf}}`,
  ];
  const leafBodies = product(leaves, leafShapes).map(([leaf, make]) => make(leaf));
  const droppedPairRows = leafBodies.map((body) => body.includes('"name":"label"'));

  const separatorCodes: Record<string, string> = { "=": "%3D", ":": "%3A", "/": "%2F", ";": "%3B" };
  const pieces = Object.entries(separatorCodes).flatMap(([separator, code]) =>
    [`test-prefix${separator}${hidden}`, `test-prefix${separator}test-hidden%2Dvalue`, `test-prefix${code}${hidden}`]);
  const prefixed = Object.keys(separatorCodes).map((separator) => `test-prefix${separator}${hidden}`);
  const pieceUrls = pieces.flatMap((c): Array<[string, string]> => [
    [urlOf(`/x?${c}&r=a%2Fb`), "&r=a%2Fb"], [urlOf(`/x#${c}&r=a%2Fb`), "&r=a%2Fb"], [`?${c}&r=a%2Fb`, "&r=a%2Fb"],
    [urlOf(`/x;m=${c};r=a%2Fb/y`), ";r=a%2Fb/y"], [urlOf(`/x/next=${c}/y?r=a%2Fb`), "?r=a%2Fb"],
  ]);
  const pieceForms = pieces.map((c) => `${c}&r=a%2Fb`);
  const pieceCases = (name: string, withInner: boolean): RedactionCase[] => {
    // Each row's registry holds its own separator's value, three spellings per separator, and the inner one when registered.
    const registers = pieces.map((_piece, i) => [prefixed[Math.floor(i / 3)], ...(withInner ? [hidden] : [])]);
    const title = "round 12: a whole component's matches are resolved before any nested reading";
    return [
      row(1511, `whole-component-${name}-url`, title, "apifn.redactUrl", pieceUrls.map(([url]) => url), ["hidden"],
        { options: { registers: registers.flatMap((one) => Array(5).fill(one)), base: `${H}/a/`, keeps: pieceUrls.map(([, keep]) => keep) } }),
      row(1511, `whole-component-${name}-form`, title, "apifn.redactBody", pieceForms, ["hidden"], { options: { registers, contentType: FORM, keeps: all(pieceForms, "&r=a%2Fb") } }),
    ];
  };

  const leads = ["", `see ${H}/cb?${SECRET}=${hidden}`, `see https://u:${hidden}@h.example.test/cb`, `see ${H}/cb`];
  const spans = leads.flatMap((lead) => ["", ' hint="x>y"', ' hint="https://safe.test?x=1"'].flatMap((attribute) =>
    [hidden, `https://safe.test?q=${hidden}`, `<x broken </password>${hidden}`].flatMap((body, kind) =>
      ["", "<x>after</x>", "#after", " tail"].map((suffix) => ({ text: `${lead}<password${attribute}>${body}</password>${suffix}`, keep: kind === 2 ? "" : "</password>", end: kind === 2 ? "" : suffix })))));

  const reference = "https://example.test/a/b/c";
  const encodedRefs = ["%3f", "%3F"].flatMap((escape) => [":", ";"].flatMap((literal) => ["", "/s1", "/s1/s2"].flatMap((suffix) => [
    `../x${literal}keep${escape}${ACCESS}%3d${hidden}%26r%3da%2fb${suffix}`,
    `../next=https://safe.test/callback${literal}token=${hidden}${escape}r${suffix}`,
    `../x;next=https://safe.test/callback${literal}token=${hidden}${escape}r${suffix}`,
  ])));
  const maskedForms: Array<[(escape: string) => string, string]> = [
    [(escape) => `../x/next=https://safe.test/callback${escape}`, ""], [(escape) => `../x;next=https://safe.test/callback${escape}`, ""],
    [(escape) => `../x;next=https:;mode=stable//safe.test/callback${escape}`, ";next=https:;mode=stable//safe.test/"],
    [(escape) => `../x;next=https:;a=1;b=2//safe.test/callback${escape}`, ";next=https:;a=1;b=2//safe.test/"],
  ];
  const maskedRefs = maskedForms.flatMap(([head, keep]) => ["%3f", "%3F"].flatMap((escape) =>
    ["", "/s1", "/s1/s2"].map((suffix) => ({ ref: `${head(escape)}${ACCESS}%3d${hidden}%26r%3da%2fb${suffix}`, keep }))));

  const tokenBody = (side: "request" | "response", body: string): Exchange =>
    (side === "request" ? { request: { url: `${H}/token`, headers: JSON_TYPE, body } } : { response: { headers: JSON_TYPE, body } });
  const leaf = "testonlyletters";
  const aliasShapes: Array<[unknown, string]> = [[leaf, leaf], [4321, "4321"], [{ x: 4321 }, "4321"], [[leaf], leaf], [{ a: { b: leaf } }, leaf]];
  const aliasRows = product(["name first", "param first"], ["state", "x"]).flatMap(([order, weak]) => aliasShapes.map(([value, echo]) => {
    const pair = order === "name first" ? { name: weak, param: "code", value } : { param: "code", name: weak, value };
    const direct = JSON.stringify({ code: value, grant_type: "authorization_code" });
    return { body: JSON.stringify({ ...pair, grant_type: "authorization_code" }), direct, echo: `echo ${echo}` };
  }));

  const keys = [ACCESS, "echo", "max_tokens", "X-Credential-Count"];
  const keyed = keys.flatMap((key) => [123456789, "123456789"].map((value) => ({ key, body: JSON.stringify({ [key]: value }) })));
  const counted = { redactHeaders: ["X-Credential-Count"], contentType: json, parses: true };

  const known: Array<[string, string, string]> = [
    ["query-marker", `test-prefix:?${ACCESS}=${hidden}`, `test-prefix:%3F${ACCESS}%3D${hidden}`],
    ["token-query", `test-prefix?token=${hidden}`, `test-prefix%3Ftoken%3D${hidden}`],
    ["equals", `test-prefix=${hidden}`, `test-prefix%3D${hidden}`],
    ["colon", `test-prefix:${hidden}`, "test-prefix:test-hidden%2Dvalue"],
  ];
  const knownCases = known.flatMap(([name, value, encoded]) => [true, false].flatMap((withInner) => {
    const title = "round 13: known values are read on the original component and united with the nested readings' masks";
    const register = [value, ...(withInner ? [hidden] : [])];
    const id = `known-${name}-${withInner ? "inner" : "outer"}`;
    const urls = [value, encoded].flatMap((written) => [`https://example.test/cb?${written}&r=a%2fb`, `https://example.test/cb#${written}&r=a%2fb`, `../cb?${written}&r=a%2fb`]);
    urls.push(`https://example.test/cb?next=${encode(value)}&r=a%2fb`);
    const forms = [value, encoded].map((written) => `${written}&r=a%2fb`);
    return [
      row(1647, `${id}-url`, title, "apifn.redactUrl", urls, ["test-prefix", "hidden"], { register, options: { base: reference, keeps: all(urls, "r=a%2fb"), absent: ["test-prefix", "hidden"], decoded: true } }),
      row(1647, `${id}-form`, title, "apifn.redactBody", forms, ["test-prefix", "hidden"], { register, options: { contentType: FORM, keeps: all(forms, "r=a%2fb"), absent: ["test-prefix", "hidden"], decoded: true } }),
    ];
  }));

  const outside = ["", `https://h.example.test/cb?${SECRET}=${hidden}`, `https://u:${hidden}@h.example.test/cb`, "https://safe.test/cb"];
  const suffixes: Array<[string, string]> = [
    ["", ""], [`https://u:${hidden}@h.example/cb`, "h.example/cb"], [`https://h.example/cb?${SECRET}=${hidden}`, "h.example/cb"],
    ["#after", "#after"], ["<x>after</x>", "<x>after</x>"], [`#${hidden}`, "#"],
  ];
  const element = (body: string, attribute: string) => `<password${attribute}>${body}</password>`;
  const beside = outside.flatMap((lead) => [0, 1, 2].flatMap((crossed) => suffixes.flatMap(([suffix, keep]) => ["", ' hint="https://safe.test?q=1"'].map((attribute) => {
    const start = lead || "https://safe.test/cb";
    const text = crossed === 0 ? `${lead} ${element(`https://safe.test?q=${content}`, attribute)}${suffix}`
      : `${start}${element(content, attribute)}${crossed === 2 ? element(content, attribute) : ""}${suffix}`;
    return { text, keep, match: attribute ? 'hint="[^"]*">' : "" };
  }))));

  const overlaps = ["https://safe.test/cb<password>x</password>#", "<password>https://safe.test?q=x</password>#"];
  const echoes = (count: number) => overlaps.map((lead) => `${lead}${`${hidden}!`.repeat(count)}safe`);

  const earlier = ["", ";next=custom:", ";next=mailto:x", ";next=https:"];
  const spanning = [";other=%2F", ";other=//", ";other=%5C", ";other=https:"];
  const tails = [`u:${password}@other.example.test/p`, `other.example.test/cb?${ACCESS}=${password}`];
  const candidates = earlier.flatMap((first) => spanning.flatMap((value) => tails.map((tail) => `a${first};mode=ok${value}/${tail}`)));
  const unchangedRun = (k: number) => urlOf(`/a;${Array.from({ length: k }, (_, i) => `x${i}=custom:`).join(";")};other=%2F;mode=ok/u:${password}@other.example.test/p`);

  const nestedLeads = ["https:", "https:/", "https://", "https%3A", "https%3A%2F%2F"];
  const nestedContents = [
    { text: `u:${hidden}@h.example.test`, registerHost: false },
    { text: "HOST.example.test", registerHost: true },
    { text: `h.example.test/cb%3f${ACCESS}%3d${hidden}%26r%3da%2fb`, registerHost: false },
    { text: `HOST.example.test:00443/cb%3f${ACCESS}%3d${hidden}%26r%3da%2fb`, registerHost: true },
  ];
  const nestedRefs = product(nestedLeads, nestedContents).flatMap(([lead, { text, registerHost }]) => ["", "/tail"].flatMap((suffix) => [
    { ref: `../x;next=${lead}${text};m=1${suffix}`, keep: ";m=1", registerHost },
    { ref: `../next=${lead}${text}${suffix}`, keep: "", registerHost },
    ...(["https:", "https%3A"].includes(lead) ? [{ ref: `../x;next=${lead};mode=stable//${text}${suffix}`, keep: ";mode=stable", registerHost }] : []),
  ]));

  const knownValues = ["&", "\\", ";", "?", "="].flatMap((separator) => ["token", "note"].map((name) => ({ separator, value: `test-prefix${separator}${name}=test-inner-value` })));
  const writtenUrls = knownValues.flatMap(({ separator, value }) => [
    { ref: `mailto:note=${value}?r=a%2fb`, keep: separator === "?" ? "" : "r=a%2fb" }, { ref: urlOf(`/${value}/callback?r=a%2fb`), keep: separator === "?" ? "" : "r=a%2fb" },
    { ref: urlOf(`/cb?${value}&r=a%2fb`), keep: "r=a%2fb" }, { ref: urlOf(`/cb#${value}&r=a%2fb`), keep: "r=a%2fb" },
  ]);
  const writtenLocations = knownValues.map(({ separator, value }) => ({ ref: `../${value}/callback?r=a%2fb`, keep: separator === "?" ? "" : "r=a%2fb" }));

  const aliasPairs: Array<[string, string]> = [["x-auth-token-count", "X-Credential-Count"], ["X-Credential-Count", "state"], ["x-auth-token-count", "code"]];
  const counts: unknown[] = [123456789, "123456789", { x: 123456789 }, [123456789]];
  const policies = product(["name first", "param first"], aliasPairs).flatMap(([order, [first, second]]) => counts.flatMap((value): Exchange[] => {
    const pair = order === "name first" ? { name: first, param: second, value } : { param: second, name: first, value };
    const body = JSON.stringify({ ...pair, grant_type: "authorization_code" });
    return (["request", "response"] as const).map((side): Exchange => ({
      ...tokenBody(side, body),
      controls: [first, second].map((name) => ({ ...tokenBody(side, JSON.stringify({ [name]: value, grant_type: "authorization_code" })), echo: "echo 123456789" })),
    }));
  }));

  const uncaptured = (one: Exchange): boolean => one.response !== undefined && String(one.response.body).includes('"code"') && String(one.response.body).includes("x-auth-token-count");

  const digits = "123456789012345678901";
  const numbers = [digits, `-${digits}`, `${digits.slice(0, 1)}.${digits.slice(1)}e20`, `${digits}.0`];
  const registrations: Array<Record<string, unknown>> = [
    { url: GET, headers: { [AUTH]: `Bearer ${digits}` } },
    { url: GET, headers: JSON_TYPE, body: JSON.stringify({ [ACCESS]: digits }) },
    { url: GET, headers: { "content-type": "text/plain" }, body: `${ACCESS}=${digits}` },
  ];

  return [
    row(1437, "weak-alias-request", "round 12: one owner decision per pair whatever the alias order (request)", "apifn.collectThenScrub",
      weakPairs.map(tokenRequest), ["testonlyletters"], { options: { member: weakPairs.map(() => true), echoed: all(weakPairs, `echo ${MARK}`) } }),
    row(1437, "weak-alias-response", "round 12: one owner decision per pair whatever the alias order (response)", "apifn.collectThenScrub",
      weakPairs.map(tokenResponse), [], { safe: ["echo testonlyletters"], options: { keeps: all(weakPairs, "echo testonlyletters"), member: weakPairs.map(() => true) } }),
    row(1461, "dropped-pair-stateless", "round 12: a dropped value is masked by position or the body withheld", "apifn.redactBody", droppedBodies, [inner],
      { options: { contentType: json, absent: [inner], member: droppedBodies.map(() => "within") } }),
    row(1461, "dropped-pair-collected", "round 12: a dropped value is never emitted after collection", "apifn.collectThenScrub",
      droppedBodies.map((body): Exchange => ({ response: { headers: JSON_TYPE, body } })), [inner], { options: { absent: [inner], member: droppedBodies.map(() => "within") } }),
    row(1485, "valid-json-stateless", "round 12: valid JSON in gives valid JSON out", "apifn.redactBody", leafBodies, [], { safe: [ACCESS], options: { contentType: json, parses: true, member: droppedPairRows } }),
    row(1485, "valid-json-collected", "round 12: valid JSON in gives valid JSON out after collection", "apifn.collectThenScrub",
      leafBodies.map((body): Exchange => ({ response: { headers: JSON_TYPE, body } })), [], { safe: [ACCESS], options: { parses: true, member: droppedPairRows } }),
    ...pieceCases("inner-registered", true),
    ...pieceCases("outer-only", false),
    row(1520, "whole-component-unregistered", "round 12: with nothing registered the component stays as written", "apifn.redactUrl",
      urlOf("/x?test-prefix:test-hidden%2Dvalue&r=a%2Fb"), [], { safe: ["test-hidden%2Dvalue"], options: { unchanged: true } }),
    row(1537, "element-and-token", "round 12: element spans and URL tokens combine without dropping either", "apifn.redactText", spans.map((one) => one.text), [hidden],
      { options: { keeps: spans.map((one) => one.keep), matches: spans.map((one) => endsWith(one.end)) } }),
    row(1545, "token-without-element", "round 12: a URL token without an element keeps its own structured redaction", "apifn.redactText",
      `see ${H}/cb?${SECRET}=${hidden} end`, [hidden], { options: { expected: [`see ${H}/cb?${SECRET}=${MARK} end`] } }),
    row(1560, "segments-unmasked", "round 12: only masked bytes change and the resolved path keeps its segments", "apifn.redactUrl", encodedRefs, [hidden],
      { options: { base: reference, segments: "masked", keeps: encodedRefs.map((ref) => /keep%3f/i.exec(ref) ? ref.slice(ref.indexOf("keep"), ref.indexOf("%3d") + 3) : "") } }),
    row(1605, "alias-leaf-request", "round 13: the leaf is captured as a direct code member's is (request)", "apifn.collectThenScrub",
      aliasRows.map(({ body, direct, echo }): Exchange => ({ ...tokenBody("request", body), echo, controls: [{ ...tokenBody("request", direct), echo }] })), [leaf, "4321"],
      { options: { member: aliasRows.map(() => true), parity: all(aliasRows, `echo ${MARK}`) } }),
    row(1605, "alias-leaf-response", "round 13: a response keeps the generic-code policy", "apifn.collectThenScrub",
      aliasRows.map(({ body, direct, echo }): Exchange => ({ ...tokenBody("response", body), echo, controls: [{ ...tokenBody("response", direct), echo }] })), [],
      { safe: [`echo ${leaf}`, "echo 4321"], options: { keeps: aliasRows.map((one) => one.echo), member: aliasRows.map(() => true), parity: aliasRows.map((one) => one.echo) } }),
    row(1622, "registered-number", "round 13: a registered value is masked as a JSON value under any key", "apifn.redactBody", keyed.map((one) => one.body), ["123456789"],
      { options: { ...counted, collected: `{"${ACCESS}":123456789}` } }),
    row(1622, "unregistered-number-kept", "round 13: an unregistered count or echo is kept", "apifn.redactBody",
      keyed.filter((one) => one.key === "echo" || one.key === "max_tokens").map((one) => one.body), [], { safe: ["123456789"], options: { ...counted, keeps: Array(4).fill("123456789") } }),
    row(1622, "unregistered-credential", "round 13: an unregistered number under a credential key is masked", "apifn.redactBody",
      keyed.filter((one) => one.key !== "echo" && one.key !== "max_tokens").map((one) => one.body), ["123456789"], { options: counted }),
    ...knownCases,
    row(1656, "key-word-value", "round 13: a registered value equal to a key word never hides that key's value", "apifn.redactUrl",
      `https://example.test/cb?next=${encode(urlOf(`/x?${ACCESS}=${hidden}`))}&r=a%2fb`, [hidden], { register: [ACCESS], safe: ["r=a%2fb"], options: { absent: [hidden], decoded: true } }),
    row(1683, "outside-element", "round 13: text outside an element's mask gets its standalone redaction", "apifn.redactText", beside.map((one) => one.text), [hidden, content],
      { register: [hidden], options: { keeps: beside.map((one) => one.keep), matches: beside.map((one) => one.match), sameCount: "</password>" } }),
    row(1698, "token-no-element", "round 13: a URL token with no element keeps its own structured redaction", "apifn.redactText",
      `see https://u:${hidden}@h.example/cb end`, [hidden], { options: { expected: ["see https://h.example/cb end"] } }),
    row(1712, "overlap-echoes-10k", "round 13: no input-sized list is spread into a call", "apifn.redactText", echoes(10_000), [hidden],
      { register: [hidden], options: { matches: all(overlaps, endsWith("!safe")) } }),
    row(1712, "overlap-echoes-wide", "round 13: no input-sized list is spread into a call", "apifn.redactText", [...echoes(130_000), ...echoes(500_000)], [hidden],
      { register: [hidden], options: { matches: Array(4).fill(endsWith("!safe")) } }),
    row(1722, "overlap-echoes-work", "round 13: registry echoes after an overlap are read in linear time", "apifn.redactText", (n: number) => echoes(n), [hidden], { register: [hidden], work: [20_000, 160_000] }),
    row(1737, "chained-elements-work", "round 13: chained elements and URLs after them are read in linear time", "apifn.redactText",
      (n: number) => `<password>https://safe.test?q=x</password>https://u:${hidden}@h.example/cb`.repeat(n), [hidden], { register: [hidden], work: [2000, 16_000] }),
    row(1764, "matrix-segments", "round 13: masks map onto the written bytes and outer matrix parameters keep their segment", "apifn.redactUrl", maskedRefs.map((one) => one.ref), [hidden],
      { options: { base: reference, segments: "masked", keeps: maskedRefs.map((one) => one.keep) } }),
    row(1796, "later-candidate-url", "round 14: an unchanged reading never stops a later spanning candidate", "apifn.redactUrl", candidates.map((path) => urlOf(`/${path}`)), [password]),
    row(1796, "later-candidate-location", "round 14: an unchanged reading never stops a later spanning candidate", "apifn.redactHeaders", candidates.map((path) => location(`../${path}`)), [password],
      { options: { base: HOP } }),
    captured(1796, "later-candidate-captured", "round 14: a later spanning candidate's value is captured", password,
      candidates.flatMap((path): Exchange[] => [{ response: { url: urlOf(`/${path}`), headers: {} } }, { response: { url: HOP, headers: { location: `../${path}` } } }])),
    row(1811, "candidate-limit", "round 14: past 16 unchanged candidates the path is cut", "apifn.redactUrl", [1, 16, 17, 40, 3].map(unchangedRun), [password],
      { options: { keeps: ["", "", "", "", ";x2=custom:;other=%2F;mode=ok/other.example.test/p"] } }),
    row(1835, "nested-written-segments", "round 14: a nested reading's masks are mapped onto the written path", "apifn.redactHeaders", nestedRefs.map((one) => location(one.ref)), [hidden, "HOST.example.test"],
      { options: { registers: nestedRefs.map(({ registerHost }) => registerHost ? ["host.example.test"] : []),
        base: HOP, segments: true, keeps: nestedRefs.map((one) => one.keep), absent: ["host.example.test", hidden], decoded: true } }),
    row(1848, "scheme-relative-userinfo", "round 14: a scheme-relative nested URL keeps its segments, userinfo removed", "apifn.redactHeaders",
      [location(`../x;next=%2F;mode=1/u:${hidden}@other.example.test/t`), location(`../x;next=https:u:${hidden}@h.example.test;m=1/tail`)], [hidden],
      { options: { base: HOP, expected: [JSON.stringify(location("../x;next=%2F;mode=1/other.example.test/t")), JSON.stringify(location("../x;next=https:h.example.test;m=1/tail"))] } }),
    row(1866, "written-known-url", "round 14: known values are read on the written component and every normalized reading", "apifn.redactUrl", writtenUrls.map((one) => one.ref), ["test-prefix", "test-inner"],
      { options: { registers: knownValues.flatMap(({ value }) => Array(4).fill([value])), keeps: writtenUrls.map((one) => one.keep), absent: ["test-prefix", "test-inner"], decoded: true } }),
    row(1866, "written-known-location", "round 14: known values are read on a relative Location's written path", "apifn.redactHeaders", writtenLocations.map((one) => location(one.ref)), ["test-prefix", "test-inner"],
      { options: { registers: knownValues.map(({ value }) => [value]), base: HOP, keeps: writtenLocations.map((one) => one.keep), absent: ["test-prefix", "test-inner"], decoded: true } }),
    row(1876, "backslash-kept", "round 14: keeps a relative path's backslash when nothing in the path is masked", "apifn.redactHeaders", location(`..\\cb?${ACCESS}=${hidden}`), [hidden],
      { options: { base: HOP, expected: [JSON.stringify(location(`..\\cb?${ACCESS}=${MARK}`))] } }),
    captured(1903, "alias-policies", "round 14: each alias's policy is tried until one accepts the value", "123456789", policies.filter((one) => !uncaptured(one)),
      { options: { redactHeaders: ["X-Credential-Count"], parity: true } }),
    row(1903, "alias-policies-uncaptured", "round 14: a value no alias's direct member captures stays unregistered", "apifn.collectThenScrub",
      collected("123456789", policies.filter(uncaptured)), [], { safe: ["echo 123456789"], options: { redactHeaders: ["X-Credential-Count"], keeps: all(policies.filter(uncaptured), "echo 123456789"), parity: true } }),
    row(1926, "written-number-registry", "round 14: a number is compared by its written spelling and the integer it denotes", "apifn.collectThenScrub",
      product(numbers, registrations).map(([number, one]): Exchange => ({ ...(one === registrations[0] ? { request: one } : { response: one }), emit: `{"echo":${number}}` })),
      [digits.slice(0, 16)], { options: { parses: true } }),
    row(1926, "written-number-stateless", "round 14: a credential member's number is masked in every written spelling", "apifn.redactBody",
      numbers.map((number) => `{"${ACCESS}":${number}}`), [digits.slice(0, 16)], { options: { contentType: json, parses: true } }),
    row(1932, "unregistered-kept", "round 14: an unregistered number, a number inside a string and a key are kept", "apifn.redactBody",
      `{"count":42,"label":"${digits} in text","${digits}":1}`, [], { register: ["99999999999"], safe: [`${digits} in text`], options: { contentType: json, keeps: [['"count": 42', `"${digits} in text"`, `"${digits}": 1`]] } }),
  ];
}

export const apifnFamilyCases: RedactionCase[] = [...opening(), ...captureRounds(), ...middleRounds(), ...laterRounds(), ...lastRounds()];
