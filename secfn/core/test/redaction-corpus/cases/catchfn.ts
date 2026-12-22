import { MAX_ENTRY_BYTES } from "../../../../../catchfn/typescript/src/utils/serialization.js";
import { fake, type CaseBounds, type CaseContext, type CaseEntry, type HiddenSpec, type OptIn, type RedactionCase, type SafeSpec } from "../schema.js";

const DEV = { repository: "21nCo/superfunctions", ref: "dev@eef1c691d", file: "catchfn/typescript/test/redaction.test.ts" } as const;
const SOURCE = "catchfn:redaction.test.ts";
const PATTERNS = "catchfn:key-patterns";

function catchfn(
  id: string, test: string, entry: CaseEntry, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[] = [],
  extra: { context?: CaseContext; optIn?: OptIn; source?: string; bounds?: CaseBounds } = {},
): RedactionCase {
  const { source = SOURCE, ...rest } = extra;
  return { id: `catchfn/${id}`, origin: { ...DEV, source, test }, status: "shipped", product: "catchfn", entry, input, hidden, safe, ...rest };
}

/** Each four-digit group of `card` at its exact offset in `input`, using `occurrence` when those digits appeared earlier. */
function cardGroups(input: string, card: string): HiddenSpec[] {
  const cardStart = input.indexOf(card);
  if (cardStart === -1) throw new Error(`card ${card} not found in input`);
  const specs: HiddenSpec[] = [];
  for (const match of card.matchAll(/\d{4}/g)) {
    const group = match[0];
    const target = cardStart + match.index!;
    let occurrence = 0;
    for (let at = input.indexOf(group); at !== -1 && at < target; at = input.indexOf(group, at + 1)) occurrence += 1;
    specs.push(occurrence === 0 ? group : { text: group, occurrence });
  }
  return specs;
}

/** CatchFn's marker, which its byte-budget test requires in place of each number. */
const MARKER = "[REDACTED]";
const NESTED = "redacts sensitive keys in nested objects and arrays";
const BYTE_BUDGET = `stays within ${MAX_ENTRY_BYTES} bytes when redaction makes values longer`;
const CARDS = "masks card numbers";
const URLS = "redacts sensitive and custom query parameters";
const HEADERS = "redacts %s in any case";
const CARD_SINGLE_INPUT = "Card: 1234-5678-9012-3456";
const CARD_MULTIPLE_INPUT = "Cards: 1234567890123456 and 9876-5432-1098-7654";
const CARD_IN_OBJECT_NOTE = "paid with 4000 1234 5678 9010";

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
  catchfn("byte-budget-expanding", BYTE_BUDGET, "catchfn.redactObject",
    { build: () => ({ password: 0, token: 0, secret: 0, auth: 0, text: "x".repeat(20_000) }) },
    ["password", "token", "secret", "auth"].map((path) => ({ path, scoped: true as const, maskedAs: MARKER })),
    [{ text: "x".repeat(32), path: "text" }], { bounds: { maxOutputBytes: MAX_ENTRY_BYTES } }),
  catchfn("byte-budget-many-keys", BYTE_BUDGET, "catchfn.redactObject",
    { build: () => ({ many: Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`token${index}`, index])), filler: "y".repeat(9_000) }) },
    Array.from({ length: 150 }, (_, index) => ({ path: `many.token${index}`, scoped: true as const, maskedAs: MARKER })),
    [{ text: "y".repeat(32), path: "filler" }], { bounds: { maxOutputBytes: MAX_ENTRY_BYTES } }),
  catchfn("prototype-key", "redacts an own __proto__ key's contents without touching prototypes", "catchfn.redactObject",
    { build: () => JSON.parse(`{"__proto__":{"secret":"${fake("proto-", "hidden")}"},"note":"proto-kept"}`) }, ["proto-hidden"], [{ path: "note" }]),
  catchfn("url-field", NESTED, "catchfn.redactObject", { callbackUrl: `https://api.example.com/cb?token=${fake("url-field-", "secret")}&id=42` },
    ["url-field-secret"], ["id=42"]),
  ...KEY_PATTERNS.map(([key, optIn]) => catchfn(`key/${key.toLowerCase()}`, NESTED, "catchfn.redactObject",
    { [key]: `${key}-value-hidden`, note: "kept-note" }, [`${key}-value-hidden`], [{ path: "note" }], { source: PATTERNS, ...(optIn ? { optIn } : {}) })),
  // Each digit group is its own span too, so a partial mask (XXXX-XXXX-XXXX-3456) counts as a miss.
  catchfn("card-single", CARDS, "catchfn.redactString", CARD_SINGLE_INPUT, ["1234-5678-9012-3456", ...cardGroups(CARD_SINGLE_INPUT, "1234-5678-9012-3456")], ["Card:"], { optIn: "payment" }),
  catchfn("card-multiple", CARDS, "catchfn.redactString", CARD_MULTIPLE_INPUT,
    ["1234567890123456", ...cardGroups(CARD_MULTIPLE_INPUT, "1234567890123456"), "9876-5432-1098-7654", ...cardGroups(CARD_MULTIPLE_INPUT, "9876-5432-1098-7654")], ["Cards:"], { optIn: "payment" }),
  catchfn("card-in-object", CARDS, "catchfn.redactObject", { note: CARD_IN_OBJECT_NOTE },
    ["4000 1234 5678 9010", ...cardGroups(CARD_IN_OBJECT_NOTE, "4000 1234 5678 9010")], [], { optIn: "payment" }),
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
