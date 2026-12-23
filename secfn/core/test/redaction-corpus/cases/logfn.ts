import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { flatten, fragments, joinPath, readPath, serializedHolds } from "../evaluate.js";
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
  "long-separator": 6, "shared-prefix": 2, "no-at-sign": 8, "preview-email": 3, "preview-bearer": 3, "preview-password": 3,
};

/**
 * Cases on which the two dev runtimes hide different spans today. Each stays `deferred` with both
 * floors recorded (floor/logfn.json and floor/logfn-python.json) until the runtimes agree.
 */
export const RUNTIME_DISAGREEMENTS: ReadonlySet<string> = new Set<string>([]);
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
const SHORT_BASIC = Buffer.from("a:b").toString("base64");
const DIGEST_RESPONSE = fake("6629fae4", "9393a053", "97450978", "507c4ef1");
const DIGEST = `Proxy-Authorization: Digest username="Mufasa", realm="test realm", nonce="dcd98b", uri="/dir", response="${DIGEST_RESPONSE}"`;

const namedCases: RedactionCase[] = [
  logfn("keys-identities-credential-text", named("scrubs secret keys, identities and credential text without a configured stage"), {
    msg: `Authorization: Bearer a.b.c password=${fake("hid", "den")} contact=ada@example.com`,
    ctx: { password: fake("hunter", "2"), headers: { Authorization: `Basic ${fake("abc", "==")}`, Cookie: `session=${fake("cookie-", "val")}` }, nested: [{ api_key: fake("opa", "que"), refreshToken: fake("re", "fresh"), safe: "kept" }], tokenCount: 7 },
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
    { build: () => ({ msg: `sent Basic ${SHORT_BASIC}` }) }, [SHORT_BASIC], ["sent"]),
  logfn("authorization-aws4", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { msg: `authorization=AWS4-HMAC-SHA256 Credential=${fake("AK", "ID")}/20261113, Signature=${fake("fe5f80", "f77d5f")}` }, ["AKID", "fe5f80f77d5f"]),
  logfn("authorization-digest-spaced", named("masks whole Authorization header values for any scheme and short Basic credentials"),
    { msg: `Authorization: Digest username = "${fake("Mu", "fasa")}", response = "${fake("secret-", "response")}"\nnext line kept` }, ["Mufasa", "secret-response"], ["next line kept"]),
  logfn("errors-cycles", named("runs after custom stages, errors, serializers and cycles without mutating input"), {
    msg: "safe", ctx: { error: { $error: { name: "Error", message: `token=${fake("error-", "secret")}` } }, safe: "safe-kept", self: { $ref: "" } },
  }, ["error-secret"], [{ path: "ctx.safe" }]),
  logfn("quoted-json-fields", named("scrubs quoted JSON credential fields, including escaped quotes"), {
    msg: JSON.stringify({ password: fake("json-secret", '"tail'), token: fake("json-", "token"), authorization: `Basic ${fake("json-", "auth")}`, safe: "kept" }),
  }, ["json-secret", "tail", "json-token", "json-auth"], ['"safe":"kept"']),
  logfn("unterminated-json-quote", named("masks an unterminated quoted credential through the end of its line, including truncated body previews"),
    { msg: `{"password":"${fake("first", "word")} sensitivepart sensitivepart` }, ["firstword", "sensitivepart"]),
  logfn("unterminated-single-quote", named("masks an unterminated quoted credential through the end of its line, including truncated body previews"),
    { msg: `token='${fake("first", " second")}\nnext line kept` }, ["first second"], ["next line kept"]),
  logfn("structural-keys-in-text", named("masks every structurally secret key in stringified bodies, previews and messages"),
    { msg: `login clientSecret=${fake("cs-", "private")} private_key: ${fake("pk-", "private")} USER_ID=uid-private id-token='${fake("it-", "private")}' pwd=${fake("pwd-", "private")} tokenizer=kept` },
    ["cs-private", "pk-private", "uid-private", "it-private", "pwd-private"], ["tokenizer=kept"]),
  logfn("structural-keys-in-body", named("masks every structurally secret key in stringified bodies, previews and messages"), {
    msg: "captured", ctx: { body: JSON.stringify({ clientSecret: fake("cs-", "private"), private_key: fake("pk-", "private"), userId: "uid-private", idToken: fake("it-", "private"), pwd: fake("pwd-", "private"), "client-secret": fake("kebab-", "private"), safe: "kept" }) },
  }, ["cs-private", "pk-private", "uid-private", "it-private", "pwd-private", "kebab-private"], ['"safe":"kept"']),
  logfn("separator-keys-in-text", named("masks secret keys with leading or trailing separators like structured keys, keeping non-secret keys"),
    { msg: `form _password=${fake("lead-", "private")}&password_=${fake("trail-", "private")} _token: ${fake("csrf-", "private")} my_token=${fake("mine-", "kept")} tokenizer=${fake("tok-", "kept")} pass=${fake("pass-", "kept")}` },
    ["lead-private", "trail-private", "csrf-private"], [`my_token=${fake("mine-", "kept")}`, `tokenizer=${fake("tok-", "kept")}`, `pass=${fake("pass-", "kept")}`]),
  logfn("separator-keys-structured", named("masks secret keys with leading or trailing separators like structured keys, keeping non-secret keys"), {
    msg: "structured", ctx: { _password: fake("lead-", "private"), password_: fake("trail-", "private"), _token: fake("csrf-", "private"), " client-secret ": fake("spaced-", "private"), my_token: fake("mine-", "kept"), tokenizer: fake("tok-", "kept"), pass: fake("pass-", "kept") },
  }, ["lead-private", "trail-private", "csrf-private", "spaced-private"], [{ path: "ctx.my_token" }, { path: "ctx.tokenizer" }, { path: "ctx.pass" }]),
  logfn("exact-path-opt-ins", named("uses exact immutable JSON Pointer leaf opt-ins inherited by children"), {
    msg: "safe", userId: "allowed-user", tenantId: "private-tenant",
    ctx: { safe: { token: fake("public-", "token") }, unrelated: { token: fake("unrelated-", "private") }, credentials: { token: fake("still-", "private") }, literal: { key: { token: fake("nested-", "private") } } },
  }, ["private-tenant", "unrelated-private", "still-private", "nested-private"], [{ path: "userId" }, { path: "ctx.safe.token" }],
  // The dev redactors name exact paths as dot paths; next names the same leaves as JSON Pointers (/userId, /ctx/safe/token).
  { context: { options: { redaction: { allowlist: ["userId", "safe.token"] } } } }),
  logfn("prototype-key-and-sink-copy", named("isolates sink mutation and preserves literal prototype keys and final byte bounds"),
    { build: () => ({ msg: "safe", ctx: JSON.parse(`{"password":"${fake("proto-", "sibling")}","__proto__":{"token":"${fake("prototype-", "secret")}"}}`) }) },
    ["proto-sibling", "prototype-secret"], ["safe"]),
  logfn("console-presets", named("emits only masked values through actual console presets and internal diagnostics"),
    { msg: `password=${fake("dev-", "secret")}`, ctx: { token: fake("dev-", "token") } }, ["dev-secret", "dev-token"]),
  logfn("console-diagnostic", named("emits only masked values through actual console presets and internal diagnostics"),
    { msg: "sink failed", ctx: { error: { $error: { name: "Error", message: `Authorization: Bearer ${fake("diagnostic.", "secret")}` } } } }, ["diagnostic.secret"], ["sink failed"]),
  logfn("http-after-pipeline", named("delivers final masked JSON over actual local HTTP alongside console output"),
    { msg: "Bearer header.payload.signature", ctx: { password: fake("after-", "pipeline") } }, ["header.payload.signature", "after-pipeline"]),
  logfn("whole-json-message", named("keeps a whole JSON message valid JSON, masking secrets as data, and falls back to text masking otherwise"),
    { msg: JSON.stringify({ password: fake("hunter", "2"), orderId: "order-123", nested: { apiKey: "k-one", items: [{ note: "token=t-one" }] } }) },
    ["hunter2", "k-one", "t-one"], ['"orderId":"order-123"']),
  logfn("json-body-string", named("keeps a whole JSON message valid JSON, masking secrets as data, and falls back to text masking otherwise"),
    { msg: "structured", ctx: { body: JSON.stringify({ cookie: `a=${fake("cookie-", "one")}`, orderId: "order-123" }) } }, ["cookie-one"], ['"orderId":"order-123"']),
  logfn("escaped-key-letter", named("decodes one escape layer: escaped key letters and JSON inside JSON strings are masked"),
    { msg: '{"pass\\u0077ord":"leak-w","x":"kept"}' }, ["leak-w"], ['"x":"kept"']),
  logfn("escaped-quote-value", named("decodes one escape layer: escaped key letters and JSON inside JSON strings are masked"),
    { msg: `{"token":"${fake("abc", '\\"def')}","x":"kept"}` }, ['abc\\"def'], ['"x":"kept"']),
  logfn("subclass-serialization", named("copies arrays and Error fields into plain data, so no custom serializer runs after the terminal policy"), {
    msg: "arrays", ctx: { items: { $subclass: { items: ["kept-one"], serialized: { password: fake("serializer-", "private") } } }, note: "kept-two" },
  }, ["serializer-private"], ["kept-one", { path: "ctx.note" }]),
  logfn("subclass-serialization-python", named("list, dict and scalar subclasses become plain data after the terminal policy",
    "logfn/python/tests/test_default_redaction.py"), {
    // The source's list subclass stores one value, iterates others and has its own text and pickle forms.
    msg: "subclasses", ctx: { items: { $subclass: { items: ["stored-only"], iterated: [{ password: fake("iter-", "private") }, "kept-three"], serialized: { password: fake("reduce-", "private") } } }, number: 7 },
  }, ["iter-private", "reduce-private"], ["kept-three", { path: "ctx.number" }]),
  logfn("cycles-prototype-key", { ...NEXT, source: "logfn:redact-cycles.test.ts", file: "logfn/typescript/src/pipeline/redact-cycles.test.ts",
    test: "redacts cyclic and prototype-key context without skipping the stage" },
  { build: () => {
    const ctx = JSON.parse(`{"__proto__":{"value":"password=${fake("cycle-", "secret")}"}}`) as Record<string, unknown>;
    ctx.email = "cycle-person@example.com";
    ctx.self = { $ref: "" };
    return { msg: `token=${fake("cycle-", "token")}`, ctx };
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

interface PathSpan {
  path: string;
  text: string;
}

function stringLeaves(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) value.forEach((item) => stringLeaves(item, into));
  else if (value && typeof value === "object" && !("$match" in value)) Object.values(value).forEach((item) => stringLeaves(item, into));
  return into;
}

function pathLeaves(value: unknown, path?: string, into: PathSpan[] = []): PathSpan[] {
  if (typeof value === "string") into.push({ path: path ?? "", text: value });
  else if (Array.isArray(value)) value.forEach((item, index) => pathLeaves(item, joinPath(path, String(index)), into));
  else if (value && typeof value === "object" && !("$match" in value)) {
    for (const [key, item] of Object.entries(value)) pathLeaves(item, joinPath(path, key), into);
  }
  return into;
}

/** Collects `$match.excludes` texts: the vector names them as text that must not appear. */
function excluded(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => excluded(item, into));
  else if (value && typeof value === "object") {
    const match = (value as { $match?: { excludes?: string[] } }).$match;
    if (match) into.push(...(match.excludes ?? []));
    else Object.values(value).forEach((item) => excluded(item, into));
  }
  return into;
}

/**
 * The event a vector's input becomes, at the paths its expected output uses: an `$error` is the
 * `{ name, message, stack, cause }` it redacts to, and caller layers merge under the call ctx.
 */
function projected(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(projected);
  if (!value || typeof value !== "object") return value;
  const error = (value as { $error?: Record<string, unknown> }).$error;
  if (error) return { ...error, ...(error.cause !== undefined ? { cause: projected(error.cause) } : {}) };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projected(item)]));
}

