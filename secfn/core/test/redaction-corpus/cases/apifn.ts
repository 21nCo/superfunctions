import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { apifnApi80Cases } from "./apifn-api80.js";
import { apifnFamilyPart2Cases } from "./apifn-families-part2.js";
import { apifnFamilyPart3Cases } from "./apifn-families-part3.js";
import { apifnFamilyCases } from "./apifn-families.js";
import { apifnReportCases } from "./apifn-report.js";
import { fake, type CaseContext, type CaseEntry, type CaseOrigin, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

/** The source cases are pinned here. The recorded floor identifies the dev implementation used for replay. */
const CORE = { repository: "21nCo/superfunctions", ref: "linear/api-60@93b96d34b" } as const;
const VECTORS_FILE = "apifn/collections/__tests__/fixtures/redaction-vectors.json";
const CAPTURE_FILE = "apifn/core/__tests__/redact-capture.test.ts";
const RUNNER = { repository: "21nCo/superfunctions", ref: "apifn-collections-v0.0.8", file: "apifn/collections/__tests__/runner.test.ts" } as const;

/** Every case states its source; `shipped` only where a released version holds the behavior. */
function apifn(
  id: string, origin: Omit<CaseOrigin, "repository" | "ref"> & Partial<CaseOrigin>, entry: CaseEntry, input: unknown,
  hidden: HiddenSpec[], safe: SafeSpec[] = [], extra: { context?: CaseContext; status?: "shipped" | "deferred"; disposition?: string; expect?: Record<string, unknown> } = {},
): RedactionCase {
  const { status = "intended", ...rest } = extra;
  return { id: `apifn/${id}`, origin: { ...CORE, ...origin }, status, product: "apifn", entry, input, hidden, safe, ...rest };
}

interface Vectors {
  placeholder: string;
  fill: Record<string, string>;
  shapes: string[];
  configured: Array<{ text: string; redactHeaders: string[] }>;
  combinations: { prefixes: string[]; forms: string[]; suffixes: string[] };
  urls: { base: string; schemes: string[]; separators: string[]; userinfo: string[]; hosts: string[]; userinfoRefs: Array<[number, number, number, number]>; kept: string[] };
  structured: { base: string; cases: Array<{ kind: "url" | "form" | "json" | "header"; input: string; name?: string }> };
}

/** The shared ApiFn vector file, read where it lives so the corpus follows it. */
export const VECTORS_PATH = fileURLToPath(new URL(`../../../../../${VECTORS_FILE}`, import.meta.url));
const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as Vectors;

/** The fake value the vector file's `{V}` stands for, as the capture test fills it. */
const V = fake("test-", "vector-value");
export const fill = (template: string): string =>
  Object.entries(vectors.fill).reduce((text, [placeholder, value]) => text.split(placeholder).join(value), template.split(vectors.placeholder).join(V));

const vectorOrigin = (part: string, test: string) => ({ source: `apifn:redaction-vectors.json:${part}`, file: VECTORS_FILE, test });

/** Every marker the emitter writes over input was reported by the capture, and every reported value is input text. */
const PROVENANCE = { provenance: true } as const;

/** A vector text, redacted directly; its marker provenance is checked as the capture test checks it. */
const vector = (id: string, origin: ReturnType<typeof vectorOrigin>, input: unknown, context?: CaseContext): RedactionCase =>
  apifn(id, origin, "apifn.redactText", input, [V], [], { ...(context ? { context } : {}), expect: PROVENANCE });

const pad = (index: number) => String(index).padStart(3, "0");

const shapeCases = vectors.shapes.map((shape, index) =>
  vector(`vectors/shape-${pad(index)}`, vectorOrigin("shapes", `shapes[${index}]`), fill(shape)));

const configuredCases = vectors.configured.map(({ text, redactHeaders }, index) =>
  vector(`vectors/configured-${index}`, vectorOrigin("configured", `configured[${index}]`), fill(text), { options: { redactHeaders } }));

/** One case per form: every prefix x suffix around it, each text redacted on its own. */
const combinationCases = vectors.combinations.forms.map((form, index) => {
  const { prefixes, suffixes } = vectors.combinations;
  const texts = prefixes.flatMap((prefix) => suffixes.map((suffix) => prefix + fill(form) + suffix));
  return vector(`vectors/combination-${pad(index)}`, vectorOrigin("combinations", `forms[${index}] x prefixes x suffixes`), texts);
});

/**
 * The references a WHATWG URL parser reads with userinfo against the vector base (`userinfoRefs`), one case per
 * scheme and separator. The other scheme x separator x userinfo x host references only carry the capture test's
 * provenance check, which stays with ApiFn.
 */
const urlCases = (() => {
  const { base, schemes, separators, userinfo, hosts, userinfoRefs, kept } = vectors.urls;
  const groups = new Map<string, string[]>();
  for (const [scheme, separator, info, host] of userinfoRefs) {
    const key = `${scheme}-${separator}`;
    groups.set(key, [...(groups.get(key) ?? []), fill(`${schemes[scheme]}${separators[separator]}${userinfo[info]}{AT}${hosts[host]}`)]);
  }
  return [
    ...[...groups].map(([key, refs]) => apifn(`vectors/userinfo-${key}`, vectorOrigin("urls", `userinfoRefs scheme-separator ${key}`),
      "apifn.redactUrl", refs, [V], [], { context: { options: { base } }, expect: PROVENANCE })),
    ...kept.map((ref, index) => apifn(`vectors/url-kept-${index}`, vectorOrigin("urls", `kept[${index}]`),
      "apifn.redactUrl", fill(ref), [], [fill(ref)], { context: { options: { base, unchanged: true } }, expect: { ...PROVENANCE, unchanged: true } })),
  ];
})();

/** Each structured input goes through the Layer 1 function its kind names; a second pass must change nothing. */
const structuredCases = vectors.structured.cases.map(({ kind, input, name }, index) => {
  const origin = vectorOrigin("structured", `structured.cases[${index}]`);
  const text = fill(input);
  const id = `vectors/structured-${pad(index)}`;
  const stable = { expect: { ...PROVENANCE, stable: true } };
  if (kind === "url") return apifn(id, origin, "apifn.redactUrl", text, [V], [], { context: { options: { base: vectors.structured.base, stable: true } }, ...stable });
  if (kind === "header") {
    return apifn(id, origin, "apifn.redactHeaders", { [name ?? "x"]: text }, [V], [], { context: { options: { base: vectors.structured.base, stable: true } }, ...stable });
  }
  const contentType = kind === "form" ? "application/x-www-form-urlencoded" : "application/json";
  return apifn(id, origin, "apifn.redactBody", text, [V], [], { context: { options: { contentType, stable: true } }, ...stable });
});

// The capture test's round 20-25 header and URL shapes.
const CAPTURE = { source: "apifn:redact-capture.test.ts", file: CAPTURE_FILE } as const;
const BASE = "https://h.example.test/a/b";
const SV = fake("test-", "shape-value");
const SW = fake("test-", "shape-other-value");
const esc = [...SV].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const ui = (secret: string) => `${["u", secret].join(":")}@`;
const basic = Buffer.from(`alice:${SV}`).toString("base64");

/** Strong header shapes, [name, value, hidden spans]; the escaped forms hide their escaped spelling. */
const HEADER_SHAPES: Array<[string, string, string[]]> = [
  ["authorization", `Bearer ${SV} extra`, [SV]], ["authorization", `Bearer ${SV},${SW}`, [SV, SW]], ["x-api-key", `"${SV},${SW}" second`, [SV, SW]],
  ["authorization", `Bearer https://${ui(SV)}o.example.test/`, [SV]], ["x-api-key", `x"y ${SV}`, [SV]], ["x-api-key", `"unclosed ${SV}`, [SV]],
  ["x-api-key", `"${SV}\\\\" second`, [SV]], ["authorization", `Custom ["${SV}"]`, [SV]], ["x-api-key", `{"note":"${SV}"}`, [SV]], ["x-api-key", `${SW};${SV}`, [SV, SW]],
  ["authorization", `Custom aaaa bbbb {"access_token": "${SV}",`, [SV]], ["authorization", `Custom {access_token:${SV}}`, [SV]], ["authorization", `Custom key='${SV}'`, [SV]],
  ["x-api-key", `(${SV}) second`, [SV]], ["x-api-key", `<${SV}> second`, [SV]], ["authorization", `Bearer ${SV}|${SW}`, [SV, SW]], ["x-api-key", `${SV}:${SW}`, [SV, SW]],
  ["authorization", `Custom [true,"${esc}"]`, [esc]], ["authorization", `Custom [null,"${esc}"]`, [esc]], ["x-api-key", `[false,"${esc}"]`, [esc]], ["x-api-key", `[true,"${esc}"`, [esc]],
  ["authorization", `Digest realm="api.example.test", qop=auth, response="${SV}"`, [SV]], ["authorization", `Basic ${basic}`, [basic]],
  ["x-custom-credential", `pre ${SV} post`, [SV]],
];

/** A keyed path segment, built at runtime so the case file commits no `token=` assignment. */
const KEYED = fake("tok", "en=a");

/** URL shapes (keyed tails, matrix, opaque paths, explicit delimiters), read on every URL position. */
const URL_SHAPES: Array<[string, string[]]> = [
  [`https://h.example.test/${KEYED}/https:/${ui(SV)}o.example.test/x`, [SV]], [`https://h.example.test/${KEYED}/https:\\${ui(SV)}o.example.test/x`, [SV]],
  [`https://h.example.test/${KEYED}//${ui(SV)}o.example.test/x`, [SV]], [`https://h.example.test/x;jsessionid=${SV};v=2`, [SV]], [`https://h.example.test/token=${SV}/../safe`, [SV]],
  [`https://o.example.test/cb??access_token=${SV}&page=2`, [SV]], [`https://o.example.test/cb?x=1##access_token=${SV}`, [SV]], [`custom:token=${SV}?#`, [SV]],
  [`mailto:token=${SV}&x=1`, [SV]], [`urn:x:token=${SV};client_secret=${SW}`, [SV, SW]], [`../callback?access_token=${SV}`, [SV]], [`https:alice:${SV}@h.example.test/p`, [SV]],
  [`https://h.example.test/a;access_token=${encodeURIComponent(`https://u:${SV}@o.example.test/cb?client_secret=${SW}`)}`, [SV, SW]],
];

/**
 * Against an https base, a WHATWG parser reads `https:alice:V@host/p` as a same-scheme relative path with no userinfo,
 * so ApiFn keeps it there (it hides it read on its own). No source asserts hiding it against a base.
 */
const sameScheme = (url: string): { status?: "deferred"; disposition?: string } => (url.startsWith("https:alice:")
  ? { status: "deferred", disposition: "SEC-7: a same-scheme relative reference read against a base has no userinfo; whether a shared engine hides its text is decided there" }
  : {});

const captureCases = [
  ...HEADER_SHAPES.map(([name, value, hidden], index) => apifn(`capture/header-${pad(index)}`, { ...CAPTURE, test: "reports every marker the emitter writes over the round 20-25 header and URL shapes" },
    "apifn.redactHeaders", { [name]: value }, hidden, [], { context: { options: { base: BASE, redactHeaders: ["x-custom-credential"] } }, expect: PROVENANCE })),
  ...URL_SHAPES.flatMap(([url, hidden], index) => {
    const origin = { ...CAPTURE, test: "reports every marker the emitter writes over the round 20-25 header and URL shapes" };
    return [
      apifn(`capture/url-${pad(index)}/no-base`, origin, "apifn.redactUrl", url, hidden, [], { expect: PROVENANCE }),
      apifn(`capture/url-${pad(index)}/base`, origin, "apifn.redactUrl", url, hidden, [], { context: { options: { base: BASE } }, expect: PROVENANCE, ...sameScheme(url) }),
      apifn(`capture/url-${pad(index)}/headers`, origin, "apifn.redactHeaders", { location: url, "content-location": url, referer: url }, hidden, [],
        { context: { options: { base: BASE } }, expect: PROVENANCE, ...sameScheme(url) }),
    ];
  }),
  // The weak-name headers, each redacted on its own with its provenance checked; dev masks both values.
  apifn("capture/weak-header-redirect", { ...CAPTURE, test: "reports every marker the emitter writes over the round 20-25 header and URL shapes" }, "apifn.redactHeaders",
    { "x-auth-request-redirect": "https://a.example.test/cb?state=pending" }, ["pending"], [], { context: { options: { base: BASE, redactHeaders: ["x-custom-credential"] } }, expect: PROVENANCE }),
  apifn("capture/weak-header-ratelimit", { ...CAPTURE, test: "reports every marker the emitter writes over the round 20-25 header and URL shapes" }, "apifn.redactHeaders",
    { "x-ratelimit-remaining-tokens": fake("1499", "84") }, ["149984"], [], { context: { options: { base: BASE, redactHeaders: ["x-custom-credential"] } }, expect: PROVENANCE,
      status: "deferred", disposition: "SEC-7: dev masks a rate-limit count under a *tokens header name, which the capture test treats as a weak name, not a credential; whether a shared engine masks it is decided there" }),
  // Weak names never register their values, so the response registry keeps a later echo of them.
  apifn("capture/weak-names", { ...CAPTURE, test: "derives in linear time and registers only through the weak-name gate" }, "apifn.collect",
    { headers: { "x-auth-request-redirect": "https://a.example.test/cb?state=pending", "x-ratelimit-remaining-tokens": fake("1499", "84") } }, [], ["pending", "149984"], { expect: { unchanged: true } }),
];

// The collection runner's own redactor, released in @apifn/collections 0.0.8 and unchanged on dev.
const RUN_REPORT = "RUN-010 + RUN-011: report shape and request/response capture with redaction/truncation";
const RUN_BODIES = "redacts sensitive request and response bodies";
const runnerCases = [
  apifn("runner/redact-headers", { ...RUNNER, source: "apifn:runner.test.ts", test: RUN_REPORT }, "apifn.runCollection", {
    request: { method: "GET", url: "http://localhost:3000/second", headers: { Authorization: `Bearer ${fake("test-", "env-key")}` } },
    response: { status: 200, headers: { "content-type": "application/json" }, body: "{}" },
  }, ["test-env-key"], [], { status: "shipped", context: { options: { redactHeaders: ["authorization"] } }, expect: { authorization: "[REDACTED]" } }),
  apifn("runner/redact-bodies", { ...RUNNER, source: "apifn:runner.test.ts", test: RUN_BODIES }, "apifn.runCollection", {
    request: {
      method: "POST", url: "http://localhost:3000/v1/first", headers: {},
      body: JSON.stringify({ email: "person@example.com", password: fake("test-", "password"), token: fake("test-", "request-token") }),
    },
    response: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ token: fake("test-", "response-token"), ok: true }) },
  }, ["test-password", "test-request-token", "test-response-token"], ["person@example.com"], { status: "shipped", expect: { requestBodyMarked: true } }),
];

