import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { flatten, fragments } from "../evaluate.js";
import { fake, type CaseContext, type CaseOrigin, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";
import { FAMILIES, sampleIndices, type Family } from "./logfn-generators.js";

const NEXT = { repository: "21nCo/super-functions.next", ref: "next@3258385847" } as const;
const DEV = { repository: "21nCo/superfunctions", ref: "dev@eef1c691d" } as const;
const TS_TEST = "logfn/typescript/src/core/default-redaction.test.ts";

/** Seed for every generated family; family `n` samples with `SEED + n`. */
export const SEED = 0x5ec11;
/** Cases kept per family, from its whole cross product. */
export const SAMPLE_SIZES: Record<string, number> = {
  "key-form": 40, "separator-escape": 40, "bmp-separator": 12, "nested-json": 10, "escape-layer": 12,
  "long-separator": 6, "shared-prefix": 2, "no-at-sign": 8, "preview-boundary": 8,
};

/**
 * Cases on which the two dev runtimes hide different spans today. Each stays `deferred` with both
 * floors recorded (floor/logfn.json and floor/logfn-python.json) until the runtimes agree.
 */
export const RUNTIME_DISAGREEMENTS: ReadonlySet<string> = new Set<string>(["logfn/subclass-serialization", "logfn/subclass-serialization-python"]);
const DISAGREEMENT = "SEC-7: the TypeScript and Python LogFn redactors hide different spans; both floors are recorded";

/** Every LogFn case is `intended`: the dev redactors are unreleased and next's default rules are not on dev yet. */
function logfn(
  id: string, origin: CaseOrigin, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[] = [],
  extra: { context?: CaseContext; family?: string; bounds?: RedactionCase["bounds"] } = {},
): RedactionCase {
  const caseId = `logfn/${id}`;
  const disagreement = RUNTIME_DISAGREEMENTS.has(caseId);
  return {
    id: caseId, origin, status: disagreement ? "deferred" : "intended", ...(disagreement ? { disposition: DISAGREEMENT } : {}),
    product: "logfn", entry: "logfn.redactEvent", input, hidden, safe, ...extra,
  };
}

const named = (test: string, file = TS_TEST): CaseOrigin => ({ ...NEXT, source: "logfn:default-redaction.test.ts", file, test });
const generated = (family: Family): CaseOrigin => ({ ...NEXT, source: `logfn:generated:${family.name}`, file: TS_TEST, test: family.test });

/** The seeded sample of one family; the ID suffix is the item's index in the whole cross product. */
export function familyCases(family: Family, seed: number): RedactionCase[] {
  const items = family.items();
  return sampleIndices(items.length, SAMPLE_SIZES[family.name] ?? 0, seed).map((index) => {
    const item = items[index]!;
    return logfn(`${family.name}/${index}`, generated(family), item.input, item.hidden, item.safe, { family: family.name });
  });
}

// Credential-shaped values are assembled at runtime from obviously fake parts.
const TOKEN = "ab12".repeat(10);
const SCHEME_JWT = fake("eyJ", "0ZXN0.e30.sig");
const BASIC = Buffer.from("test-user:test-password").toString("base64");
const DIGEST_RESPONSE = fake("6629fae4", "9393a053", "97450978", "507c4ef1");
const DIGEST = `Proxy-Authorization: Digest username="Mufasa", realm="test realm", nonce="dcd98b", uri="/dir", response="${DIGEST_RESPONSE}"`;

const namedCases: RedactionCase[] = [
  logfn("keys-identities-credential-text", named("scrubs secret keys, identities and credential text without a configured stage"), {
    msg: "Authorization: Bearer a.b.c password=hidden contact=ada@example.com",
    ctx: { password: "hunter2", headers: { Authorization: "Basic abc==", Cookie: "session=cookie-val" }, nested: [{ api_key: "opaque", refreshToken: "refresh", safe: "kept" }], tokenCount: 7 },
    userId: "private-user", tenantId: "private-tenant",
  }, ["a.b.c", "hidden", "ada@example.com", "hunter2", "abc==", "cookie-val", "opaque", "refresh", "private-user", "private-tenant"],
  [{ path: "ctx.nested.0.safe" }, { path: "ctx.tokenCount" }]),
  logfn("prose-scheme-words", named("keeps auth scheme words in ordinary prose while masking credential-shaped tokens"), {
    msg: "Basic plan selected; Bearer of bad news; basic authentication enabled", ctx: { note: "Upgrade from Basic tier" },
  }, [], ["Basic plan selected; Bearer of bad news; basic authentication enabled", { path: "ctx.note" }]),
  logfn("scheme-credential-tokens", named("keeps auth scheme words in ordinary prose while masking credential-shaped tokens"),
    { build: () => ({ msg: `sent Bearer ${SCHEME_JWT} and Basic ${BASIC}` }) }, [SCHEME_JWT, BASIC], ["sent"]),
  logfn("authorization-token-scheme", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { build: () => ({ msg: `Authorization: Token ${TOKEN}` }) }, [TOKEN]),
  logfn("authorization-digest", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { build: () => ({ msg: DIGEST }) }, ["Mufasa", "dcd98b", DIGEST_RESPONSE]),
  logfn("short-basic", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { msg: "sent Basic YTpi" }, ["YTpi"], ["sent"]),
  logfn("authorization-aws4", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { msg: "authorization=AWS4-HMAC-SHA256 Credential=AKID/20261113, Signature=fe5f80f77d5f" }, ["AKID", "fe5f80f77d5f"]),
  logfn("authorization-digest-spaced", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { msg: 'Authorization: Digest username = "Mufasa", response = "secret-response"\nnext line kept' }, ["Mufasa", "secret-response"], ["next line kept"]),
  logfn("errors-cycles", named("runs after custom stages, errors, serializers and cycles without mutating input"), {
    msg: "safe", ctx: { error: { $error: { name: "Error", message: "token=error-secret" } }, safe: "safe-kept", self: { $ref: "" } },
  }, ["error-secret"], [{ path: "ctx.safe" }]),
  logfn("quoted-json-fields", named("scrubs quoted JSON credential fields, including escaped quotes"), {
    msg: JSON.stringify({ password: 'json-secret"tail', token: "json-token", authorization: "Basic json-auth", safe: "kept" }),
  }, ["json-secret", "tail", "json-token", "json-auth"], ['"safe":"kept"']),
  logfn("unterminated-json-quote", named("masks an unterminated quoted credential through the end of its line, including truncated body previews"),
    { msg: '{"password":"firstword sensitivepart sensitivepart' }, ["firstword", "sensitivepart"]),
  logfn("unterminated-single-quote", named("masks an unterminated quoted credential through the end of its line, including truncated body previews"),
    { msg: "token='first second\nnext line kept" }, ["first second"], ["next line kept"]),
  logfn("structural-keys-in-text", named("masks every structurally secret key in stringified bodies, previews and messages"),
    { msg: "login clientSecret=cs-private private_key: pk-private USER_ID=uid-private id-token='it-private' pwd=pwd-private tokenizer=kept" },
    ["cs-private", "pk-private", "uid-private", "it-private", "pwd-private"], ["tokenizer=kept"]),
  logfn("structural-keys-in-body", named("masks every structurally secret key in stringified bodies, previews and messages"), {
    msg: "captured", ctx: { body: JSON.stringify({ clientSecret: "cs-private", private_key: "pk-private", userId: "uid-private", idToken: "it-private", pwd: "pwd-private", "client-secret": "kebab-private", safe: "kept" }) },
  }, ["cs-private", "pk-private", "uid-private", "it-private", "pwd-private", "kebab-private"], ['"safe":"kept"']),
  logfn("separator-keys-in-text", named("masks secret keys with leading or trailing separators like structured keys, keeping non-secret keys"),
    { msg: "form _password=lead-private&password_=trail-private _token: csrf-private my_token=mine-kept tokenizer=tok-kept pass=pass-kept" },
    ["lead-private", "trail-private", "csrf-private"], ["my_token=mine-kept", "tokenizer=tok-kept", "pass=pass-kept"]),
  logfn("separator-keys-structured", named("masks secret keys with leading or trailing separators like structured keys, keeping non-secret keys"), {
    msg: "structured", ctx: { _password: "lead-private", password_: "trail-private", _token: "csrf-private", " client-secret ": "spaced-private", my_token: "mine-kept", tokenizer: "tok-kept", pass: "pass-kept" },
  }, ["lead-private", "trail-private", "csrf-private", "spaced-private"], [{ path: "ctx.my_token" }, { path: "ctx.tokenizer" }, { path: "ctx.pass" }]),
  logfn("exact-path-opt-ins", named("uses exact immutable JSON Pointer leaf opt-ins inherited by children"), {
    msg: "safe", userId: "allowed-user", tenantId: "private-tenant",
    ctx: { safe: { token: "public-token" }, unrelated: { token: "unrelated-private" }, credentials: { token: "still-private" }, literal: { key: { token: "nested-private" } } },
  }, ["private-tenant", "unrelated-private", "still-private", "nested-private"], [{ path: "userId" }, { path: "ctx.safe.token" }],
  // The dev redactors name exact paths as dot paths; next names the same leaves as JSON Pointers (/userId, /ctx/safe/token).
  { context: { options: { redaction: { allowlist: ["userId", "safe.token"] } } } }),
  logfn("prototype-key-and-sink-copy", named("isolates sink mutation and preserves literal prototype keys and final byte bounds"),
    { build: () => ({ msg: "safe", ctx: JSON.parse('{"password":"proto-sibling","__proto__":{"token":"prototype-secret"}}') }) },
    ["proto-sibling", "prototype-secret"], ["safe"]),
  logfn("console-presets", named("emits only masked values through actual console presets and internal diagnostics"),
    { msg: "password=dev-secret", ctx: { token: "dev-token" } }, ["dev-secret", "dev-token"]),
  logfn("console-diagnostic", named("emits only masked values through actual console presets and internal diagnostics"),
    { msg: "sink failed", ctx: { error: { $error: { name: "Error", message: "Authorization: Bearer diagnostic.secret" } } } }, ["diagnostic.secret"], ["sink failed"]),
  logfn("http-after-pipeline", named("delivers final masked JSON over actual local HTTP alongside console output"),
    { msg: "Bearer header.payload.signature", ctx: { password: "after-pipeline" } }, ["header.payload.signature", "after-pipeline"]),
  logfn("whole-json-message", named("keeps a whole JSON message valid JSON, masking secrets as data, and falls back to text masking otherwise"),
    { msg: JSON.stringify({ password: "hunter2", orderId: "order-123", nested: { apiKey: "k-one", items: [{ note: "token=t-one" }] } }) },
    ["hunter2", "k-one", "t-one"], ['"orderId":"order-123"']),
  logfn("json-body-string", named("keeps a whole JSON message valid JSON, masking secrets as data, and falls back to text masking otherwise"),
    { msg: "structured", ctx: { body: JSON.stringify({ cookie: "a=cookie-one", orderId: "order-123" }) } }, ["cookie-one"], ['"orderId":"order-123"']),
  logfn("escaped-key-letter", named("decodes one escape layer: escaped key letters and JSON inside JSON strings are masked"),
    { msg: '{"pass\\u0077ord":"leak-w","x":"kept"}' }, ["leak-w"], ['"x":"kept"']),
  logfn("escaped-quote-value", named("decodes one escape layer: escaped key letters and JSON inside JSON strings are masked"),
    { msg: '{"token":"abc\\"def","x":"kept"}' }, ['abc\\"def'], ['"x":"kept"']),
  logfn("subclass-serialization", named("copies arrays and Error fields into plain data, so no custom serializer runs after the terminal policy"), {
    msg: "arrays", ctx: { items: { $subclass: { items: ["kept-one"], serialized: { password: "serializer-private" } } }, note: "kept-two" },
  }, ["serializer-private"], ["kept-one", { path: "ctx.note" }]),
  logfn("subclass-serialization-python", named("list, dict and scalar subclasses become plain data after the terminal policy",
    "logfn/python/tests/test_default_redaction.py"), {
    msg: "subclasses", ctx: { mapping: { $subclass: { items: ["kept-three"], serialized: [{ password: "iter-private" }] } }, number: 7 },
  }, ["iter-private"], ["kept-three", { path: "ctx.number" }]),
  logfn("cycles-prototype-key", { ...NEXT, source: "logfn:redact-cycles.test.ts", file: "logfn/typescript/src/pipeline/redact-cycles.test.ts",
    test: "redacts cyclic and prototype-key context without skipping the stage" },
  { build: () => {
    const ctx = JSON.parse('{"__proto__":{"value":"password=cycle-secret"}}') as Record<string, unknown>;
    ctx.email = "cycle-person@example.com";
    ctx.self = { $ref: "" };
    return { msg: "token=cycle-token", ctx };
  } }, ["cycle-secret", "cycle-person@example.com", "cycle-token"], ["self"]),
];

interface Vector {
  id: string;
  options?: Record<string, unknown>;
  layers?: Record<string, unknown>;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
  absent?: string[];
}

/** The dev conformance vectors, read from the TypeScript copy; the Python copy must be byte-identical. */
export const VECTOR_PATHS = ["typescript/conformance/redaction-vectors.json", "python/tests/conformance/redaction-vectors.json"]
  .map((path) => fileURLToPath(new URL(`../../../../../logfn/${path}`, import.meta.url)));

function stringLeaves(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) value.forEach((item) => stringLeaves(item, into));
  else if (value && typeof value === "object" && !("$match" in value)) Object.values(value).forEach((item) => stringLeaves(item, into));
  return into;
}