/** The input text the expected output replaces with the marker, at the same path; a value replaced whole gives its leaves. */
function replacedSpans(input: unknown, expected: unknown, marker: string, path?: string, into: PathSpan[] = []): PathSpan[] {
  if (expected === marker && input !== null && typeof input !== "string" && typeof input !== "boolean") {
    if (typeof input === "number") into.push({ path: path ?? "", text: String(input) });
    else for (const leaf of stringLeaves(input)) into.push({ path: path ?? "", text: leaf });
  } else if (typeof input === "string" && typeof expected === "string" && expected.includes(marker)) {
    const pieces = expected.split(marker);
    const spans: string[] = [];
    let cursor = 0;
    const aligned = pieces.every((piece, index) => {
      const at = index === pieces.length - 1 ? input.lastIndexOf(piece) : input.indexOf(piece, cursor);
      if (at < cursor || (index === 0 && at !== 0) || (index === pieces.length - 1 && at + piece.length !== input.length)) return false;
      if (index > 0 && at > cursor) spans.push(input.slice(cursor, at));
      cursor = at + piece.length;
      return true;
    });
    // When the expected text drops more than the marker covers (glued text), the words it no longer holds are the spans.
    for (const span of aligned ? spans : input.split(/[\s,;&#"'=:/@?{}\\]+/).filter((word) => word.length >= 3 && !expected.includes(word))) {
      into.push({ path: path ?? "", text: span });
    }
  } else if (input && expected && typeof input === "object" && typeof expected === "object") {
    for (const [key, value] of Object.entries(expected)) {
      replacedSpans((input as Record<string, unknown>)[key], value, marker, joinPath(path, key), into);
    }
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

/** A span, or when it is not distinctive (addresses sharing a domain), each of its parts that is. */
function checkable(span: string, text: string, marker: string, kept: string): string[] {
  if (span.length < 3 || span.includes(marker) || !text.includes(span) || kept.includes(span)) return [];
  if (distinctive(span, text)) return [span];
  const outside = text.split(span).join("\u0001");
  return fragments(span).filter((part) => !outside.includes(part) && !kept.includes(part) && distinctive(part, text));
}

const pathOverlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** Vector cases that hide nothing checkable, with the reason; every other vector case must hide at least one span. */
export const VECTORS_WITHOUT_HIDDEN: Record<string, string> = {};

/**
 * A vector's hidden spans are:
 * - every `absent` entry as an exact-output spec (independent of input offsets and fragments), plus the entry or
 *   its distinctive parts as ordinary spans, so a surviving fragment still counts;
 * - its `$match.excludes` texts and the input text its expected output replaces with the marker, checked
 *   globally when distinctive and not kept elsewhere, or scoped to its own path when an allowlisted copy
 *   survives elsewhere or the replaced value is short / shares a fragment with another field;
 * - every expected string that holds the marker, as the exact value of its output field, so a field that
 *   survives in part fails even when what is left is too short to check or is in the marker.
 * Expected strings with no marker that the input already holds are safe (by `{ path }` when at that exact path),
 * unless a hidden span is in them; an `absent` entry is looked for in their JSON-escaped form, as in the event.
 * Caller layers travel in the input as `$layers`, so their secrets are spans too.
 */
export function vectorCase(vector: Vector, defaultMarker: string): RedactionCase {
  const marker = typeof vector.options?.replacement === "string" ? vector.options.replacement : defaultMarker;
  const input = { ...vector.input, ...(vector.layers ? { $layers: vector.layers } : {}) };
  const layers = (vector.layers ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const event = projected({ ...vector.input, ctx: { ...layers.enrich, ...layers.base, ...layers.child, ...(vector.input.ctx as object | undefined) } });
  const text = flatten(input);
  const kept = stringLeaves(vector.expected).join("\u0000");

  const exactHidden: Array<{ text: string; exact: true }> = [...new Set(vector.absent ?? [])].map((entry) => ({ text: entry, exact: true as const }));
  const unscopedHidden = new Set<string>();
  const scopedHidden = new Map<string, { text: string; path: string; scoped: true }>();

  // An exact spec has no fragment checks, so the distinctive parts of each `absent` entry stay checked on their own.
  for (const span of [...(vector.absent ?? []), ...excluded(vector.expected)]) {
    for (const item of checkable(span, text, marker, kept)) unscopedHidden.add(item);
  }
  for (const { path, text: span } of replacedSpans(event, vector.expected, marker)) {
    if (!span || span.includes(marker) || marker.includes(span)) continue;
    if (span.length >= 3 && text.includes(span) && !kept.includes(span) && distinctive(span, text)) {
      unscopedHidden.add(span);
      continue;
    }
    const atInput = path ? readPath(input, path) : undefined;
    const atExpected = path ? readPath(vector.expected, path) : undefined;
    const scopeText = atInput === undefined ? undefined : typeof atInput === "string" ? atInput : flatten(atInput, { stacks: false });
    const expectedText = atExpected === undefined ? "" : typeof atExpected === "string" ? atExpected : flatten(atExpected, { stacks: false });
    if (scopeText !== undefined && scopeText.includes(span) && !expectedText.includes(span) && distinctive(span, scopeText)) {
      scopedHidden.set(`${path}\0${span}`, { text: span, path, scoped: true });
    }
    // The distinctive parts of a scoped span must still leave the whole output, not only its own field.
    for (const item of checkable(span, text, marker, kept)) unscopedHidden.add(item);
  }

  const masked = pathLeaves(vector.expected).filter((leaf) => leaf.text.includes(marker)).map(({ path, text: maskedAs }) => {
    if (readPath(vector.expected, path) !== maskedAs) throw new Error(`${vector.id}: no path names the masked field ${path}`);
    return { path, scoped: true as const, maskedAs };
  });
  const hidden: HiddenSpec[] = [...exactHidden, ...unscopedHidden, ...scopedHidden.values(), ...masked];
  const scopedList = [...scopedHidden.values()];
  const safe: SafeSpec[] = [];
  const seenSafe = new Set<string>();
  for (const { path, text: leaf } of pathLeaves(vector.expected)) {
    if (leaf.length < 3 || leaf.includes(marker) || leaf.startsWith("[")) continue;
    if (exactHidden.some((spec) => serializedHolds(leaf, spec.text)) || [...unscopedHidden].some((span) => leaf.includes(span))) continue;
    // A field under a key with an escaped dot or backslash is checked by its text, as its recorded floor label is.
    if (path && !path.includes("\\") && readPath(input, path) === leaf) {
      if (scopedList.some((spec) => pathOverlaps(path, spec.path) && leaf.includes(spec.text))) continue;
      if (!seenSafe.has(`path:${path}`)) {
        seenSafe.add(`path:${path}`);
        safe.push({ path });
      }
      continue;
    }
    if (!text.includes(leaf) || scopedList.some((spec) => leaf.includes(spec.text))) continue;
    if (!seenSafe.has(`text:${leaf}`)) {
      seenSafe.add(`text:${leaf}`);
      safe.push(leaf);
    }
  }
  return logfn(`vector/${vector.id}`, { ...DEV, source: "logfn:redaction-vectors.json", file: "logfn/typescript/conformance/redaction-vectors.json", test: vector.id },
    input, hidden, safe, vector.options ? { context: { options: { redaction: vector.options } } } : {});
}

const vectors = JSON.parse(readFileSync(VECTOR_PATHS[0]!, "utf8")) as { marker: string; vectors: Vector[] };

export const logfnCases: RedactionCase[] = [
  ...namedCases,
  ...FAMILIES.flatMap((family, index) => familyCases(family, SEED + index)),
  ...vectors.vectors.map((vector) => vectorCase(vector, vectors.marker)),
];
