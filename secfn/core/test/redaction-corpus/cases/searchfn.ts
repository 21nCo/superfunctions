import { fake, type CaseEntry, type CaseOrigin, type CaseStatus, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

// Test vectors come from `next`; the driver runs them against the released adapter redactor.
const NEXT = { repository: "21nCo/super-functions.next", ref: "next@7767cc5e8" } as const;
const unit = (test: string): CaseOrigin => ({ ...NEXT, source: "searchfn:redaction.test.ts", file: "searchfn/adapter-contracts/__tests__/redaction.test.ts", test });
const adapter = (name: string, test: string): CaseOrigin => ({ ...NEXT, source: "searchfn:adapter-tests", file: `searchfn/adapter-${name}/__tests__/${name}.test.ts`, test });
const form = (n: number, test: string): CaseOrigin => ({ repository: "21nCo/superfunctions", ref: "dev@adeb479e0", source: `searchfn:SFNS-319:form-${n}`, card: "SFNS-319", test });
const family = (name: string): CaseOrigin => ({ repository: "21nCo/superfunctions", ref: "dev@adeb479e0", source: `searchfn:SFNS-133:${name}`, card: "SFNS-133", test: name, reconstructed: true });

type Extra = Partial<Pick<RedactionCase, "bounds" | "disposition" | "family">>;

function searchfn(
  id: string, origin: CaseOrigin, status: CaseStatus, entry: "string" | "value", input: unknown,
  hidden: HiddenSpec[], safe: SafeSpec[] = [], extra: Extra = {},
): RedactionCase {
  const entryName: CaseEntry = entry === "string" ? "searchfn.redactSensitiveString" : "searchfn.redactSensitive";
  return { id: `searchfn/${id}`, origin, status, product: "searchfn", entry: entryName, input, hidden, safe, ...extra };
}

const PW = fake("pass", "word");
const pgUrl = (secret: string) => fake("postgres:", `//test-user:${secret}@example.test/app`);
const DEFERRED = { disposition: "SFNS-158: over-masking that prints no secret is deferred" };

const unitCases: RedactionCase[] = [
  searchfn("suffixed-connection-keys", unit("redacts suffixed connection secret keys without over-redacting unrelated fields"), "shipped", "value",
    { build: () => ({ pgConnectionString: pgUrl("test-pg-secret"), dbConnection: pgUrl("test-db-secret"), connectionTimeout: 5000 }) },
    ["test-pg-secret", "test-db-secret"], ["connectionTimeout", "5000"]),
  searchfn("nested-credentials", unit("redacts nested credentials while retaining operational fields and input"), "shipped", "value", {
    build: () => ({
      connectionTimeout: 5000, connectionPoolSize: 3,
      nested: [{ api_key: "test-api-secret", accessToken: "test-token-secret", passwordHash: "test-hash-secret" }],
      endpoint: fake("https:", "//test-user:test-endpoint-secret@example.test/path"),
      database: fake("postgresql:", "//test-user:test-database-secret@example.test/db"),
    }),
  }, ["test-api-secret", "test-token-secret", "test-hash-secret", "test-endpoint-secret", "test-database-secret"],
  ["example.test/path", "example.test/db", "connectionPoolSize"]),
  searchfn("error-fields", unit("sanitizes Error message, stack, cause and enumerable secret properties"), "shipped", "value", {
    build: () => {
      const error = Object.assign(new Error("password=test-outer-secret"), {
        cause: Object.assign(new Error("connection=test-inner-secret"), { apiKey: "test-cause-secret" }),
        pgConnectionString: "test-connection-secret",
        connectionTimeout: 100,
      });
      Object.defineProperty(error, "stack", { value: "Error: token=test-stack-secret", writable: true, configurable: true });
      return error;
    },
  }, ["test-outer-secret", "test-inner-secret", "test-cause-secret", "test-connection-secret", { path: "stack", text: "test-stack-secret" }], ["connectionTimeout"]),
  searchfn("cycles", unit("terminates cycles without treating repeated references as cycles"), "shipped", "value", {
    build: () => {
      const shared = { token: "test-shared-secret" };
      const cyclic: Record<string, unknown> = { shared, again: shared };
      cyclic.self = cyclic;
      cyclic.error = Object.assign(new Error("secret=test-error-secret"), { cause: cyclic });
      return cyclic;
    },
  }, ["test-shared-secret", "test-error-secret"]),
  ...([
    ["authorization-bearer", "Authorization: Bearer test-top-secret", ["test-top-secret"], ["Authorization: Bearer"]],
    ["access-token-query", "accessToken=test-top-secret&next=1", ["test-top-secret"], []],
    ["json-pair", `{"${PW}":"test-hunter","user":"ada"}`, ["test-hunter"], ['"user":"ada"']],
    ["quoted-with-spaces", `db_${PW}='two words; and more' tail`, ["two words; and more"], ["tail"]],
    ["quoted-delimiters", 'secret: "test-qa, test-qb; test-qc"', ["test-qa, test-qb; test-qc"], []],
    ["plain-assignment", `${PW}=test-plain-secret`, ["test-plain-secret"], []],
    ["unterminated-double", `${PW}="unterminated secret`, ["unterminated secret"], []],
    ["unterminated-single", "secret: 'test-open-quote", ["test-open-quote"], []],
    ["at-and-quote", `${PW}=pqr@test-aq'test-bq`, ["pqr@test-aq'test-bq"], []],
    ["ampersand-brace", `${PW}=abc&test-cd}ef`, ["abc&test-cd}ef"], []],
    ["interior-apostrophe", `${PW}=can'tguess next`, ["can'tguess"], ["next"]],
    ["glued-close", `${PW}="abc"supersecret next`, ["supersecret"], []],
    ["json-only-pair", `{"${PW}":"test-json-only"}`, ["test-json-only"], []],
  ] as const).map(([id, input, hidden, safe]) =>
    searchfn(`string-${id}`, unit("string redaction vectors"), "shipped", "string", input, [...hidden], [...safe])),
  searchfn("containers", unit("redacts the contents of URLs, Maps and Sets"), "shipped", "value", {
    build: () => ({
      endpoint: new URL(fake("https:", "//test-user:test-url-secret@example.test/search?q=x")),
      headers: new Map<string, unknown>([["authorization", "Bearer test-map-bearer"], ["accept", "token=test-map-text"]]),
      values: new Set([`${PW}=test-set-secret`]),
    }),
  }, ["test-url-secret", "test-map-bearer", "test-map-text", "test-set-secret"], ["example.test/search?q=x"]),
  searchfn("linear-hyphen-run", unit("redacts long hyphenated text in linear time"), "shipped", "string",
    { build: () => `${PW}=test-linear-secret ${"a-".repeat(80_000)}` }, ["test-linear-secret"], ["a-a-a-a-"], { bounds: { maxMs: 1_000, inputLength: 160_000 } }),
  searchfn("operational-keys-string", unit("leaves operational keys that merely contain a sensitive word"), "shipped", "string",
    "connectionTimeout=5000 tokenCount=3", [], ["connectionTimeout=5000", "tokenCount=3"]),
];

const adapterCases: RedactionCase[] = [
  searchfn("adapter-connection-keys", adapter("elasticsearch", "redacts connection secret keys without over-redacting connectionTimeout"), "shipped", "value",
    { build: () => ({ connection: fake("http:", "//test-user:test-adapter-secret@example.test"), dbConnection: "test-private-database", connectionTimeout: 5000 }) },
    ["test-adapter-secret", "test-private-database"], ["connectionTimeout"]),
  searchfn("adapter-error", adapter("meilisearch", "redacts Error instances instead of returning them unchanged"), "shipped", "value",
    { build: () => Object.assign(new Error("apiKey=test-meili-secret"), { connection: fake("http:", "//test-user:test-meili-conn@example.test") }) },
    ["test-meili-secret", "test-meili-conn"]),
  searchfn("adapter-postgres-error", adapter("postgres", "redacts Error instances before returning them"), "shipped", "value",
    { build: () => Object.assign(new Error(`${PW}=test-pg-error`), { connection: pgUrl("test-pg-conn") }) },
    ["test-pg-error", "test-pg-conn"]),
];

const formCases: RedactionCase[] = [
  searchfn("sfns-319-scheme-header", form(1, "authorization: Bearer|Basic|Token <cred>"), "intended", "string", "authorization: Token test-scheme-cred", ["test-scheme-cred"]),
  searchfn("sfns-319-scheme-assignment", form(1, "<sensitive key>=bearer <cred>"), "intended", "string", "api_key=bearer test-scheme-value", ["test-scheme-value"]),
  searchfn("sfns-319-scheme-word-value", form(1, "a secret whose value is literally basic"), "intended", "string", `${PW}=basic&q=1`, [{ text: "basic" }]),
  searchfn("sfns-319-folded-continuation", form(1, "folded continuation lines after a scheme word"), "intended", "string",
    "authorization: Bearer\n test-folded-cred", ["test-folded-cred"]),
  ...([
    ["empty-bracket", "token[]=test-bracket-a"], ["index-bracket", `${PW}[0]=test-bracket-b`], ["encoded-index", "api_key%5B0%5D=test-bracket-c"],
    ["encoded-word", `user%5B${PW}%5D=test-bracket-d`], ["lower-encoded", `user%5b${PW}%5d=test-bracket-e`], ["nested", "user[token][]=test-bracket-f"],
    ["scheme", "headers[authorization][0]=Bearer test-bracket-g"], ["json", `{"${PW}[0]":"test-bracket-h"}`],
    ["four-segments", "token[a][b][c][d]=test-bracket-i"],
  ] as const).map(([id, input]) =>
    searchfn(`sfns-319-bracket-${id}`, form(2, "sensitive key with up to four bracket segments"), "intended", "string", `https://search.test/?${input}&q=1`,
      [input.slice(input.lastIndexOf("test-bracket-"), input.lastIndexOf("test-bracket-") + 14)], ["q=1"])),
  searchfn("sfns-319-bracket-public-control", form(2, "non-sensitive bracketed keys stay readable"), "shipped", "string",
    "https://search.test/?items[0]=a&q=1", [], ["items[0]=a", "q=1"]),
  searchfn("sfns-319-bracket-five-segments", form(2, "more than four stacked bracket segments"), "deferred", "string",
    "https://search.test/?token[a][b][c][d][e]=test-bracket-deep", ["test-bracket-deep"], [], { disposition: "SFNS-158: more than four bracket segments is outside the closed set" }),
  searchfn("sfns-319-quoted-query", form(3, "quoted query value closes only at its matching quote"), "intended", "string",
    "https://search.test/?token='test-it's-quoted'&q=1", ["test-it's-quoted"], ["q=1"]),
  searchfn("sfns-319-quoted-fragment-unclosed", form(3, "with no valid close the mask runs to the end of the component"), "intended", "string",
    'https://search.test/#token="test-frag-quoted"tail&w=1', ['test-frag-quoted"tail']),
  searchfn("sfns-319-apostrophe-control", form(3, "readability: ?note=it's&q=1"), "shipped", "string",
    "https://search.test/?note=it's&q=1", [], ["note=it's", "q=1"]),
  searchfn("sfns-319-userinfo", form(4, "userinfo masks to the end of the authority"), "shipped", "string",
    { build: () => fake("https://test-user:", "test-userinfo-secret@search.test/x?view=ok") }, ["test-userinfo-secret"], ["view=ok"]),
  searchfn("sfns-319-callback-route-control", form(4, "fragment routes such as #/callback?state=ok stay readable"), "shipped", "string",
    "https://search.test/#/callback?state=ok", [], ["#/callback?state=ok"]),
  searchfn("sfns-319-linear-userinfo-schemes", form(5, "userinfo span with repeated tok=bearer& parts"), "intended", "string",
    { build: () => `https://${"tok=bearer&".repeat(8_192)}test-linear-user:test-linear-a@search.test/` }, ["test-linear-a"], [], { bounds: { maxMs: 1_000 } }),
  searchfn("sfns-319-linear-basic-run", form(5, "'token=basic; '.repeat(n)"), "intended", "string",
    { build: () => `${PW}=test-linear-b ${"token=basic; ".repeat(8_192)}` }, ["test-linear-b"], [], { bounds: { maxMs: 1_000 } }),
  searchfn("sfns-319-linear-basic-fragment", form(5, "its URL fragment form"), "intended", "string",
    { build: () => `https://search.test/?${PW}=test-linear-c#${"token=basic; ".repeat(8_192)}` }, ["test-linear-c"], [], { bounds: { maxMs: 1_000 } }),
  searchfn("sfns-319-linear-apostrophe-run", form(5, "'#token=\\'a' + \"&w=it's\".repeat(n)"), "intended", "string",
    { build: () => `https://search.test/#token='test-linear-d${"&w=it's".repeat(8_192)}` }, ["test-linear-d"], [], { bounds: { maxMs: 1_000 } }),
];

const familyCases: RedactionCase[] = ([
  ["searchfn-auth-scheme-redaction-leaks-secret-values", "string", "secret=token", [{ text: "token" }], [], "intended"],
  ["searchfn-query-container-redaction-skips-encoded-keys", "value", { build: () => new URLSearchParams(`user%5B${PW}%5D=test-container-secret&q=1`) },
    ["test-container-secret"], ["q=1"], "intended"],
  ["searchfn-redaction-fold-scan-quadratic", "string", { build: () => `authorization: Bearer test-fold-secret${"\n Bearer".repeat(16_384)}` },
    ["test-fold-secret"], [], "shipped"],
  ["searchfn-structured-redaction-masks-operational-keys", "value", { tokenCount: 37, tokenizer: "test-standard-tokenizer" }, [],
    ["37", "test-standard-tokenizer"], "deferred"],
  ["searchfn-url-fragment-redaction-copies-secret-prefix", "string", "https://search.test/#token='test-prefix-copy'", ["test-prefix-copy"], [], "intended"],
  ["searchfn-url-prepass-strips-embedded-userinfo-scheme", "string", { build: () => fake("see https://test-user:", "test-prepass-secret@search.test/?q=1") },
    ["test-prepass-secret"], ["q=1"], "shipped"],
  ["searchfn-url-query-key-route-truncation", "string", "https://search.test/?q=1&token=test-route-token#/route", ["test-route-token"], ["q=1", "#/route"], "shipped"],
  ["searchfn-url-redaction-rewrites-fragment-routes", "string", "https://search.test/#/callback?state=ok&view=1", [], ["#/callback?state=ok&view=1"], "intended"],
  ["searchfn-userinfo-span-quadratic-rescan", "string", { build: () => `https://${"a:".repeat(32_768)}test-rescan-secret@search.test/` },
    ["test-rescan-secret"], [], "shipped"],
] as const).map(([name, entry, input, hidden, safe, status]) => searchfn(`sfns-133-${name}`, family(name), status, entry, input, [...hidden], [...safe], {
  family: name,
  ...(status === "deferred" ? DEFERRED : {}),
  ...(name.endsWith("quadratic") || name.endsWith("rescan") ? { bounds: { maxMs: 1_000 } } : {}),
}));

/**
 * Cases the released redactor does not meet yet: their expectations come from the unreleased `next` helper or an
 * approved closed set. Every other non-deferred case is the released behavior.
 */
const UNRELEASED = new Set([
  "nested-credentials", "string-authorization-bearer", "string-access-token-query", "string-json-pair", "string-quoted-with-spaces",
  "string-unterminated-double", "string-quoted-delimiters", "string-json-only-pair", "containers", "sfns-319-scheme-header",
  "sfns-319-scheme-assignment", "sfns-319-folded-continuation", "sfns-319-bracket-empty-bracket", "sfns-319-bracket-index-bracket",
  "sfns-319-bracket-encoded-index", "sfns-319-bracket-encoded-word", "sfns-319-bracket-lower-encoded", "sfns-319-bracket-nested",
  "sfns-319-bracket-scheme", "sfns-319-bracket-json", "sfns-319-bracket-four-segments", "sfns-319-quoted-query",
  "sfns-133-searchfn-query-container-redaction-skips-encoded-keys", "sfns-133-searchfn-redaction-fold-scan-quadratic",
  "sfns-133-searchfn-url-query-key-route-truncation",
].map((id) => `searchfn/${id}`));

export const searchfnCases: RedactionCase[] = [...unitCases, ...adapterCases, ...formCases, ...familyCases].map((testCase) =>
  testCase.status === "deferred" ? testCase : { ...testCase, status: UNRELEASED.has(testCase.id) ? "intended" : "shipped" });