const API80 = { source: "apifn:API-80", ref: "thyaravind/superfunctions-api-80-finish@36888df4e", file: "apifn/core/__tests__/redact-api60-report-fields.test.ts" };
const joinNames = [fake("test-", "first-header"), fake("test-", "second-header")];
const joined = "left field, right field";
const repairCases = [
  apifn("api80/header-join", { ...API80, test: "header-join-rebuilds-registered-credential" }, "apifn.redactHeaders",
    { [joinNames[0]]: "left field", [joinNames[1]]: "right field", "x-note": "safe note" },
    [{ text: joined, exact: true }, { path: "[REDACTED]", scoped: true, maskedAs: "[REDACTED]" }], ["safe note"],
    { context: { knownSecrets: [...joinNames, joined] } }),
  apifn("api80/basic-password", { ...API80, test: "free-text-basic-decoded-password-not-registered" }, "apifn.collect",
    { body: `sent bAsIc ${basic} upstream`, headers: { "content-type": "text/plain" } },
    [basic, { text: SV, exact: true }], ["upstream"]),
  apifn("api80/text-copy", { ...API80, test: "standalone-redact-body-derived-pieces-not-registered" }, "apifn.redactText",
    `echo ${SV}\npassword: ${SV}\nsafe note`, [{ text: SV, exact: true }], ["safe note"]),
];

export const apifnCases: RedactionCase[] = [
  ...shapeCases, ...configuredCases, ...combinationCases, ...urlCases, ...structuredCases, ...captureCases, ...runnerCases, ...repairCases,
  ...apifnApi80Cases, ...apifnFamilyCases, ...apifnFamilyPart2Cases, ...apifnFamilyPart3Cases, ...apifnReportCases,
];
