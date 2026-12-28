import { runInNewContext } from "node:vm";

import { fake, type CaseOrigin, type CaseStatus, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

const DEV = { repository: "21nCo/superfunctions", ref: "dev@adeb479e0" } as const;
const GAPS = { repository: "21nCo/superfunctions", ref: "21nfellow/sfns-383-gap-closures@54d97f7e6", file: "packages/oauth-core/src/__tests__/redaction-gaps.test.ts" } as const;
const TESTS = "packages/oauth-core/src/__tests__/";

type Extra = Partial<Pick<RedactionCase, "context" | "bounds" | "family" | "disposition" | "expect">>;

function oauth(
  id: string,
  origin: CaseOrigin,
  status: CaseStatus,
  input: unknown,
  hidden: HiddenSpec[],
  safe: SafeSpec[] = [],
  extra: Extra = {},
): RedactionCase {
  return { id: `oauth/${id}`, origin, status, product: "oauth", entry: "oauth.redactOAuthValue", input, hidden, safe, ...extra };
}

const unit = (test: string): CaseOrigin => ({ ...DEV, source: "oauth:redaction.test.ts", file: `${TESTS}redaction.test.ts`, test });
const core = (test: string): CaseOrigin => ({ ...DEV, source: "oauth:oauth-core.test.ts", file: "packages/oauth-core/tests/oauth-core.test.ts", test });
const entry = (test: string): CaseOrigin => ({ ...DEV, source: "oauth:redaction-entry.test.ts", file: `${TESTS}redaction-entry.test.ts`, test });
const gap = (test: string): CaseOrigin => ({ ...GAPS, source: "oauth:redaction-gaps.test.ts", test });
const stress = (test: string): CaseOrigin => ({ ...GAPS, source: "oauth:stress", test });
const card = (source: string, id: string, test?: string): CaseOrigin => ({ ...DEV, source, card: id, ...(test ? { test } : {}) });
const family = (name: string): CaseOrigin => ({ ...DEV, source: `oauth:SFNS-383:${name}`, card: "SFNS-383", test: name, reconstructed: true });

const ACCESS = "test-access-token";
const LINK = "test-link-token";
const STATE = "test-state";
const CODE = "test-oauth-code";
const PASSWORD = "test-password";
const API_KEY = "test-api-key";
const ONE_MB = 1024 * 1024;

const unitCases: RedactionCase[] = [
  oauth("nested-credentials", unit("redacts nested credentials and sensitive URL parameters"), "shipped", {
    accessToken: ACCESS,
    nested: { code_verifier: "test-code-verifier", state: STATE, apiKey: API_KEY, "x-api-key": "test-prefixed-api-key", safe: "visible" },
    url: `https://client.example/callback?code=${CODE}&state=test-url-state&x-api-key=test-url-api-key&view=ok`,
  }, [{ path: "accessToken" }, { path: "nested.code_verifier" }, { path: "nested.state" }, { path: "nested.apiKey" },
    { path: "nested.x-api-key" }, CODE, "test-url-state", "test-url-api-key"], ["visible", "view=ok"]),
  oauth("caller-marker", unit("supports a caller-owned marker without rewriting literal redaction text"), "shipped", {
    accessToken: ACCESS, literal: "the application returned [REDACTED]", detail: "Authorization: Bearer test-bearer-token",
  }, [{ path: "accessToken" }, "test-bearer-token"], ["the application returned [REDACTED]"], {
    context: { options: { redactionMarker: "${MCPFN_SECRET}" } },
    expect: { marked: { accessToken: "${MCPFN_SECRET}", detail: "Authorization: ${MCPFN_SECRET}" } },
  }),
  oauth("bounded-collections", unit("bounds diagnostic collections and strings"), "shipped",
    { values: [1, 2, 3], text: "abcdef" }, [{ path: "text", text: "def" }], ["abc"], { context: { options: { maxArrayEntries: 2, maxStringLength: 3 } } }),
  oauth("object-entry-cap-getter", unit("bounds plain-object entries before reading values beyond the cap"), "shipped", {
    build: () => ({ first: "first-value", second: "second-value", get third(): never { throw new Error("object value read beyond the cap"); } }),
  }, [], ["first-value", "second-value"], { context: { options: { maxObjectEntries: 2 } } }),
  oauth("truncation-marker-collision", unit("does not overwrite a retained key when adding the truncation marker"), "shipped",
    { "[TRUNCATED]": "retained", first: "first-value", second: "dropped-value" }, [], ["retained", "first-value"], { context: { options: { maxObjectEntries: 2 } } }),
  oauth("public-discovery-metadata", unit("preserves public authorization discovery metadata"), "shipped", {
    authorizationServerMetadata: {
      authorization_endpoint: "https://login.example.com/authorize",
      token_endpoint: "https://login.example.com/token",
      token_endpoint_auth_methods_supported: ["none"],
    },
  }, [], ["https://login.example.com/authorize", "https://login.example.com/token", "none"]),
  oauth("query-and-fragment", unit("redacts credential-shaped query values and removes fragments"), "shipped",
    `https://client.example/callback?api_key=${API_KEY}&password=${PASSWORD}&view=ok#access_token=${ACCESS}&tab=details`,
    [API_KEY, PASSWORD, ACCESS], ["view=ok"]),
  oauth("raw-fragment", unit("redacts credential-shaped query values and removes fragments"), "shipped",
    "https://client.example/callback#test-raw-fragment", ["test-raw-fragment"], ["https://client.example/callback"]),
  oauth("app-scheme-query", unit("redacts credential-shaped query values and removes fragments"), "shipped",
    `com.example.app:/callback?code=${CODE}&view=ok`, [CODE], ["view=ok"]),
  oauth("error-text", unit("redacts credentials inside diagnostic error text"), "shipped",
    `request failed at https://client.example/callback?api_key=${API_KEY}#access_token=${ACCESS}; password=${PASSWORD}`,
    [API_KEY, ACCESS, PASSWORD], ["request failed at https://client.example/callback"]),
  oauth("scheme-bearer", unit("redacts credentials following authorization schemes"), "shipped",
    `request failed: Authorization: Bearer ${fake("fixture-", "bearer-value")}`, ["fixture-bearer-value"], ["request failed"]),
  oauth("scheme-basic", unit("redacts credentials following authorization schemes"), "shipped",
    `authorization=Basic ${fake("fixture-", "basic-value")}`, ["fixture-basic-value"]),
  oauth("scheme-dpop", unit("redacts credentials following authorization schemes"), "shipped",
    `Proxy-Authorization: DPoP ${fake("fixture-", "proof-value")}`, ["fixture-proof-value"]),
  oauth("aws4-payload", unit("redacts complete multi-part authorization payloads"), "shipped",
    "Authorization: AWS4-HMAC-SHA256 Credential=fixture-access-key/scope, SignedHeaders=host;x-date, Signature=fixture-signature-value",
    ["fixture-access-key", "fixture-signature-value"]),
  oauth("digest-payload", unit("redacts complete multi-part authorization payloads"), "shipped",
    'Authorization: Digest username="fixture-user", realm="fixture-realm", response="fixture-digest-response"',
    ["fixture-user", "fixture-digest-response"]),
  oauth("typed-values", unit("preserves bounded diagnostic types and detects circular values"), "shipped", {
    build: () => {
      const circular: Record<string, unknown> = { safe: "visible" };
      circular.self = circular;
      return {
        map: new Map([["access_token", "test-map-token"], ["safe", "map-visible"]]),
        set: new Set(["set-visible", "password=test-set-password"]),
        date: new Date("2026-08-26T00:00:00.000Z"),
        // The stack is replaced so this case checks the message and fields the test asserts; the stack form is its own case.
        error: Object.assign(new Error("password=test-error-password"), { accessToken: "test-error-token", stack: "Error\n    at fixture" }),
        circular,
      };
    },
  }, ["test-map-token", "test-set-password", "test-error-password", "test-error-token"],
  ["map-visible", "set-visible", "2026-08-26T00:00:00.000Z", "visible"]),
];

const coreCases: RedactionCase[] = [
  oauth("quoted-delimiters", core("redacts complete quoted and delimiter-bearing credential values"), "shipped",
    `password="${fake("correct horse", " battery staple")}", client_secret="${fake("abc", "&def")}", token=ghi&jkl`,
    ["correct horse battery staple", "abc&def", "ghi&jkl"]),
  oauth("escaped-quotes", core("redacts quoted credentials containing escaped matching quotes"), "shipped",
    String.raw`password="${fake("pre", "fix")}\"suffix", client_secret='${fake("left", "\\'right")}'`, ["prefix", "suffix", "left", "right"]),
  oauth("punctuation-delimiters", core("redacts complete unquoted credentials across punctuation delimiters"), "shipped",
    "client_secret=abc,def; visible=yes; password=ghi;jkl", ["abc,def", "ghi;jkl"], ["visible=yes"]),
  oauth("unterminated-double", core("redacts unterminated quoted credentials through the end of the line"), "shipped",
    `password="${fake("secret", " suffix")}`, ["secret suffix"]),
  oauth("unterminated-single", core("redacts unterminated quoted credentials through the end of the line"), "shipped",
    `client_secret='${fake("left", " right")}`, ["left right"]),
];

const entryCases: RedactionCase[] = [
  oauth("browser-entry-relative", entry("exports only the redaction API through import and require"), "shipped",
    `/share#token=${LINK}`, [LINK], ["/share#token="]),
  oauth("root-entry-field", entry("still exports the createHash-based PKCE helpers and the redaction API"), "shipped",
    { token: LINK, view: "root-visible" }, [{ path: "token" }], ["root-visible"]),
];

const gapCases: RedactionCase[] = [
  oauth("gap-absolute-fragment", gap("removes the fragment of an absolute URL with a query"), "shipped",
    `https://app.test/share?id=1#token=${LINK}`, [LINK], ["https://app.test/share?id=1"]),
  oauth("gap-relative-fragment-pair", gap("redacts every credential in a relative URL fragment"), "intended",
    `/cb#access_token=${ACCESS}&state=${STATE}`, [ACCESS, STATE]),
  oauth("gap-hash-route", gap("redacts a hash-route callback fragment"), "intended",
    `/#/callback?code=${CODE}&state=${STATE}&view=ok`, [CODE, STATE], ["view=ok"]),
  oauth("gap-path-assignment", gap("keeps free-text redaction of the path and of non-form parameters"), "intended",
    `/share/token=${LINK}?view=ok`, [LINK], ["?view=ok"]),
  oauth("gap-encoded-redirect-url", gap("redacts encoded redirect values of URL objects and relative URLs"), "intended",
    { build: () => new URL(`https://app.test/cb?redirect=%2Fshare%23token%3D${LINK}`) }, [LINK]),
  oauth("gap-relative-double-encoded", gap("redacts encoded redirect values of URL objects and relative URLs"), "intended",
    `/cb?redirect=%252Fshare%2523token%253D${LINK}&view=ok`, [LINK], ["view=ok"]),
];

const sfns482Keys = ["code", "oauthCode", "oauthState", "authToken", "accessToken", "refreshToken", "idToken", "linkToken"];
const sfns482 = (test: string) => card("oauth:SFNS-482", "SFNS-482", test);
const sfns482Cases: RedactionCase[] = [
  oauth("sfns-482-fields", sfns482("code and camelCase credential keys as fields"), "intended",
    { ...Object.fromEntries(sfns482Keys.map((key) => [key, `test-${key.toLowerCase()}-value`])),
      statusCode: 401, errorCode: "invalid_grant", postcode: "SW1A 1AA", encode: "utf-8" },
    sfns482Keys.map((key) => ({ path: key })), ["401", "invalid_grant", "SW1A 1AA", "utf-8"]),
  // 0.2.2 already masks every key here in text except oauthCode, so those cases are shipped behavior.
  ...sfns482Keys.map((key) => oauth(`sfns-482-text-${key.toLowerCase()}`, sfns482("code and camelCase credential keys as key=value text"), key === "oauthCode" ? "intended" : "shipped",
    `callback failed ${key}=test-${key.toLowerCase()}-text statusCode=401 errorCode=invalid_grant`,
    [`test-${key.toLowerCase()}-text`], ["statusCode=401", "errorCode=invalid_grant"])),
  oauth("sfns-482-text-lookalikes", sfns482("look-alikes are kept"), "intended",
    "statusCode=401 errorCode=invalid_grant postcode=SW1A encode=utf-8", [], ["statusCode=401", "errorCode=invalid_grant", "postcode=SW1A", "encode=utf-8"]),
  oauth("sfns-482-escaped-authorization", sfns482("escaped authorization key"), "intended",
    "%61uthorization: Bearer test-escaped-auth", ["test-escaped-auth"]),
  oauth("sfns-482-escaped-proxy-authorization", sfns482("escaped proxy-authorization key"), "intended",
    "proxy%2Dauthorization: Bearer test-escaped-proxy", ["test-escaped-proxy"]),
  oauth("sfns-482-bare-percent", sfns482("a bare percent before a valid key"), "intended",
    "100%authorization: Bearer test-bare-percent", ["test-bare-percent"]),
  // An escaped letter or digit right before the key makes a different key (`x%41authorization`, `%31authorization`),
  // which SFNS-482 keeps readable, so these are safe controls.
  oauth("sfns-482-escaped-letter-before-key", sfns482("escaped letters or digits before the key"), "intended",
    "x%41authorization: fixture-letter-control", [], ["x%41authorization: fixture-letter-control"]),
  oauth("sfns-482-escaped-digit-before-key", sfns482("escaped letters or digits before the key"), "intended",
    "%31authorization: fixture-digit-control", [], ["%31authorization: fixture-digit-control"]),
  // URL parsing decodes a query key once, the final decode a key gets: `%61uthorization` reads as `authorization`.
  // A twice-escaped `%2561uthorization` stays a different key after that decode, as SFNS-482 keeps it.
  oauth("sfns-482-final-decode-layer", sfns482("the final allowed decode layer"), "intended",
    "https://app.test/cb?%61uthorization=Bearer%20test-final-layer&view=ok", ["test-final-layer"], ["view=ok"]),
];

const sfns485 = (test: string) => card("oauth:SFNS-485", "SFNS-485", test);
const sfns485Cases: RedactionCase[] = [
  oauth("sfns-485-relative-fragment-query", sfns485("relative URL with a query and fragment"), "intended",
    `/x?a=1#access_token=${ACCESS}&state=${STATE}`, [ACCESS, STATE], ["/x?a=1"]),
  oauth("sfns-485-relative-quoted", sfns485("relative URL quoted value"), "intended",
    '/cb?token="test-quoted value"&view=ok', ["test-quoted value"], ["view=ok"]),
  oauth("sfns-485-relative-userinfo", sfns485("relative URL embedded userinfo"), "intended",
    { build: () => `/go?next=https://test-user:${fake("test-", "userinfo-secret")}@host.test/` }, ["test-userinfo-secret"]),
  oauth("sfns-485-encoded-assignment", sfns485("a parameter that encodes its assignment"), "intended",
    `/cb?code%3D${CODE}`, [CODE]),
  oauth("sfns-485-encoded-redirect", sfns485("encoded redirect value"), "intended",
    `https://app.test/cb?redirect=%2Fshare%23token%3D${LINK}`, [LINK]),
  oauth("sfns-485-double-encoded-redirect", sfns485("double-encoded redirect value"), "intended",
    `https://app.test/cb?redirect=%252Fshare%2523token%253D${LINK}`, [LINK]),
];

const floor = (test: string) => card("oauth:shipped-floor", "SFNS-482", test);
const floorCases: RedactionCase[] = [
  oauth("floor-quoted-query-crossing-hash", floor("quoted query text crossing a hash"), "shipped",
    "see /cb?token='test-quoted#hash' now", ["test-quoted#hash"]),
  oauth("floor-mixed-basic-digest", floor("mixed Basic/Digest with continued response fields"), "shipped",
    'Authorization: Basic test-basic-part, Digest username="test-digest-user", response="test-digest-response"',
    ["test-basic-part", "test-digest-user", "test-digest-response"]),
  oauth("floor-keyless-relative", floor("keyless relative form"), "shipped",
    "/cb?test-keyless-segment&token=test-after-keyless", ["test-after-keyless"]),
  oauth("floor-colon-relative", floor("colon relative form"), "shipped",
    "/x?token:test-colon-token", ["test-colon-token"], ["/x?token:"]),
  oauth("floor-semicolon-relative", floor("semicolon relative form"), "shipped",
    "/reset;token=test-semicolon-token?next=/", ["test-semicolon-token"], ["/reset;token="]),
  oauth("floor-whitespace-glued-url", floor("a whitespace-glued absolute URL consuming its question mark"), "shipped",
    "https://app.test/cb ?token=test-glued-token", ["test-glued-token"]),
  oauth("floor-tab-in-authority", floor("a tab between authority slashes"), "shipped",
    { build: () => `https:/\t/test-user:${fake("test-", "tab-password")}@host.test/` }, ["test-tab-password"]),
];

const stressToken = "test-stress-token";
const stressCases: RedactionCase[] = [
  // The source input is all public: the value keeps its first 2,048 characters and ends with the truncation marker.
  oauth("stress-1mb-pairs", stress("redacts 1 MB of repeated a=b& pairs"), "shipped",
    { build: () => "a=b&".repeat(ONE_MB / 4) }, [], ["a=b&".repeat(512)],
    { bounds: { maxMs: 2_000, inputLength: ONE_MB }, expect: { truncatedAt: 2_048 } }),
  oauth("stress-1mb-percent-runs", stress("redacts 1 MB of %25 runs"), "shipped",
    { build: () => `https://app.test/cb?token=${stressToken}&redirect=${"%25".repeat(Math.floor(ONE_MB / 3))}` }, [stressToken], [],
    { bounds: { maxMs: 2_000, inputLength: ONE_MB } }),
  oauth("stress-128kb-key-runs", stress("redacts 128 KB runs of key or scheme characters"), "intended",
    { build: () => `password=${stressToken} ${"a-".repeat(64 * 1024)}` }, [stressToken], [], { bounds: { maxMs: 2_000, inputLength: 128 * 1024 } }),
  oauth("stress-64kb-separator-run", stress("redacts a 64 KB separator run"), "intended",
    { build: () => `token=${stressToken} a=b${" ".repeat(64 * 1024)}` }, [stressToken], [], { bounds: { maxMs: 2_000, inputLength: 64 * 1024 } }),
];

const families: Array<[string, unknown, HiddenSpec[], SafeSpec[]?]> = [
  ["assignment-key-run-hides-credential-suffix", "note-password=test-key-run-secret", ["test-key-run-secret"]],
  ["authorization-line-redaction-crosses-embedded-url", "Authorization: Bearer test-auth-line https://app.test/x?view=ok", ["test-auth-line"]],
  ["credential-value-lone-cr-fails-open-quadratic", "password=test-lone-cr\rnext=1", ["test-lone-cr"]],
  ["credential-value-terminator-weaker-than-base", "password=test-term;tail-part next=1", ["test-term;tail-part"]],
  ["credential-value-truncated-at-separator", "token=test-sep,arated-value", ["test-sep,arated-value"]],
  ["diagnostic-error-code-cross-realm", { build: () => Object.assign(runInNewContext('new Error("connect failed")') as Error, { code: "ECONNRESET" }) }, [], ["ECONNRESET", "connect failed"]],
  ["diagnostic-error-code-masked", { build: () => Object.assign(new Error("connect failed"), { code: "ECONNREFUSED", errno: -111 }) }, [], ["ECONNREFUSED", "-111"]],
  ["embedded-url-opaque-skips-text-redaction", "open data:text/plain,password=test-opaque-password", ["test-opaque-password"]],
  ["embedded-url-opaque-span-skips-path-assignments", "go to app:/cb;token=test-opaque-path-token now", ["test-opaque-path-token"]],
  ["embedded-url-trailing-scan-swallows-neighbour", "https://app.test/cb?token=test-trailing-token, view=ok", ["test-trailing-token"], ["view=ok"]],
  ["empty-public-assignment-consumes-credential-assignment", "note= password=test-after-empty", ["test-after-empty"]],
  ["hash-route-detection-splits-form-fragment", "/app#/cb?token=test-hash-route-token&tab=1", ["test-hash-route-token"]],
  ["malformed-utf8-replacement-width", "/cb?token=%E0%A4test-malformed-utf8", ["test-malformed-utf8"]],
  ["nested-percent-decode-invalid-utf8-replacement", "https://app.test/cb?redirect=%2Fx%3Ftoken%3D%FFtest-invalid-utf8", ["test-invalid-utf8"]],
  ["nested-percent-utf8-replacement", "https://app.test/cb?redirect=%2Fx%3Ftoken%3D%C3%A9test-utf8-secret", ["test-utf8-secret"]],
  ["nested-url-decode-layering", "https://app.test/cb?next=https%3A%2F%2Fother.test%2Fcb%3Ftoken%3Dtest-layered-token", ["test-layered-token"]],
  ["nested-url-encoding-throws-on-lone-surrogate", { build: () => "https://app.test/cb?next=%2Fx%3Ftoken%3Dtest-surrogate\uD800" }, ["test-surrogate"]],
  ["nested-url-malformed-utf8-replacement", "https://app.test/cb?next=%2Fx%3Ftoken%3Dtest-nested-malformed%E2%82", ["test-nested-malformed"]],

  ["relative-url-bypasses-free-text-redaction", "failed: /cb?password=test-relative-free-text", ["test-relative-free-text"]],
  ["relative-url-encoded-key-quoted-value", '/cb?pass%77ord="test-encoded-key quoted"', ["test-encoded-key quoted"]],
  ["relative-url-form-parameter-early-return", "/cb?view=ok&code=test-early-return-code", ["test-early-return-code"], ["view=ok"]],
  ["relative-url-quoted-glued-suffix-overmask", "/cb?token='test-glued'suffix&view=ok", ["test-glued"], ["view=ok"]],
  ["relative-url-skips-redaction", "/share#access_token=test-skips-token", ["test-skips-token"]],
  ["relative-url-splits-quoted-credentials", '/cb?token="test-split one&two"', ["test-split one&two"]],
  ["secret-field-getter-evaluated", { build: () => ({ visible: "getter-visible", get password(): never { throw new Error("secret getter read"); } }) }, [], ["getter-visible"]],
  ["twice-encoded-absolute-userinfo", "https://app.test/cb?next=https%253A%252F%252Fuser%253Atest-twice-password%2540host.test%252F", ["test-twice-password"]],
];

const familyCases = families.map(([name, input, hidden, safe]) =>
  oauth(`sfns-383-${name}`, family(name), "intended", input, hidden, safe ?? [], { family: name }));
// The tail sits past the default 2,048-character cut, so the bound is lifted: truncation is not redaction.
familyCases.push(oauth("sfns-383-nested-url-parameter-quadratic-scan", family("nested-url-parameter-quadratic-scan"), "intended",
  { build: () => `/cb?${"a=1&".repeat(16 * 1024)}token=test-quadratic-tail` }, ["test-quadratic-tail"], [],
  { family: "nested-url-parameter-quadratic-scan", context: { options: { maxStringLength: 1_000_000 } }, bounds: { maxMs: 2_000 } }));
// A public `failed:` assignment consumes the credential assignment after it.
familyCases.push(oauth("sfns-383-colon-prefix-consumes-assignment", family("empty-public-assignment-consumes-credential-assignment"), "intended",
  "callback failed: accessToken=test-colon-prefix-token", ["test-colon-prefix-token"], [], { family: "empty-public-assignment-consumes-credential-assignment" }));
// A public `Error:` assignment consumes the credential assignment after it, so 0.2.2 prints the password in every stack.
familyCases.push(oauth("sfns-383-error-stack-public-assignment", family("empty-public-assignment-consumes-credential-assignment"), "intended",
  { build: () => new Error("password=test-stack-password") }, ["test-stack-password"], [], { family: "empty-public-assignment-consumes-credential-assignment" }));

export const oauthCases: RedactionCase[] = [
  ...unitCases, ...coreCases, ...entryCases, ...gapCases, ...sfns482Cases, ...sfns485Cases, ...floorCases, ...stressCases, ...familyCases,
];