/** The input text an expected string replaced with the marker, at the same path in input and expected. */
function replacedSpans(input: unknown, expected: unknown, marker: string, into: string[] = []): string[] {
  if (typeof input === "string" && typeof expected === "string" && expected.includes(marker)) {
    const pieces = expected.split(marker);
    let cursor = 0;
    pieces.forEach((piece, index) => {
      const at = index === pieces.length - 1 ? input.lastIndexOf(piece) : input.indexOf(piece, cursor);
      if (at < cursor || (index === 0 && at !== 0)) return;
      if (index > 0 && at > cursor) into.push(input.slice(cursor, at));
      cursor = at + piece.length;
    });
  } else if (input && expected && typeof input === "object" && typeof expected === "object") {
    for (const [key, value] of Object.entries(expected)) replacedSpans((input as Record<string, unknown>)[key], value, marker, into);
  }
  return into;
}

/** A span the floor can check: each delimited part has three or more characters and occurs only inside it. */
function distinctive(span: string, text: string): boolean {
  const parts = span.split(/[\s,;&#"'=:/@?]+/).filter(Boolean);
  if (parts.length > 1 && parts.some((part) => part.length < 3)) return false;
  const outside = text.split(span).join("\u0001");
  return !fragments(span).some((part) => outside.includes(part));
}

/**
 * A vector's hidden spans are its `absent` texts and the input text its expected output replaces with the
 * marker; expected strings with no marker that the input already holds are safe.
 */
function vectorCase(vector: Vector, marker: string): RedactionCase {
  const text = flatten(vector.input);
  const hidden = [...new Set([...(vector.absent ?? []), ...replacedSpans(vector.input, vector.expected, marker)])]
    .filter((span) => text.includes(span) && distinctive(span, text));
  const safe = [...new Set(stringLeaves(vector.expected))]
    .filter((leaf) => leaf.length >= 3 && !leaf.includes(marker) && !leaf.startsWith("[") && text.includes(leaf) && !hidden.some((span) => leaf.includes(span)));
  const options = { ...(vector.options ? { redaction: vector.options } : {}), ...(vector.layers ? { layers: vector.layers } : {}) };
  return logfn(`vector/${vector.id}`, { ...DEV, source: "logfn:redaction-vectors.json", file: "logfn/typescript/conformance/redaction-vectors.json", test: vector.id },
    vector.input, hidden, safe, Object.keys(options).length ? { context: { options } } : {});
}

const vectors = JSON.parse(readFileSync(VECTOR_PATHS[0]!, "utf8")) as { marker: string; vectors: Vector[] };

export const logfnCases: RedactionCase[] = [
  ...namedCases,
  ...FAMILIES.flatMap((family, index) => familyCases(family, SEED + index)),
  ...vectors.vectors.map((vector) => vectorCase(vector, vectors.marker)),
];
