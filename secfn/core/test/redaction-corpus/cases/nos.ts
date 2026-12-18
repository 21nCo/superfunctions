import { Buffer } from "node:buffer";

import { fake, type CaseOrigin, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

const NOS = { repository: "thyaravind/nos", ref: "main@0cdbb19e", file: "secret-scan.test.mjs" } as const;
const detector = (test: string): CaseOrigin => ({ ...NOS, source: "nos:secret-scan.test.mjs", test });
const negative = (test: string): CaseOrigin => ({ ...NOS, source: "nos:detection-only", test });

// Same runtime builders as the nos test file, so no committed literal matches a detector.
const randomish = (length: number, seed = 7): string => {
  const alphabet = "aZ3kQ9xW7pLm2NvB8cRt5YhJ";
  return Array.from({ length }, (_, i) => alphabet[(i * seed + 3) % alphabet.length]).join("");
};
const b64 = (text: string) => Buffer.from(text).toString("base64");
const b64url = (text: string) => Buffer.from(text).toString("base64url");
const webhookSecret = () => fake("wh", "sec_", randomish(32));
const githubToken = () => fake("gh", "s_", "abcdefghijklmnop");
const randomUuid = () => ["c7e71edc", "cab8", "45fc", "8ae5", "4d50f2453c32"].join("-").replace(/c/g, "d");
const jwt = (subject: string) => [b64url('{"alg":"HS256"}'), b64url(subject), b64url("signature")].join(".");

function nos(id: string, origin: CaseOrigin, line: () => string, hidden: () => HiddenSpec[], safe: SafeSpec[] = [], extra: Partial<RedactionCase> = {}): RedactionCase {
  // Hidden spans depend on runtime-built values, so they are resolved once when the module loads.
  return { id: `nos/${id}`, origin, status: "shipped", product: "nos", entry: "nos.detectSecrets", input: { build: line }, hidden: hidden(), safe, ...extra };
}

/** One positive case per detector line: the value each line carries must be flagged. */
const positives: Array<[string, string, () => string, () => string]> = [
  ["webhook-secret", "the detectors flag real-format and random-looking credentials", () => `const secret = "${webhookSecret()}";`, webhookSecret],
  ["github-token", "the detectors flag real-format and random-looking credentials", () => `remote: "${githubToken()}"`, githubToken],
  ["url-userinfo", "the detectors flag real-format and random-looking credentials", () => `url: "${fake("https://alice:", "hunter", "2", "@example.com/a/b.git")}"`, () => fake("hunter", "2")],
  ["basic-auth", "the detectors flag real-format and random-looking credentials", () => `headers: { authorization: "Basic ${b64("Aladdin:open sesame")}" }`, () => b64("Aladdin:open sesame")],
  ["base64-credentials", "the detectors flag real-format and random-looking credentials", () => `const encoded = "${b64("admin:hunter2")}";`, () => b64("admin:hunter2")],
  ["high-entropy-token", "the detectors flag real-format and random-looking credentials", () => `token = "${randomish(32)}"`, () => randomish(32)],
  ["uuid-under-token-name", "the detectors flag real-format and random-looking credentials", () => `const purchaseToken = "${randomUuid()}";`, randomUuid],
  ["bare-env-value", "the detectors flag real-format and random-looking credentials", () => `MINIO_ROOT_PASSWORD: ${randomish(20)}`, () => randomish(20)],
  ["json-client-secret", "the detectors flag real-format and random-looking credentials", () => `"client_secret": "${randomish(24, 5)}",`, () => randomish(24, 5)],
  ["jwt", "the detectors flag real-format and random-looking credentials", () => `const jwt = "${jwt('{"sub":"1"}')}";`, () => jwt('{"sub":"1"}')],
  ["private-key-header", "the detectors flag real-format and random-looking credentials", () => fake("-----BEGIN ", "RSA PRIVATE", " KEY-----"), () => fake("-----BEGIN ", "RSA PRIVATE", " KEY-----")],
  ["aws-access-key", "the detectors flag real-format and random-looking credentials", () => `id: "${fake("AK", "IA", "Q".repeat(16))}"`, () => fake("AK", "IA", "Q".repeat(16))],
  ["inline-docker-env", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `run: docker run -e MINIO_ROOT_PASSWORD=${randomish(16)} minio/minio`, () => randomish(16)],
  ["inline-cli-flag", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `cli --password=${randomish(18, 5)} --verbose`, () => randomish(18, 5)],
  ["trailing-comment", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `MINIO_ROOT_PASSWORD: ${randomish(20, 11)} # CI fixture`, () => randomish(20, 11)],
  ["long-line-past-chunk", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `{"pad":"${"p".repeat(5000)}","remote":"${githubToken()}"}`, githubToken],
  ["dotted-random", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `token: "${[randomish(11), randomish(11, 5), randomish(6, 11)].join(".")}"`, () => [randomish(11), randomish(11, 5), randomish(6, 11)].join(".")],
  ["signing-key", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `signingKey: "${randomish(24)}"`, () => randomish(24)],
  ["query-access-token", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `base + "&token=${randomish(18)}"`, () => randomish(18)],
  ["typed-default-param", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `def make_client(user_id: str, password="${randomish(18, 13)}"):`, () => randomish(18, 13)],
  ["long-jwt-across-chunk", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `{"pad":"${"p".repeat(3300)}","t":"${jwt(JSON.stringify({ sub: "x".repeat(900) }))}"}`, () => jwt(JSON.stringify({ sub: "x".repeat(900) }))],
  ["api-key-field", "the detectors flag real-format and random-looking credentials", () => `apiKey: "${randomish(40, 11)}"`, () => randomish(40, 11)],
  ["oauth-access-token", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `accessToken: "${fake("ya29", ".", randomish(36, 5))}"`, () => fake("ya29", ".", randomish(36, 5))],
  ["bare-key-field", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => `key: "${randomish(24, 13)}"`, () => randomish(24, 13)],
  ...([
    ["pgpassword", (v: string) => `PGPASSWORD: ${v}`, 16], ["dbpassword", (v: string) => `"dbpassword": "${v}"`, 18],
    ["githubtoken-env", (v: string) => `GITHUBTOKEN=${v}`, 19], ["sendgrid-key", (v: string) => `SENDGRID_KEY: "${v}"`, 17],
    ["openai-key-field", (v: string) => `openaiKey = "${v}"`, 21], ["typed-token", (v: string) => `const token: string = "${v}";`, 23],
    ["default-param", (v: string) => `function f(id: string, token = "${v}") {}`, 20], ["destructured-default", (v: string) => `const { id: userId, secret = "${v}" } = opts;`, 22],
    ["curl-token", (v: string) => `curl --token="${v}" https://api`, 25], ["cli-api-key", (v: string) => `cmd --api-key='${v}'`, 26],
    ["typed-union", (v: string) => `let password: Record<string, string> | null = "${v}";`, 27],
  ] as const).map(([id, line, length]): [string, string, () => string, () => string] =>
    [id, "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => line(randomish(length, 5)), () => randomish(length, 5)]),
  ["fetch-query-token", "the detectors read inline assignments, trailing comments, long lines and random dotted values", () => {
    const request = new URL("https://api.example.com/v1/items");
    request.searchParams.set("access_token", randomish(18, 17));
    return `fetch("${request.href}")`;
  }, () => randomish(18, 17)],
  ["card-key-secret-field", "a card and commit identify a map entry without changing credential detection", () => `"secret": "${fake("t_a12b3c4d", ":")}${"0123456789abcdef".repeat(2)}01234567"`, () => `t_a12b3c4d:${"0123456789abcdef".repeat(2)}01234567`],
];

const positiveCases = positives.map(([id, test, line, value]) => nos(id, detector(test), line, () => [value()]));

const longLines: Array<[string, () => string, string]> = [
  ["base64url-1mb", () => `"${Buffer.alloc(1_000_000, 7).toString("base64url")}"`, "BwcHBwcH"],
  ["hyphen-run", () => `"${"ab-".repeat(330_000)}"`, "ab-ab-ab-"],
  ["item-list", () => `"${Array.from({ length: 60_000 }, (_, i) => `item-name-${i}`).join(",")}"`, "item-name-1,"],
  ["typed-whitespace", () => `let token: string${" ".repeat(200_000)};`, "let token: string"],
  ["scheme-run", () => "://a:b".repeat(100_000), "://a:b://a:b"],
];
const longLineCases = longLines.map(([id, line, safe]) =>
  nos(`long-line-${id}`, detector("long lines stay fast (every quantifier is bounded)"), line, () => [], [safe], { bounds: { maxMs: 2_000 } }));

/** Scanner-only negative cases: fixture, template, path, identifier and allow-marker exclusions. Not output policy. */
const negatives: Array<[string, string, () => string]> = [
  ["fake-password", "obviously fake values, identifiers and non-secret names pass", () => `password: "test-password"`],
  ["fake-uuid-and-token", "obviously fake values, identifiers and non-secret names pass", () => `const id = "00000000-0000-4000-8000-000000000001"; const token = "test-app-account-token";`],
  ["example-api-key", "obviously fake values, identifiers and non-secret names pass", () => `apiKey: "example-api-key"`],
  ["fake-url-password", "obviously fake values, identifiers and non-secret names pass", () => `url: "${fake("postgres://app:test-password", "@localhost:5432/db")}"`],
  ["template-url-password", "obviously fake values, identifiers and non-secret names pass", () => `url: "${fake("https://x-access-token:${token}", "@github.com/a/b")}"`],
  ["random-author-name", "obviously fake values, identifiers and non-secret names pass", () => `authorName: "${randomish(20)}"`],
  ["project-key", "obviously fake values, identifiers and non-secret names pass", () => `"projectKey": "${fake("21nCo_", "super-functions")}"`],
  ["sha-digest", "obviously fake values, identifiers and non-secret names pass", () => `digest: "sha256:${"0123456789abcdef".repeat(4)}"`],
  ["env-reference", "obviously fake values, identifiers and non-secret names pass", () => "apiKey: process.env.API_KEY"],
  ["actions-template", "obviously fake values, identifiers and non-secret names pass", () => "password: ${{ secrets.MINIO_PASSWORD }}"],
  ["token-count", "obviously fake values, identifiers and non-secret names pass", () => `const tokenCount = ${fake("12345678", "90123456")};`],
  ["settings-key", "obviously fake values, identifiers and non-secret names pass", () => `const key = "${fake("user-settings-", "panel")}";`],
  ["error-identifier", "obviously fake values, identifiers and non-secret names pass", () => `throw new Error("missing_token_error");`],
  ["error-key-path", "obviously fake values, identifiers and non-secret names pass", () => `errorKey: "${fake("auth.token.", "expired")}"`],
  ["public-key", "obviously fake values, identifiers and non-secret names pass", () => `publicKey: "${randomish(40)}"`],
  ["idempotency-key", "obviously fake values, identifiers and non-secret names pass", () => `idempotencyKey: "${randomUuid()}"`],
  ["cache-key", "obviously fake values, identifiers and non-secret names pass", () => `cacheKey = "${randomish(20, 5)}"`],
  ["key-id", "obviously fake values, identifiers and non-secret names pass", () => `keyId: "${randomish(20, 13)}"`],
  ["tokenizer", "obviously fake values, identifiers and non-secret names pass", () => "const tokenizer = new Tokenizer();"],
  ["computed-token", "obviously fake values, identifiers and non-secret names pass", () => "token=computeToken(arg)"],
  ["runtime-webhook", "values built at runtime in the test pass", () => fake('const secret = "whsec', '_" + Buffer.from("test-secret").toString("base64");')],
  ["runtime-join", "values built at runtime in the test pass", () => 'const token = ["ghs", "abcdefghijklmnop"].join("_");'],
  ["runtime-template", "values built at runtime in the test pass", () => 'const remote = `ghs_${"a".repeat(36)}`;'],
  ["runtime-btoa", "values built at runtime in the test pass", () => 'const header = "Basic " + btoa("Aladdin:open sesame");'],
  ["runtime-uuid", "values built at runtime in the test pass", () => fake("const pass", "word = `minio-${crypto.randomUUID()}`;")],
  ["card-map-key", "a card and commit identify a map entry without changing credential detection", () => `"key": "${fake("t_a12b3c4d", ":")}${"0123456789abcdef".repeat(2)}01234567"`],
];
const negativeCases = negatives.map(([id, test, line]) =>
  nos(`detection-only-${id}`, negative(test), line, () => [], [line()], { group: "detection-only" }));

export const nosCases: RedactionCase[] = [...positiveCases, ...longLineCases, ...negativeCases];
