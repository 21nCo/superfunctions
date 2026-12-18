import { fake, type CaseContext, type CaseEntry, type HiddenSpec, type OptIn, type RedactionCase, type SafeSpec } from "../schema.js";

const DEV = { repository: "21nCo/superfunctions", ref: "dev@eef1c691d", file: "catchfn/typescript/test/redaction.test.ts" } as const;
const SOURCE = "catchfn:redaction.test.ts";
const PATTERNS = "catchfn:key-patterns";

function catchfn(
  id: string, test: string, entry: CaseEntry, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[] = [],
  extra: { context?: CaseContext; optIn?: OptIn; source?: string } = {},
): RedactionCase {
  const { source = SOURCE, ...rest } = extra;
  return { id: `catchfn/${id}`, origin: { ...DEV, source, test }, status: "shipped", product: "catchfn", entry, input, hidden, safe, ...rest };
}

const groups = (card: string) => card.match(/\d{4}/g)!;
const NESTED = "redacts sensitive keys in nested objects and arrays";
const CARDS = "masks card numbers";
const URLS = "redacts sensitive and custom query parameters";
const HEADERS = "redacts %s in any case";

/** Every built-in key pattern; card and identity keys are product-context opt-ins. */
const KEY_PATTERNS: Array<[key: string, optIn?: OptIn]> = [
  ["password"], ["passwd"], ["pwd"], ["clientSecret"], ["refresh_token"], ["api-key"], ["accessKey"], ["authHeader"],
  ["credit_card", "payment"], ["cardNumber", "payment"], ["cvv", "payment"], ["ssn", "identity"], ["social_security", "identity"],
];

export const catchfnCases: RedactionCase[] = [
  catchfn("nested-arrays", NESTED, "catchfn.redactObject", {
    username: "example-user", password: "not-a-real-password", user: { name: "John", apiKey: fake("key-one-", "two-three") },
    items: [{ id: 1, secret: fake("value-", "one") }], accessToken: fake("xyz-seven-", "eight-nine"),
  }, ["not-a-real-password", "key-one-two-three", "value-one", "xyz-seven-eight-nine"], [{ path: "username" }, { path: "user.name" }, { path: "items.0.id" }]),
  catchfn("custom-field", "accepts custom patterns", "catchfn.redactObject", { publicData: "visible", customField: "hidden-value" },
    ["hidden-value"], [{ path: "publicData" }], { context: { options: { patterns: [/customField/i] } } }),
  catchfn("prototype-key", "redacts an own __proto__ key's contents without touching prototypes", "catchfn.redactObject",
    { build: () => JSON.parse(`{"__proto__":{"secret":"${fake("proto-", "hidden")}"},"note":"proto-kept"}`) }, ["proto-hidden"], [{ path: "note" }]),
  catchfn("url-field", NESTED, "catchfn.redactObject", { callbackUrl: `https://api.example.com/cb?token=${fake("url-field-", "secret")}&id=42` },
    ["url-field-secret"], ["id=42"]),
  ...KEY_PATTERNS.map(([key, optIn]) => catchfn(`key/${key.toLowerCase()}`, NESTED, "catchfn.redactObject",
    { [key]: `${key}-value-hidden`, note: "kept-note" }, [`${key}-value-hidden`], [{ path: "note" }], { source: PATTERNS, ...(optIn ? { optIn } : {}) })),
  // Each digit group is its own span too, so a partial mask (XXXX-XXXX-XXXX-3456) counts as a miss.
  catchfn("card-single", CARDS, "catchfn.redactString", "Card: 1234-5678-9012-3456", ["1234-5678-9012-3456", ...groups("1234-5678-9012-3456")], ["Card:"], { optIn: "payment" }),
  catchfn("card-multiple", CARDS, "catchfn.redactString", "Cards: 1234567890123456 and 9876-5432-1098-7654",
    ["1234567890123456", ...groups("1234567890123456"), "9876-5432-1098-7654", ...groups("9876-5432-1098-7654")], ["Cards:"], { optIn: "payment" }),
  catchfn("card-in-object", CARDS, "catchfn.redactObject", { note: "paid with 4000 1234 5678 9010" },
    ["4000 1234 5678 9010", ...groups("4000 1234 5678 9010")], [], { optIn: "payment" }),
  catchfn("url-query", URLS, "catchfn.redactUrl", { build: () => `https://api.example.com/data?id=123&token=${fake("abc-", "token")}&key=${fake("xyz-", "key")}` }, ["abc-token", "xyz-key"], ["id=123"]),
  catchfn("url-custom-query", URLS, "catchfn.redactUrl", "https://api.example.com?user_id=123&session=abc-session",
    ["abc-session"], ["user_id=123"], { context: { options: { params: ["session"] } } }),
  catchfn("url-userinfo", URLS, "catchfn.redactUrl", { build: () => fake("https://url-user:", "test-password@api.example.com/data?id=7") },
    ["url-user", "test-password"], ["id=7"]),
  catchfn("url-fragment", URLS, "catchfn.redactUrl", { build: () => `/callback#access_token=${fake("fragment-", "secret")}` }, ["fragment-secret"], ["/callback"]),
  catchfn("url-invalid", "keeps a plain relative path as is", "catchfn.redactUrl", "not-a-url", [], ["not-a-url"]),
  ...["authorization", "cookie", "set-cookie", "x-api-key", "x-auth-token", "x-access-token"].map((name) => catchfn(`header/${name}`, HEADERS, "catchfn.redactHeaders",
    { [name]: `${name}-lower-value`, [name.toUpperCase()]: `${name}-upper-value`, "content-type": "text/plain" },
    [`${name}-lower-value`, `${name}-upper-value`], [{ path: "content-type" }])),
];
