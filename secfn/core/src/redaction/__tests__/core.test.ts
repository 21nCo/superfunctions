import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

import { allCases } from "../../../test/redaction-corpus/cases/index.js";
import { evaluate, flatten, resolveCase } from "../../../test/redaction-corpus/evaluate.js";
import { readFloor } from "../../../test/redaction-corpus/floor-suite.js";
import { buildInput, fake, PRODUCTS, type RedactionCase } from "../../../test/redaction-corpus/schema.js";
import { createRedactionContext, DEFAULT_MARKER, redactText, type RedactionContext } from "../index.js";
import { privateKeyFindings } from "../rules/private-keys.js";
import { Work, WorkLimitError } from "../work.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** PEM armor lines, assembled at runtime so no committed line reads as a key header. */
const BEGIN_KEY = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
const END_KEY = ["-----END", "PRIVATE KEY-----"].join(" ");

/**
 * Corpus cases outside this engine's rule families (key names, escapes, provider tokens, private keys), by the issue
 * that owns their form. Each still misses its floor here; the check below fails when one starts to meet it, so the
 * list only shrinks.
 */
const DEFERRED: Record<string, readonly string[]> = {
  // URLs: userinfo, fragments, relative and encoded references, nested redirect targets.
  "SEC-15": [
    "oauth/raw-fragment", "oauth/sfns-485-relative-userinfo", "oauth/floor-tab-in-authority",
    "searchfn/sfns-319-userinfo", "searchfn/sfns-319-linear-userinfo-schemes",
    "searchfn/sfns-133-searchfn-url-prepass-strips-embedded-userinfo-scheme", "searchfn/sfns-133-searchfn-userinfo-span-quadratic-rescan",
    "nos/url-userinfo", "catchfn/url-userinfo",
    ...["007", "029", "051", "052", "053", "059", "061", "080", "081", "082", "094", "095", "096"].map((n) => `apifn/vectors/shape-${n}`),
    ...["001", "002", "003", "007", "010", "031", "032", "033", "034", "035"].map((n) => `apifn/vectors/structured-${n}`),
    "apifn/capture/url-011/no-base",
    "apifn/families/0919-matrix-parameter-kept", "apifn/families/1026-nested-host-port",
    "apifn/families/1093-matrix-among-many", "apifn/families/1339-component-union-work",
    "apifn/families/1656-key-word-value", "apifn/families/1698-token-no-element",
  ],
  // HTTP: header lines that fail closed to the line end, multipart form fields, decoded Basic pairs.
  "SEC-14": ["nos/base64-credentials", ...["036", "055", "099", "100", "106"].map((n) => `apifn/vectors/shape-${n}`)],
  // Structured values and output shapes: name/value objects and tuples, markup elements and attributes.
  "SEC-16": [
    ...["041", "042", "043", "054", "062", "063", "064", "065", "066", "067", "068", "069", "070", "073", "078", "079", "083", "084",
      "085", "086", "087", "088", "089", "090", "091", "093", "103", "104", "105", "108"].map((n) => `apifn/vectors/shape-${n}`),
    "apifn/vectors/configured-4",
    ...["022", "024", "025", "029"].map((n) => `apifn/vectors/structured-${n}`),
    "apifn/families/0741-start-tag-past-element-window", "apifn/families/1246-element-over-url-token",
    "apifn/families/1410-url-attribute-kept",
  ],
  // Identity: LogFn's email pattern after adversarial runs.
  "SEC-7": [
    ...["0", "9", "10", "16", "19", "21", "28"].map((n) => `logfn/no-at-sign/${n}`),
    "apifn/families/0860-tab-pair",
  ],
};
const deferred = new Map(Object.entries(DEFERRED).flatMap(([issue, ids]) => ids.map((id) => [id, issue] as const)));

/**
 * Cases where an unquoted value hidden up to the next whitespace also hides safe text glued after it (`state=ok&view=1`):
 * accepted, since that rule cannot show part of a value. Each still hides every floor span; SEC-38's exact boundary
 * rules give their safe text back, and the check below fails when one keeps it, so the list only shrinks.
 */
const OVER_HIDDEN: Record<string, readonly string[]> = {
  "SEC-38": [
    "oauth/query-and-fragment", "oauth/app-scheme-query", "oauth/sfns-482-final-decode-layer",
    "searchfn/sfns-133-searchfn-url-redaction-rewrites-fragment-routes",
  ],
};
const overHidden = new Map(Object.entries(OVER_HIDDEN).flatMap(([issue, ids]) => ids.map((id) => [id, issue] as const)));

const floors = Object.fromEntries(PRODUCTS.map((product) => [product, readFloor(product)?.cases ?? {}]));

/** The text a case carries: a string, or a LogFn event's message and body preview. Anything else is a structured value. */
function textsOf(input: unknown): Record<string, string> | undefined {
  if (typeof input === "string") return { "": input };
  // Read through data descriptors only: some structured inputs hold getters that must not run.
  const data = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
    return entries.every(([, descriptor]) => "value" in descriptor) ? Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value])) : undefined;
  };
  const event = data(input);
  if (!event || typeof event.msg !== "string" || Object.keys(event).some((key) => key !== "msg" && key !== "ctx")) return undefined;
  if (event.ctx === undefined) return { msg: event.msg };
  const ctx = data(event.ctx);
  return ctx && Object.keys(ctx).length === 1 && typeof ctx.body === "string" ? { msg: event.msg, body: ctx.body } : undefined;
}

/** Text cases with a recorded floor, the product opt-ins (cards, identities) aside. */
const textCases = allCases.filter((testCase) => !testCase.optIn && textsOf(buildInput(testCase)) && floors[testCase.product][testCase.id]);

function contextFor(testCase: RedactionCase): RedactionContext {
  const options = (testCase.context?.options ?? {}) as { redactHeaders?: string[] };
  return createRedactionContext({
    knownSecrets: testCase.context?.knownSecrets,
    secretFields: [...(testCase.context?.secretFields ?? []), ...(options.redactHeaders ?? [])],
    publicFields: testCase.context?.publicFields,
  });
}

/** What the engine leaves of the floor: hidden spans the product hides that the engine shows, and kept safe text it loses. */
function againstFloor(testCase: RedactionCase): { missed: string[]; lost: string[]; work: number; length: number } {
  const input = buildInput(testCase);
  const texts = textsOf(input)!;
  const context = contextFor(testCase);
  let work = 0;
  const cleaned = Object.fromEntries(Object.entries(texts).map(([field, text]) => {
    const value = context.clean(text);
    work += context.lastWork;
    return [field, value];
  }));
  context.discard();
  const value = typeof input === "string" ? cleaned[""] : { msg: cleaned.msg, ...(cleaned.body === undefined ? {} : { ctx: { body: cleaned.body } }) };
  const run = evaluate({ mode: "redact" } as never, resolveCase(testCase, input), { output: typeof value === "string" ? value : flatten(value), value });
  const floor = floors[testCase.product][testCase.id];
  return {
    missed: floor.hidden.filter((label) => run.missed.includes(label)),
    // Scanner-only negatives describe what a detector reports, not output policy.
    lost: testCase.group === "detection-only" ? [] : floor.kept.filter((label) => run.lost.includes(label)),
    work,
    length: Object.values(texts).reduce((sum, text) => sum + text.length, 0),
  };
}

describe("redaction corpus floor (key names, escapes, provider tokens, private keys)", () => {
  it("covers text cases of every product with a text floor", () => {
    const products = new Set(textCases.map((testCase) => testCase.product));
    expect([...products].sort()).toEqual(["apifn", "catchfn", "logfn", "nos", "oauth", "reviewfn", "searchfn", "secfn"]);
    expect(textCases.length).toBeGreaterThan(500);
    expect([...deferred.keys(), ...overHidden.keys()].filter((id) => !textCases.some((testCase) => testCase.id === id))).toEqual([]);
  });

  it("hides every span each product hides and keeps every safe span it keeps", () => {
    const failures: string[] = [];
    for (const testCase of textCases.filter((entry) => !deferred.has(entry.id))) {
      const { missed, lost: allLost } = againstFloor(testCase);
      const lost = overHidden.has(testCase.id) ? [] : allLost;
      if (missed.length > 0 || lost.length > 0) failures.push(`${testCase.id}: missed ${missed.join(",")} lost ${lost.join(",")}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it("still misses each deferred case, so the deferred list only shrinks", () => {
    const met = [...deferred.keys()].filter((id) => againstFloor(textCases.find((testCase) => testCase.id === id)!).missed.length === 0);
    expect(met).toEqual([]);
  }, 60_000);

  it("still over-hides each listed case, so the over-hiding list only shrinks", () => {
    const keeps = [...overHidden.keys()].filter((id) => againstFloor(textCases.find((testCase) => testCase.id === id)!).lost.length === 0);
    expect(keeps).toEqual([]);
  }, 60_000);

  it("keeps work linear on the corpus bounds cases, within their time bounds", () => {
    const bounded = textCases.filter((testCase) => testCase.bounds);
    expect(bounded.length).toBeGreaterThan(10);
    for (const testCase of bounded) {
      const started = performance.now();
      const { work, length } = againstFloor(testCase);
      const elapsed = performance.now() - started;
      expect(work, testCase.id).toBeLessThanOrEqual(32 * length + 10_000);
      if (testCase.bounds?.maxMs !== undefined) expect(elapsed, testCase.id).toBeLessThan(testCase.bounds.maxMs);
    }
  }, 120_000);
});

describe("adversarial runs", () => {
  const units = ["xoxb-", "ya29.", "eyJa.eyJ", "whsec_+", "sk-", "AKIA", "password=", "password=a&b", "token ", "Bearer ", "--token ",
    "--token [", "token=[", "code=\"", "\\u0070", "\\\\", "{\"password\":[", BEGIN_KEY, END_KEY, "token: string = ", "x%41", "\"", "ſ",
    "password=a}", "password=a\\\"", "password=a\\\\", "\\/", "password: string)", "password=a],x-password!=\"b ", "password=x,",
    "--password a,--token ", "code=test4Bc9dEf12&", "token:Bearer x,", "token=a&password=", "password=pa\"ss&user=x", "password=ab]cd&x=1",
    "Cookie: a=b;", "Set-Cookie: s=;\n", "Cookie: ;;;\n", "Authorization: Basic \n", "password={\"k\":\"v\",", "password=[\"a\",",
    "password={\"k\":", `${BEGIN_KEY.replace("BEGIN ", "BEGIN RSA ")}\n`, `${END_KEY.replace("END ", "END RSA ")}\n`,
    "pa\\u017Fsword=x ", "to\\u212Aen=", "\\\\u212A", "password=[\"test-\\\"value\"] ", "Authorization: Bot x ", "Cookie: sid=\\\"v\\\"; "];

  it.each(units)("reads a 1 MB run of %j in linear work", (unit) => {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    const context = createRedactionContext();
    context.clean(text);
    // Two key scans read each text (one finds what to hide, one what to remember), each linear. The work count proves
    // the bound; no wall-clock check, which a loaded runner could fail.
    expect(context.lastWork).toBeLessThanOrEqual(48 * text.length);
  }, 30_000);

  it("reads one long backslash run after a separator in linear work", () => {
    const text = `password=${"\\".repeat(500_000)}ttest-value`;
    const context = createRedactionContext();
    context.clean(text);
    // Two key scans read each text (one finds what to hide, one what to remember), each linear.
    expect(context.lastWork).toBeLessThanOrEqual(48 * text.length);
  }, 30_000);

  it("hides the whole text when the work limit is reached (fail closed), keeping its line count", () => {
    expect(() => new Work(3).step(4)).toThrow(WorkLimitError);
    expect(redactText("plain text\nsecond line", { maxWork: 10 })).toBe(`${DEFAULT_MARKER}\n${DEFAULT_MARKER}`);
    expect(() => createRedactionContext({ maxWork: 0 })).toThrow(TypeError);
  });

  it("keeps failing closed after an incomplete clean, since a value it held may not have been learned", () => {
    const context = createRedactionContext({ maxWork: 400 });
    expect(context.clean(`password=test-value-123 ${"z".repeat(100)}`)).toBe(DEFAULT_MARKER);
    expect(context.clean("echo test-value-123")).toBe(DEFAULT_MARKER);
  });

  it("caps what one context holds, and never charges building its matcher to a short clean", () => {
    const many = Array.from({ length: 40 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(65_000)}`);
    expect(() => createRedactionContext({ knownSecrets: many })).toThrow(RangeError);
    const context = createRedactionContext();
    const started = performance.now();
    for (let i = 0; i < 3_000; i += 1) context.clean(`token=test-learned-${String(i).padStart(5, "0")}-value`);
    expect(context.clean("echo test-learned-00042-value user=alice")).toBe(`echo ${DEFAULT_MARKER} user=alice`);
    // Matcher builds are not charged to a clean, so only time can show they stay near n log n: a generous guard that
    // a quadratic rebuild (minutes) fails and a loaded runner does not.
    expect(performance.now() - started).toBeLessThan(45_000);
    // Large known secrets under the cap do not push a short clean past its work limit.
    const large = Array.from({ length: 30 }, (_, i) => `test-${i}-${"k\n".repeat(1_300)}`);
    expect(createRedactionContext({ knownSecrets: large, maxWork: 2_000 }).clean("user=alice ok")).toBe("user=alice ok");
    // A rejected secret leaves the registry as it was.
    const full = createRedactionContext({ knownSecrets: many.slice(0, 32) });
    expect(() => full.addSecret(`zz${"y".repeat(65_000)}`)).toThrow(RangeError);
    full.addSecret("test-small");
    expect(full.clean("a test-small b")).toBe(`a ${DEFAULT_MARKER} b`);
    // More spans than a call takes arguments.
    expect(createRedactionContext({ knownSecrets: ["x"] }).clean("x ".repeat(200_000)).startsWith(`${DEFAULT_MARKER} ${DEFAULT_MARKER} `)).toBe(true);
  }, 60_000);
});

describe("redaction context", () => {
  const secret = fake("test-", "known-secret-value");

  it("hides credential-named values, provider tokens and private keys, keeping the rest", () => {
    const pem = [BEGIN_KEY, "test-key-body-one", "test-key-body-two", END_KEY].join("\n");
    const token = fake("ghp_", "TestFakeToken0123456789abcdef");
    const text = `user=alice password=test-pass-value\nconst t = "${token}";\n${pem}\nafter`;
    const out = redactText(text);
    expect(out).toBe(`user=alice password=${DEFAULT_MARKER}\nconst t = "${DEFAULT_MARKER}";\n${DEFAULT_MARKER}\n${DEFAULT_MARKER}\n${DEFAULT_MARKER}\n${DEFAULT_MARKER}\nafter`);
    expect(out.split("\n")).toHaveLength(text.split("\n").length);
  });

  it("hides known secrets in their JSON, percent- and form-encoded spellings", () => {
    const value = fake("test secret ", "with \"quote\"");
    const context = createRedactionContext({ knownSecrets: [value] });
    const spellings = [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), encodeURIComponent(value).replace(/%20/g, "+")];
    for (const spelling of spellings) expect(context.clean(`a ${spelling} b`)).toBe(`a ${DEFAULT_MARKER} b`);
  });

  it("remembers what it learned, so a later echo in the same operation is hidden", () => {
    const context = createRedactionContext();
    expect(context.clean("token=test-learned-value-1")).toBe(`token=${DEFAULT_MARKER}`);
    expect(context.clean("echo test-learned-value-1 done")).toBe(`echo ${DEFAULT_MARKER} done`);
  });

  it("merges overlapping and touching spans against the original input", () => {
    const context = createRedactionContext({ knownSecrets: ["test-abc-def", "def-ghi-test", "abc-def-ghi"] });
    expect(context.clean("x test-abc-def-ghi-test y")).toBe(`x ${DEFAULT_MARKER} y`);
    expect(context.clean("x test-abc-def def-ghi-test y")).toBe(`x ${DEFAULT_MARKER} ${DEFAULT_MARKER} y`);
  });

  it("applies exact secret and public fields, still checking a public field's value", () => {
    const token = fake("ghp_", "TestFakeToken0123456789abcdef");
    const context = createRedactionContext({ secretFields: ["X-Tenant+Ref"], publicFields: ["password_policy"] });
    expect(context.clean("x-tenant+ref: test-tenant-value")).toBe(`x-tenant+ref: ${DEFAULT_MARKER}`);
    expect(context.clean("password_policy=strict")).toBe("password_policy=strict");
    expect(context.clean(`password_policy=${token}`)).toBe(`password_policy=${DEFAULT_MARKER}`);
    // Exact names only: a longer name is not the field.
    expect(context.clean("password_policy_v2=strict")).toBe(`password_policy_v2=${DEFAULT_MARKER}`);
  });

  it("reads escaped and case-folded key spellings", () => {
    for (const key of ["p\\u0061ssword", "pa\\x73sword", "pasſword", "refresh_t%6Fken", "%61uthorization"]) {
      expect(redactText(`${key}=test-escaped-value`), key).toBe(`${key}=${DEFAULT_MARKER}`);
    }
    for (const key of ["x%41authorization", "%31authorization"]) expect(redactText(`${key}: test-control`)).toBe(`${key}: test-control`);
  });

  it("hides a value whole across escaped quotes, glued closers and shell escapes, and short strong flag values", () => {
    const cases: [string, string][] = [
      ['{"password":"ab\\u0022 cd-tail"}', `{"password":"${DEFAULT_MARKER}"}`],
      ["password=pa}ss-word1 next", `password=${DEFAULT_MARKER} next`],
      ['password=pa"ss-word1', `password=${DEFAULT_MARKER}`],
      ['password=test-value-\\"tail', `password=${DEFAULT_MARKER}`],
      // An unquoted value is hidden up to the next whitespace: text glued after it goes too (SEC-38 narrows it).
      ["{token=test-value}", `{token=${DEFAULT_MARKER}`],
      ["cli --password ab1 --verbose", `cli --password ${DEFAULT_MARKER} --verbose`],
      ["password: string.test-value", `password: ${DEFAULT_MARKER}`],
      ["password: string | null;", "password: string | null;"],
      ["password=\nuser=alice", "password=\nuser=alice"],
      [`api${String.fromCharCode(0x212a)}ey=test-value`, `api${String.fromCharCode(0x212a)}ey=${DEFAULT_MARKER}`],
      [`value=${fake("whsec_", "TestOnlyABCDEFGHIJK")}`, `value=${DEFAULT_MARKER}`],
      ["password=pa}}word12 next", `password=${DEFAULT_MARKER} next`],
      ['password=pa""word12', `password=${DEFAULT_MARKER}`],
      ["{a:{token=test-value}}", `{a:{token=${DEFAULT_MARKER}`],
      ["password=one\\ two", `password=${DEFAULT_MARKER}`],
      ["password=\\ttest-value", `password=\\t${DEFAULT_MARKER}`],
      ["password=\n[INFO] ready", "password=\n[INFO] ready"],
      ["password: string;test-value", `password: ${DEFAULT_MARKER}`],
      ["type T = { password: string; user: string }", "type T = { password: string; user: string }"],
      [`value="${fake("xoxb-", "test0123456789")}\\u002dremaining"`, `value="${DEFAULT_MARKER}"`],
      ['"{\\"msg\\":\\"login password=test-value-1\\",\\"n\\":1}"', `"{\\"msg\\":\\"login password=${DEFAULT_MARKER}`],
      ['password=test-value-\\",tail', `password=${DEFAULT_MARKER}`],
      ['connect(password=\n    "test-value")', `connect(password=\n    "${DEFAULT_MARKER}`],
      ["password: string)test-value", `password: ${DEFAULT_MARKER}`],
      ["f(password: string) => 1", "f(password: string) => 1"],
      [`value="${fake("whsec_", "TestOnlyABCDEFGHIJK")}\\/restOfTestToken"`, `value="${DEFAULT_MARKER}"`],
      ['{"msg":"login password=test-value\\\\"}', `{"msg":"login password=${DEFAULT_MARKER}`],
      ['"{\\"msg\\":\\"password=test-value\\\\\\\\\\"}"', `"{\\"msg\\":\\"password=${DEFAULT_MARKER}`],
      ["password=test-value-\\'", `password=${DEFAULT_MARKER}`],
      ["password: string;=test-value", `password: ${DEFAULT_MARKER}`],
      ["[password=test-value],success", `[password=${DEFAULT_MARKER}`],
      ["password=test],value12 next", `password=${DEFAULT_MARKER} next`],
      ["password=test-value},tail", `password=${DEFAULT_MARKER}`],
      ["password=\n\\\\server\\share", "password=\n\\\\server\\share"],
    ];
    for (const [text, expected] of cases) expect(redactText(text), text).toBe(expected);
    expect(createRedactionContext({ secretFields: ["tenant"] }).clean("--tenant abc")).toBe(`--tenant ${DEFAULT_MARKER}`);
    // Only the footer with the header's own label closes a private-key block.
    const mixed = [BEGIN_KEY, "test-body-one", END_KEY.replace("END ", "END EC "), "test-body-two"].join("\n");
    expect(redactText(mixed)).not.toContain("test-body-two");
    // A marker is written as itself, never as a replacement pattern.
    expect(redactText("password=test-value", { marker: "$&" })).toBe("password=$&");
    expect(() => createRedactionContext({ knownSecrets: ["test-value"], marker: "[test-value]" })).toThrow(TypeError);
    expect(() => createRedactionContext({ knownSecrets: ["test value"], marker: "test%20value" })).toThrow(TypeError);
    // The default marker is fixed text, so a one-character secret it happens to hold is still accepted.
    expect(createRedactionContext({ knownSecrets: ["A"] }).clean("x A y")).toBe(`x ${DEFAULT_MARKER} y`);
  });

  it("hides every character of an unquoted value that holds quotes, brackets or delimiters, in place and when echoed", () => {
    // Each secret holds characters a closer rule could take for the value's end; none of it may show.
    const cases: [string, string[]][] = [
      ["password=pa],word12 next", ["pa],word12", "word12"]],
      ["password=test-value},tail", ["test-value", "tail"]],
      ["[password=x],success", ["x],success"]],
      ['[password=a],x-password!="b tail"', ["b tail", "tail"]],
      ['{"msg":"login password=abc\\\" next"}', ["abc\\\"", '\\\"']],
      ['password=abc\\\" next', ['abc\\\"', '\\\"']],
      ["password: string;}=test-value", ["test-value"]],
      ["password: string;=test-value", ["test-value"]],
      ['password=test-value-\\",tail', ["test-value", "tail"]],
      ['{"msg":"login password=test-value\\\\"}', ["test-value", "\\\\"]],
    ];
    for (const [text, parts] of cases) {
      const out = redactText(text);
      for (const part of parts) expect(out, text).not.toContain(part);
    }
    expect(redactText('[password=a],x-password!="b tail"')).toBe(`[password=${DEFAULT_MARKER}"`);
    expect(redactText("password=pa],word12 next")).toBe(`password=${DEFAULT_MARKER} next`);
    // The value's start is remembered too, so a later echo of the credential alone is hidden.
    const query = createRedactionContext();
    const code = fake("test", "4Bc9dEf12");
    expect(query.clean(`GET /cb?code=${code}&state=xy`)).toBe(`GET /cb?code=${DEFAULT_MARKER}`);
    expect(query.clean(`exchanging ${code} now`)).toBe(`exchanging ${DEFAULT_MARKER} now`);
    const bracket = createRedactionContext();
    expect(bracket.clean("[password=test-value],success")).toBe(`[password=${DEFAULT_MARKER}`);
    expect(bracket.clean("echo test-value")).toBe(`echo ${DEFAULT_MARKER}`);
    expect(bracket.clean("echo test-value],success")).toBe(`echo ${DEFAULT_MARKER}`);
    // A flag's unquoted value is remembered the same way, and a credential flag glued into it is read.
    const flag = createRedactionContext();
    expect(flag.clean("cli --password test-value-9;x --verbose")).toBe(`cli --password ${DEFAULT_MARKER} --verbose`);
    expect(flag.clean("echo test-value-9")).toBe(`echo ${DEFAULT_MARKER}`);
    expect(redactText("cli --password a,--token test-second next")).toBe(`cli --password ${DEFAULT_MARKER} ${DEFAULT_MARKER} next`);
  });

  it("remembers each credential glued into one unquoted run on its own, and a value holding quotes or brackets whole", () => {
    // [first text, later echo, what the echo becomes]: the first text is hidden up to the next whitespace, and every
    // credential in it is remembered, so the echo shows none of it.
    const cases: [string, string, string][] = [
      ["GET /cb?token=test-first&password=test-second", "retry with test-second now", `retry with ${DEFAULT_MARKER} now`],
      ["GET /cb?token=test-first&password=test-second", "retry with test-first now", `retry with ${DEFAULT_MARKER} now`],
      ["POST /oauth api_key=test-api-key&client_secret=test-client-secret&grant=x", "sent test-client-secret", `sent ${DEFAULT_MARKER}`],
      ["POST /oauth api_key=test-api-key&client_secret=test-client-secret&grant=x", "sent test-api-key", `sent ${DEFAULT_MARKER}`],
      ['login password=pa"ss-word9&user=x', 'echo pa"ss-word9 done', `echo ${DEFAULT_MARKER} done`],
      ["login password=ab]cd12345&x=1", "echo ab]cd12345 done", `echo ${DEFAULT_MARKER} done`],
      ["login password=part-one&part-two&view=ok", "echo part-one&part-two done", `echo ${DEFAULT_MARKER} done`],
      [`GET /cb?code=${fake("test", "4Bc9dEf12")}&state=xy`, `exchanging ${fake("test", "4Bc9dEf12")} now`, `exchanging ${DEFAULT_MARKER} now`],
      ["[password=test-value],success", "echo test-value", `echo ${DEFAULT_MARKER}`],
      ["[password=test-value],success", "echo test-value],success", `echo ${DEFAULT_MARKER}`],
      ['[password=test-first],x-password!="test-second tail"', 'echo test-second tail', `echo ${DEFAULT_MARKER}`],
    ];
    for (const [first, echo, expected] of cases) {
      const context = createRedactionContext();
      const hidden = context.clean(first);
      expect(hidden, first).toContain(DEFAULT_MARKER);
      for (const part of ["test-first", "test-second", "test-client-secret", "test-api-key", "ss-word9", "cd12345", "part-two", "tail"]) {
        expect(hidden, first).not.toContain(part);
      }
      expect(context.clean(echo), `${first} then ${echo}`).toBe(expected);
    }
  });

  it("remembers the unescaped value of an escaped capture, and caller secrets exactly in every spelling", () => {
    const learned = createRedactionContext();
    learned.clean('{"password":"test\\\\path/value-1", "token":"test\\/slash\\/value"}');
    expect(learned.clean("echo test\\path/value-1 test/slash/value")).toBe(`echo ${DEFAULT_MARKER} ${DEFAULT_MARKER}`);
    learned.clean("password=\\u0041test-value-9 other=x password=test-\\x41lpha-1 --code aB123456 otp: 123456");
    learned.clean("password=test-\\x42\\u002Ffoo");
    expect(learned.clean("echo Atest-value-9 test-Alpha-1 aB123456 123456 test-B/foo")).toBe(`echo ${Array(5).fill(DEFAULT_MARKER).join(" ")}`);
    const value = "test value!+&<(x)~";
    const known = createRedactionContext({ knownSecrets: [value, "abc", "123456", "test-café", "test/path"] });
    expect(known.clean('echo="test\\/path"')).toBe(`echo="${DEFAULT_MARKER}"`);
    expect(known.clean('{"note":"test-caf\\u00e9"}')).toBe(`{"note":"${DEFAULT_MARKER}"}`);
    const htmlSafe = JSON.stringify(value).slice(1, -1).replace(/[<>&'+]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`);
    const form = new URLSearchParams([["", value]]).toString().slice(1);
    for (const spelling of [htmlSafe, form, form.toLowerCase(), encodeURIComponent(value).toLowerCase()]) {
      expect(known.clean(`a ${spelling} b`), spelling).toBe(`a ${DEFAULT_MARKER} b`);
    }
    expect(known.clean("echo abc tag123456end")).toBe(`echo ${DEFAULT_MARKER} tag${DEFAULT_MARKER}end`);
    expect(() => known.addSecret("x".repeat(65_537))).toThrow(RangeError);
  });

  it("does not share captured values between contexts used at the same time", () => {
    const first = createRedactionContext({ knownSecrets: [secret] });
    const second = createRedactionContext();
    expect(first.clean("password=test-first-learned")).toBe(`password=${DEFAULT_MARKER}`);
    expect(second.clean(`${secret} test-first-learned`)).toBe(`${secret} test-first-learned`);
    expect(first.clean(`${secret} test-first-learned`)).toBe(`${DEFAULT_MARKER} ${DEFAULT_MARKER}`);
  });

  it("rejects a marker that is empty, multi-line or reads as a credential", () => {
    for (const marker of ["", "a\nb", "SECRET", fake("ghp_", "TestFakeToken0123456789abcdef"), "x".repeat(65)]) {
      expect(() => createRedactionContext({ marker })).toThrow(TypeError);
    }
    expect(redactText("token=test-value-1", { marker: "***" })).toBe("token=***");
  });
});

describe("each secret is hidden whole, in place and when echoed later in the same context", () => {
  /** Cleans `first`, then `echo`, through one context; both results are compared exactly, so no character can show. */
  function inPlaceAndEcho(first: string, hiddenFirst: string, echo: string, hiddenEcho: string, options = {}) {
    const context = createRedactionContext(options);
    expect(context.clean(first), first).toBe(hiddenFirst);
    expect(context.clean(echo), `${first} then ${echo}`).toBe(hiddenEcho);
  }

  it("folds an escaped look-alike letter in a key name (U+017F, U+212A) like a written one", () => {
    for (const key of ["pa\\u017Fsword", "pa\\u017fsword", "to\\u212Aen", "api\\u212Aey", "pa\\\\u017Fsword"]) {
      inPlaceAndEcho(`${key}=test-value-9`, `${key}=${DEFAULT_MARKER}`, "echo test-value-9", `echo ${DEFAULT_MARKER}`);
    }
    // A folded letter that does not spell a credential name changes nothing.
    expect(redactText("x\\u017F=plain-value")).toBe("x\\u017F=plain-value");
  });

  it("records a known secret's HTML-safe spellings at every JSON layer, and its ASCII-only and escaped-slash ones", () => {
    const value = fake("test<", "b>&'+\"é/\u2028value");
    const context = createRedactionContext({ knownSecrets: [value] });
    const hex = (char: string, upper: boolean) => {
      const code = char.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${upper ? code.toUpperCase() : code}`;
    };
    const json = (text: string) => JSON.stringify(text).slice(1, -1);
    const htmlSafe = (text: string, upper: boolean) => json(text).replace(/\\"|[<>&'+]/g, (match) => hex(match === '\\"' ? '"' : match, upper));
    // [encoder, layers recorded]: Go's `encoding/json` (`<`, `>`, `&`, U+2028 and U+2029 only, lowercase hex, per its
    // documentation) and .NET's default encoder go three layers deep.
    const encoders: [(text: string) => string, number][] = [
      [(text) => json(text).replace(/[<>&\u2028\u2029]/g, (char) => hex(char, false)), 3],
      [(text) => htmlSafe(text, false), 1],
      [(text) => htmlSafe(text, true).replace(/[\u0080-\uffff]/g, (char) => hex(char, true)), 3],
      [(text) => htmlSafe(text, true), 1],
      [(text) => json(text).replace(/[\u0080-\uffff]/g, (char) => hex(char, false)), 1],
      [(text) => json(text).replace(/\//g, "\\/"), 1],
    ];
    for (const [encode, layers] of encoders) {
      for (let layer = 1, spelling = encode(value); layer <= layers; layer += 1, spelling = encode(spelling)) {
        expect(context.clean(`a ${spelling} b`), `${layer}: ${spelling}`).toBe(`a ${DEFAULT_MARKER} b`);
        // Inside a message serialized once more by the same encoder, while that stays within the three layers recorded.
        if (layer < layers) expect(context.clean(`{"msg":"${encode(`x ${spelling} y`)}"}`), `${layer} nested`).toBe(`{"msg":"x ${DEFAULT_MARKER} y"}`);
      }
    }
  });

  it("hides a known secret in Go's encoding/json output serialized twice", () => {
    // Written out by hand from Go's documented escaping (`<`, `>`, `&` as lowercase \u escapes; `+` kept), twice.
    const context = createRedactionContext({ knownSecrets: ["test<sample+value>"] });
    expect(context.clean(String.raw`{"log":"{\"v\":\"test\\u003csample+value\\u003e\"}"}`)).toBe(String.raw`{"log":"{\"v\":\"${DEFAULT_MARKER}\"}"}`);
  });

  it("still holds a known secret at the length limit made only of escaped characters", () => {
    const context = createRedactionContext({ knownSecrets: ["<".repeat(65_536)] });
    expect(context.clean("ordinary line")).toBe("ordinary line");
  });

  it("hides an escaped spelling of a known secret at the length limit", () => {
    const context = createRedactionContext({ knownSecrets: ["<".repeat(65_536)] });
    expect(context.clean(`a ${"\\u003c".repeat(65_536)} b`)).toBe(`a ${DEFAULT_MARKER} b`);
  });

  it("remembers a value's look-alike letter as itself, not as the ASCII letter it folds to in a key name", () => {
    const M = DEFAULT_MARKER;
    const kelvin = "\u212A";
    for (const written of ["\\u212A", "\\u212a", kelvin]) {
      const context = createRedactionContext();
      expect(context.clean(`password="test-${written}-value"`), written).toBe(`password="${M}"`);
      expect(context.clean(`echo test-${kelvin}-value test-\\u212a-value`), written).toBe(`echo ${M} ${M}`);
      expect(context.clean("echo test-k-value"), written).toBe("echo test-k-value");
    }
    // A key and its value both holding one: the key is still recognized.
    inPlaceAndEcho("pa\\u017Fsword=te\\u017Ft-value-9", `pa\\u017Fsword=${M}`, "echo te\u017Ft-value-9 test-value-9", `echo ${M} test-value-9`);
  });

  it("remembers a padded authorization credential before a closing quote, and still no parameter name", () => {
    const M = DEFAULT_MARKER;
    const padded = btoa("test:padded-cred").replace(/=*$/, "=");
    for (const [first, hidden] of [
      [`msg="Authorization: Basic ${padded}"`, `msg="Authorization: Basic ${M}`],
      [`{"raw":"Authorization: Basic ${padded}","status":401}`, `{"raw":"Authorization: Basic ${M}`],
      [JSON.stringify(JSON.stringify({ raw: `Authorization: Basic ${padded}` })), `"{\\"raw\\":\\"Authorization: Basic ${M}`],
      [`{'raw': 'Authorization: Basic ${padded}', 'status': 401}`, `{'raw': 'Authorization: Basic ${M}`],
      [`{'raw': 'sent Authorization: Basic ${padded}'}`, `{'raw': 'sent Authorization: Basic ${M}`],
    ]) inPlaceAndEcho(first, hidden, `echo ${padded} done`, `echo ${M} done`);
    for (const parameter of ['realm="test-realm"', 'realm=""', "realm='test-realm'", 'realm=\\"test-realm\\"', 'realm=\\"\\"']) {
      inPlaceAndEcho(`Authorization: Digest ${parameter}, nc=1`, `Authorization: Digest ${M}`, "realm=other", "realm=other");
    }
  });

  it("does not learn a marker or a scheme name after it, and remembers the word that follows them", () => {
    const M = DEFAULT_MARKER;
    inPlaceAndEcho(`Authorization: ${M} Basic is off`, `Authorization: ${M}`, "Basic is off", "Basic is off");
    inPlaceAndEcho(`Authorization: ${M} Basic disabled`, `Authorization: ${M}`, "Basic auth disabled", `Basic auth ${M}`);
    inPlaceAndEcho("Authorization: [gone] Basic is off", `Authorization: ${M}`, "Basic is off", "Basic is off");
    inPlaceAndEcho("Authorization: *** Basic is off", "Authorization: ***", "Basic is off", "Basic is off", { marker: "***" });
    inPlaceAndEcho("Authorization: <not shown> Basic is off", "Authorization: <not shown>", "Basic is shown> off", "Basic is shown> off", { marker: "<not shown>" });
    // A credential there is still hidden and remembered, and so is one after a scheme of the caller's own.
    for (const before of [M, `${M} Basic`, "[gone] Basic", "[gone]", "Custom"]) {
      for (const credential of ["test-after-cred-1", "test-after'cred"]) {
        inPlaceAndEcho(`Authorization: ${before} ${credential}`, `Authorization: ${M}`, `echo ${credential}`, `echo ${M}`);
      }
    }
  });

  it("does not learn a signature scheme alone on its line", () => {
    const M = DEFAULT_MARKER;
    for (const scheme of ["AWS4-HMAC-SHA256", "AWS4-ECDSA-P256-SHA256", "GOOG4-RSA-SHA256"]) {
      inPlaceAndEcho(JSON.stringify(`Authorization: ${scheme}\nrequest complete`), `"Authorization: ${M}`, `${scheme} configured`, `${scheme} configured`);
      inPlaceAndEcho(`Authorization: ${scheme}`, `Authorization: ${M}`, `${scheme} configured`, `${scheme} configured`);
      inPlaceAndEcho(`Authorization: ${scheme} test-signed-cred`, `Authorization: ${M}`, `echo test-signed-cred ${scheme}`, `echo ${M} ${scheme}`);
    }
  });

  it("does not read a look-alike letter in an authorization value as a scheme name", () => {
    const M = DEFAULT_MARKER;
    for (const credential of ["Ba\u017Fic", "to\u212Aen"]) {
      inPlaceAndEcho(`Authorization: ${credential}`, `Authorization: ${M}`, `echo ${credential}`, `echo ${M}`);
    }
    inPlaceAndEcho("Authorization: Ba\\u017Fic", `Authorization: ${M}`, "echo Ba\u017Fic", `echo ${M}`);
    inPlaceAndEcho("Authorization: Ba\u017Fic test-cred", `Authorization: ${M}`, "echo test-cred", `echo ${M}`);
  });

  it("remembers the credential after any valid scheme token, and one that looks generated after a marker", () => {
    const M = DEFAULT_MARKER;
    for (const scheme of ["Test~Scheme", "x!y", "1test", "test|scheme"]) {
      inPlaceAndEcho(`Authorization: ${scheme} Basic`, `Authorization: ${M}`, "echo Basic", `echo ${M}`);
    }
    for (const before of [M, `${M} Basic`]) {
      inPlaceAndEcho(`Authorization: ${before} TestMixedCaseCredential`, `Authorization: ${M}`, "echo TestMixedCaseCredential", `echo ${M}`);
      inPlaceAndEcho(`Authorization: ${before} Testcredential`, `Authorization: ${M}`, "echo Testcredential", `echo ${M}`);
      inPlaceAndEcho(`Authorization: ${before} Denied`, `Authorization: ${M}`, "Denied today", `${M} today`);
    }
  });

  it("remembers a quoted header's credential up to the quote, whatever follows it", () => {
    const M = DEFAULT_MARKER;
    const padded = (count: number) => btoa("test:padded-cred").replace(/=*$/, "=".repeat(count));
    for (const after of [".", "!", "?", "|", "&", "<", "/", "-", " x", ""]) {
      for (const credential of ["ApiKey test-cred", `Basic ${padded(1)}`, `Basic ${padded(2)}`]) {
        const [scheme, value] = credential.split(" ");
        const shown = scheme === "Basic" ? "Basic " : "";
        inPlaceAndEcho(`{"msg":"rejected 'Authorization: ${credential}'${after}"}`, `{"msg":"rejected 'Authorization: ${shown}${M}`, `echo ${value} done`, `echo ${M} done`);
      }
    }
    inPlaceAndEcho(`{"msg":"rejected 'Authorization: Basic ${padded(2)}'part"}`, `{"msg":"rejected 'Authorization: Basic ${M}`, `echo ${padded(2)} done`, `echo ${M} done`);
    inPlaceAndEcho(`5" pipe 'Authorization: ApiKey test-cred'part`, `5" pipe 'Authorization: ${M}`, "echo test-cred done", `echo ${M} done`);
  });

  it("does not learn the name of a parameter whose quoted value starts with a blank", () => {
    const M = DEFAULT_MARKER;
    const value = 'username=" Test User", realm=" x"';
    inPlaceAndEcho(`Authorization: Digest ${value}`, `Authorization: Digest ${M}`, "username=alice", "username=alice");
    inPlaceAndEcho(JSON.stringify(`Authorization: Digest ${value}`), `"Authorization: Digest ${M}`, "username=alice", "username=alice");
    inPlaceAndEcho("Authorization: Digest username=' Test User'", `Authorization: Digest ${M}`, "username=alice", "username=alice");
  });

  it("remembers the credential after a scheme that holds an apostrophe", () => {
    const M = DEFAULT_MARKER;
    for (const end of ["", " failed"]) {
      inPlaceAndEcho(`{"msg":"saw 'Authorization: Test'Scheme test-cred-1${end}"}`, `{"msg":"saw 'Authorization: ${M}`, "echo test-cred-1 done", `echo ${M} done`);
    }
  });

  it("remembers a letters-only credential after a marker or a scheme that holds an apostrophe", () => {
    const M = DEFAULT_MARKER;
    for (const credential of ["TESTCREDENTIAL", "TESTCRED", "TEST", "testcredential", "testcred", "testkey", "test", "Test"]) {
      for (const before of [M, `${M} Basic`]) {
        inPlaceAndEcho(`Authorization: ${before} ${credential}`, `Authorization: ${M}`, `echo ${credential} done`, `echo ${M} done`);
      }
      for (const end of ["", " failed", ", failed"]) {
        inPlaceAndEcho(`{"msg":"saw 'Authorization: Test'Scheme ${credential}${end}"}`, `{"msg":"saw 'Authorization: ${M}`, `echo ${credential} failed`, `echo ${M} failed`);
      }
    }
  });

  it("remembers a short credential after a scheme whose apostrophe stands before other punctuation", () => {
    const M = DEFAULT_MARKER;
    for (const before of ["", "sent "]) {
      for (const scheme of ["Test'Scheme", "Test'!Scheme", "Te'st'!Scheme", "Test'-Scheme"]) {
        for (const end of ["", " failed"]) {
          inPlaceAndEcho(`{"msg":"saw '${before}Authorization: ${scheme} testkey${end}"}`, `{"msg":"saw '${before}Authorization: ${M}`, "echo testkey done", `echo ${M} done`);
        }
      }
    }
  });

  it("remembers a credential after a marker even when it spells a status word", () => {
    const M = DEFAULT_MARKER;
    for (const credential of ["DENIED", "denied", "Failed", "disabled", "expired"]) {
      for (const before of [M, `${M} Basic`, "[gone] Basic"]) {
        inPlaceAndEcho(`Authorization: ${before} ${credential}`, `Authorization: ${M}`, `echo ${credential} done`, `echo ${M} done`);
      }
      inPlaceAndEcho(`Authorization: *** ${credential}`, "Authorization: ***", `echo ${credential} done`, "echo *** done", { marker: "***" });
    }
  });

  it("remembers the credential after a scheme whose apostrophe has only punctuation after it, and after a word that is no scheme", () => {
    const M = DEFAULT_MARKER;
    for (const before of ["", "sent "]) {
      for (const scheme of ["Test'!", "Test'", "Test'-", "Te'st'!", "[a'b]"]) {
        for (const credential of ["test-cred-1", "testkey", "DENIED"]) {
          for (const end of ["", " failed"]) {
            inPlaceAndEcho(`{"msg":"saw '${before}Authorization: ${scheme} ${credential}${end}"}`, `{"msg":"saw '${before}Authorization: ${M}`, `echo ${credential} done`, `echo ${M} done`);
          }
        }
      }
    }
  });

  it("does not read a look-alike letter in an authorization value as the marker", () => {
    // The marker `k` and the Kelvin sign, which folds to it: the whole word is the credential, in place and on echo.
    for (const written of ["Basic\u212A", "Basic\\u212A"]) {
      inPlaceAndEcho(`Authorization: ${written}`, "Authorization: k", "echo Basic\u212A done", "echo k done", { marker: "k" });
      inPlaceAndEcho(`{"raw":"Authorization: ${written}"}`, '{"raw":"Authorization: k', "echo Basic\u212A done", "echo k done", { marker: "k" });
    }
    inPlaceAndEcho("Authorization: \u212Aept", "Authorization: kept", "echo \u212Aept done", "echo kept done", { marker: "kept" });
  });

  it("remembers a credential up to its apostrophe when the whole of it reads as a parameter", () => {
    const M = DEFAULT_MARKER;
    for (const scheme of ["", "ApiKey "]) {
      for (const after of ["=1", " = 1", "=1' sent"]) {
        inPlaceAndEcho(`{"raw":"debug 'Authorization: ${scheme}test-key'part${after}"}`, `{"raw":"debug 'Authorization: ${M}`, "echo test-key done", `echo ${M} done`);
      }
    }
    inPlaceAndEcho(`{"raw":"debug 'Authorization: Basic test-key'status=401"}`, `{"raw":"debug 'Authorization: Basic ${M}`, "echo test-key done", `echo ${M} done`);
    // Nor is the whole of it remembered past the length limit, or when it only starts with the marker's text.
    inPlaceAndEcho(JSON.stringify(`debug 'Authorization: ApiKey test-key'${"a".repeat(65_536)}`), `"debug 'Authorization: ${M}`, "echo test-key done", `echo ${M} done`);
    inPlaceAndEcho(`"debug 'Authorization: test-key'part=1"`, "\"debug 'Authorization: test-key'part", "echo test-key done", "echo test-key'part done", { marker: "test-key'part" });
    inPlaceAndEcho(`{"raw":"debug 'Authorization: Basic test-key'part\\u00e9"}`, `{"raw":"debug 'Authorization: Basic ${M}`, "echo test-key done", `echo ${M} done`);
    // A quote after a blank is no apostrophe of the credential before it.
    for (const after of [" 'part' failed", " 'status' missing", "\\t'x"]) {
      inPlaceAndEcho(`{"raw":"debug 'Authorization: test-cred${after}"}`, `{"raw":"debug 'Authorization: ${M}`, "echo test-cred done", `echo ${M} done`);
    }
  });

  it("hides a credential that starts with a scheme name when no scheme ends there", () => {
    const M = DEFAULT_MARKER;
    // An escape that spells the marker is not the marker.
    inPlaceAndEcho("Authorization: Basic\\u002d", "Authorization: -", "echo Basic- done", "echo - done", { marker: "-" });
    // An escaped line break after the marker, with a folded line after it.
    inPlaceAndEcho(JSON.stringify("Authorization: Basic---\n  test-fold"), '"Authorization: ---', "echo Basic---", "echo ---", { marker: "---" });
    // Outside a string a backslash is part of the value, whatever letter follows it.
    for (const value of ["Basic\\not-a-scheme", "Basic\\test", "Basic\\t"]) {
      for (const before of ["", '5" pipe ', "it's "]) expect(redactText(`${before}Authorization: ${value}`), value).toBe(`${before}Authorization: ${M}`);
    }
    // Inside one, an escaped backslash is part of the value too.
    inPlaceAndEcho(JSON.stringify("Authorization: Basic\\not-a-scheme"), `"Authorization: ${M}`, "Basic is off", "Basic is off");
    inPlaceAndEcho(JSON.stringify('said "hi Authorization: Basic\\not-a-scheme'), `"said \\"hi Authorization: ${M}`, "Basic is off", "Basic is off");
    // A quote that is text inside the enclosing string closes nothing.
    expect(redactText(`{'raw': '6" pipe Authorization: Basic"'}`)).toBe(`{'raw': '6" pipe Authorization: ${M}`);
    // A quote that closes no string is part of the credential.
    inPlaceAndEcho("Authorization: Basic'!", `Authorization: ${M}`, "echo Basic'!", `echo ${M}`);
  });

  it("remembers the credential after a word that is neither a marker nor a placeholder", () => {
    const M = DEFAULT_MARKER;
    inPlaceAndEcho("Authorization: Custom/Scheme Basic", `Authorization: ${M}`, "echo Basic", `echo ${M}`);
    for (const scheme of ["Test\\'!Scheme", "Test\\',Scheme", "Te/st'!x"]) {
      inPlaceAndEcho(`'Authorization: ${scheme} test-cred failed'`, `'Authorization: ${M}`, "echo test-cred", `echo ${M}`);
    }
  });

  it("tells a padded credential from a parameter whatever quotes stand before the header", () => {
    const M = DEFAULT_MARKER;
    // An apostrophe earlier on the line opens no string, so the parameter's own quote is read as one.
    for (const before of ["it's ", "the users' ", "'seen' "]) {
      inPlaceAndEcho(`${before}Authorization: Digest username=' Test User'`, `${before}Authorization: Digest ${M}`, "username=alice", "username=alice");
    }
    const padded = btoa("test:padded-cred").replace(/=*$/, "=");
    for (const before of ["'sent ", "it's 'sent ", "b'sent ", "users' '"]) {
      inPlaceAndEcho(`${before}Authorization: Basic ${padded}' done`, `${before}Authorization: Basic ${M}`, `echo ${padded} done`, `echo ${M} done`);
    }
  });

  it("reads quoted, padded and marked authorization headers in linear work", () => {
    const header = "'Authorization: x";
    for (const text of [`"${`${header}'y\\n`.repeat(20_000)}"`, `"${`${header}'y"\n`.repeat(20_000)}`, `${header}${"'".repeat(300_000)}y z`,
      `${header}${"='".repeat(150_000)}y`, `${'\\"'.repeat(100_000)}${header}'y`, `${`"${header}=" `.repeat(15_000)}`, `${`"${header}=" y"\n`.repeat(15_000)}`, `Authorization: Basic x=${"\\".repeat(300_000)}"`, `Authorization: ${DEFAULT_MARKER} Basic `.repeat(10_000)]) {
      const context = createRedactionContext();
      context.clean(text);
      expect(context.lastWork, text.slice(0, 40)).toBeLessThanOrEqual(48 * text.length);
    }
  }, 30_000);

  it("runs a private-key block holding a second header with its label to the matching footer", () => {
    const begin = BEGIN_KEY.replace("BEGIN ", "BEGIN RSA ");
    const end = END_KEY.replace("END ", "END RSA ");
    const nested = [begin, "test-body-one", begin, "test-body-two", end, "test-tail-hidden", end, "after"].join("\n");
    expect(redactText(nested)).toBe([...Array(7).fill(DEFAULT_MARKER), "after"].join("\n"));
    // On one line with escaped line breaks, and with a footer of another label inside.
    const escaped = [begin, "test-body", begin, END_KEY.replace("END ", "END EC "), end, "test-tail-hidden", end].join("\\n");
    expect(redactText(`key="${escaped}" next`)).toBe(`key="${DEFAULT_MARKER}" next`);
    // Unbalanced: a second header with no second footer runs to the end of the text.
    expect(redactText([begin, "test-body", begin, "test-body", end, "test-tail-hidden"].join("\n"))).not.toContain("test-tail-hidden");
    // Two blocks one after the other stay two blocks.
    expect(redactText([begin, "b", end, "between", begin, "b", end].join("\n")).split("\n")[3]).toBe("between");
  });

  it("remembers a strong credential's bracketed value, and the credentials in it", () => {
    const object = '{"k":"test-bracket-value"}';
    inPlaceAndEcho(`password=${object}`, `password=${DEFAULT_MARKER}`, `echo ${object} done`, `echo ${DEFAULT_MARKER} done`);
    // A part is remembered on its own when it looks generated, sits under a credential key, or is an element of the
    // outermost array.
    inPlaceAndEcho('password={"k":"test-bracket-value-1"}', `password=${DEFAULT_MARKER}`, "echo test-bracket-value-1 done", `echo ${DEFAULT_MARKER} done`);
    inPlaceAndEcho('--token ["test-first-value","test-second-value"] next', `--token ${DEFAULT_MARKER} next`, "echo test-second-value", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho('{"secret":{"password":"test-nested-value"}}', `{"secret":${DEFAULT_MARKER}}`, "echo test-nested-value", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho('{"credentials":{"apiKeys":["test-listed-value"]}}', `{"credentials":${DEFAULT_MARKER}}`, "echo test-listed-value", `echo ${DEFAULT_MARKER}`);
    // Text glued after the bracket is hidden with it, and the bracket alone is remembered too.
    inPlaceAndEcho(`password=${object}tail-text`, `password=${DEFAULT_MARKER}`, `echo ${object}`, `echo ${DEFAULT_MARKER}`);
    // Escaped JSON, pretty-printed too: the escaped and unescaped spellings are both remembered.
    inPlaceAndEcho('"{\\"password\\":{\\"k\\":\\"test-escaped-value-1\\"}}"', `"{\\"password\\":${DEFAULT_MARKER}}"`, "echo test-escaped-value-1", `echo ${DEFAULT_MARKER}`);
    const pretty = createRedactionContext();
    pretty.clean(JSON.stringify(JSON.stringify({ password: { otp: 12345678 } }, null, 2)));
    expect(pretty.clean("echo 12345678 otp")).toBe(`echo ${DEFAULT_MARKER} otp`);
    // Unquoted scalars are values too; object keys and the literals `true`, `false` and `null` are not remembered.
    inPlaceAndEcho("password={otp: 12345678, id: test9Kq2Lm7x, on: true}", `password=${DEFAULT_MARKER}`, "otp 12345678 test9Kq2Lm7x true", `otp ${DEFAULT_MARKER} ${DEFAULT_MARKER} true`);
    // A quoted literal is a string: in the outermost array it is the credential.
    inPlaceAndEcho('password=["false"]', `password=${DEFAULT_MARKER}`, "echo false", `echo ${DEFAULT_MARKER}`);
    const keys = createRedactionContext();
    keys.clean('password={"username":"test-bracket-value","enabled":false}');
    expect(keys.clean("username=alice enabled false null")).toBe("username=alice enabled false null");
    // Plain configuration words under a credential-named object stay readable in later texts.
    const config = createRedactionContext();
    config.clean('config {"sessionCookie": {"sameSite": "strict", "domain": "example.com", "maxAge": 86400000}, "passwordPolicy": {"hash": "bcrypt", "minLength": 12}}');
    expect(config.clean("GET https://api.example.com/v1 mode=strict ttl=86400000 using bcrypt")).toBe("GET https://api.example.com/v1 mode=strict ttl=86400000 using bcrypt");
    // A large bracketed value is remembered by its parts only, so its spellings do not fill the context and later
    // cleans stay readable.
    const large = createRedactionContext();
    const fields = Array.from({ length: 2_000 }, (_, i) => `"field${i}":"test-large-value-${i}","q${i}":"\\"quoted\\""`).join(",");
    expect(large.clean(`secret={${fields}} next`)).toBe(`secret=${DEFAULT_MARKER} next`);
    expect(large.clean("echo test-large-value-1999 status=ready")).toBe(`echo ${DEFAULT_MARKER} status=ready`);
    // The JSON.stringify form of this array passes the registry limit and fails closed: SEC-38 item 6 covers it.
    const rich = createRedactionContext();
    const members = Array.from({ length: 500 }, (_, i) => JSON.stringify(`test-${i}-https://example.test/\u2713?a=<example>&b="+"/${"sample".repeat(4)}`)).join(",");
    expect(rich.clean(`status=ready password=[${members}]`)).toBe(`status=ready password=${DEFAULT_MARKER}`);
    expect(rich.clean("status=ready")).toBe("status=ready");
  });

  it("remembers a cookie's value when it is a credential, and the authorization credential on a header line", () => {
    inPlaceAndEcho("Cookie: session=test-cookie-value-1", `Cookie: ${DEFAULT_MARKER}`, "echo test-cookie-value-1 done", `echo ${DEFAULT_MARKER} done`);
    inPlaceAndEcho("Cookie: theme=dark; session=test-cookie-value-2; lang=en", `Cookie: ${DEFAULT_MARKER}`, "echo test-cookie-value-2", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho('Cookie: session="test-quoted-cookie-3"', `Cookie: ${DEFAULT_MARKER}`, "echo test-quoted-cookie-3", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho("Set-Cookie: sid=test-cookie-value-3; Path=/; HttpOnly", `Set-Cookie: ${DEFAULT_MARKER}`, "echo test-cookie-value-3", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho('{"cookie":"session=test-cookie-value-4; theme=dark"}', `{"cookie":"${DEFAULT_MARKER}"}`, "echo test-cookie-value-4", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho('{"cookie":"sid=\\"test-cookie-value-6\\"; theme=dark"}', `{"cookie":"${DEFAULT_MARKER}"}`, "echo test-cookie-value-6", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho("Cookie: session_token=plainword", `Cookie: ${DEFAULT_MARKER}`, "echo plainword", `echo ${DEFAULT_MARKER}`);
    // Cookies that are not credentials, and a Set-Cookie line's attributes, stay readable in later texts.
    const plain = createRedactionContext();
    expect(plain.clean("Cookie: cookie_consent=true; theme=dark; lang=en-US; consent=accepted")).toBe(`Cookie: ${DEFAULT_MARKER}`);
    plain.clean("Set-Cookie: dest=/docs?tab=1; Path=/docs; HttpOnly; SameSite=Strict");
    expect(plain.clean('prefers dark, consent accepted, en-US {"enabled": true} open /docs first HttpOnly Strict'))
      .toBe('prefers dark, consent accepted, en-US {"enabled": true} open /docs first HttpOnly Strict');
    const pass = btoa("test:test-pass");
    inPlaceAndEcho(`Authorization: Basic ${pass}`, `Authorization: Basic ${DEFAULT_MARKER}`, `echo ${pass} done`, `echo ${DEFAULT_MARKER} done`);
    inPlaceAndEcho("Proxy-Authorization: test-proxy-credential  ", `Proxy-Authorization: ${DEFAULT_MARKER}`, "echo test-proxy-credential", `echo ${DEFAULT_MARKER}`);
    // A scheme the renderer does not know is the first of several words: the token after it is the credential.
    inPlaceAndEcho("Authorization: Bot test-bot-credential.abc", `Authorization: ${DEFAULT_MARKER}`, "echo test-bot-credential.abc", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho("Proxy-Authorization: DPoP test-proof-value", `Proxy-Authorization: ${DEFAULT_MARKER}`, "echo test-proof-value DPoP", `echo ${DEFAULT_MARKER} DPoP`);
    inPlaceAndEcho("Authorization: token test-token-value", `Authorization: ${DEFAULT_MARKER}`, "the token was invalid", "the token was invalid");
    // The rest of the line is hidden but not remembered, and a parameter list is not one credential.
    const other = btoa("test:other");
    inPlaceAndEcho(`Authorization: Basic ${other} trailing words`, `Authorization: Basic ${DEFAULT_MARKER}`, `echo ${other} trailing words`, `echo ${DEFAULT_MARKER} trailing words`);
    inPlaceAndEcho('Authorization: Digest username="test-user", realm="test-realm"', `Authorization: Digest ${DEFAULT_MARKER}`, "username=alice realm", "username=alice realm");
    inPlaceAndEcho('Authorization: Digest username = "test-user", realm="test-realm"', `Authorization: Digest ${DEFAULT_MARKER}`, "username=alice realm", "username=alice realm");
    // A scheme name alone is not a credential.
    const schemes = createRedactionContext();
    schemes.clean("Authorization: Bearer");
    schemes.clean("Proxy-Authorization: Basic");
    expect(schemes.clean("Basic is off")).toBe("Basic is off");
    // After a scheme, a word that happens to be a scheme name is the credential.
    inPlaceAndEcho("Authorization: ApiKey negotiate", `Authorization: ${DEFAULT_MARKER}`, "echo negotiate", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho("Authorization: Bearer negotiate", `Authorization: Bearer ${DEFAULT_MARKER}`, "echo negotiate", `echo ${DEFAULT_MARKER}`);
    // A header inside escaped JSON: the rest of the line is hidden in place, and the credential learned ends at its
    // escaped line break.
    inPlaceAndEcho(JSON.stringify("Cookie: sid=test123abc\nstatus=ready"), `"Cookie: ${DEFAULT_MARKER}`, "echo test123abc", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho(JSON.stringify("Authorization: DPoP test-proof-value\nnext"), `"Authorization: ${DEFAULT_MARKER}`, "echo test-proof-value", `echo ${DEFAULT_MARKER}`);
    // A single-word credential followed by more of a JSON string, or by the string's end, is still the credential;
    // nothing on the next escaped line is learned.
    inPlaceAndEcho('{"msg":"Authorization: test-single-cred\\nHost: api"}', `{"msg":"Authorization: ${DEFAULT_MARKER}`, "echo test-single-cred Host", `echo ${DEFAULT_MARKER} Host`);
    inPlaceAndEcho('{"raw": "Authorization: test-single-cred", "status": 401}', `{"raw": "Authorization: ${DEFAULT_MARKER}`, "echo test-single-cred status", `echo ${DEFAULT_MARKER} status`);
    // A Python repr: a single quote opens the header, so the part up to the next single quote is remembered too.
    inPlaceAndEcho("{'raw': 'Authorization: test-single-cred', 'status': 401}", `{'raw': 'Authorization: ${DEFAULT_MARKER}`, "echo test-single-cred done", `echo ${DEFAULT_MARKER} done`);
    inPlaceAndEcho("{'raw': 'Authorization: Bearer test-single-cred', 'status': 401}", `{'raw': 'Authorization: Bearer ${DEFAULT_MARKER}`, "echo test-single-cred done", `echo ${DEFAULT_MARKER} done`);
    // An apostrophe can be part of the credential, which is remembered whole whatever is before the header.
    for (const first of [`{"raw":"Authorization: test-key'part","status":401}`, `{"raw":"debug 'Authorization: test-key'part","status":401}`, "Authorization: Bearer test-key'part", "saw 'Authorization: Bearer test-key'part"]) {
      const context = createRedactionContext();
      expect(context.clean(first), first).not.toContain("test-key");
      expect(context.clean("echo test-key'part done"), first).toBe(`echo ${DEFAULT_MARKER} done`);
    }
    inPlaceAndEcho(JSON.stringify("Authorization: DPoP\nrequest complete"), `"Authorization: ${DEFAULT_MARKER}`, "request complete", "request complete");
    inPlaceAndEcho(JSON.stringify("Cookie: sid=test123abc;\nrequest_id=trace1234567"), `"Cookie: ${DEFAULT_MARKER}`, "trace1234567 test123abc", `trace1234567 ${DEFAULT_MARKER}`);
    // An escaped tab still separates a scheme the renderer does not know from its credential.
    inPlaceAndEcho(JSON.stringify("Authorization: Bot\ttest-bot-tabbed"), `"Authorization: ${DEFAULT_MARKER}`, "echo test-bot-tabbed", `echo ${DEFAULT_MARKER}`);
    // A session cookie is a credential whatever its value looks like.
    inPlaceAndEcho("Set-Cookie: sid=testingword; Path=/", `Set-Cookie: ${DEFAULT_MARKER}`, "echo testingword", `echo ${DEFAULT_MARKER}`);
    inPlaceAndEcho("Cookie: PHPSESSID=plainsession", `Cookie: ${DEFAULT_MARKER}`, "echo plainsession", `echo ${DEFAULT_MARKER}`);
  });

  it("hides a header folded onto the lines after it, and remembers the credential there", () => {
    const M = DEFAULT_MARKER;
    inPlaceAndEcho("authorization: Bearer\n test-folded-cred", `authorization: ${M}\n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Authorization: Bearer\r\n\ttest-folded-cred\r\nHost: api", `Authorization: ${M}\r\n${M}\r\nHost: api`, "echo test-folded-cred", `echo ${M}`);
    // Blank lines are skipped; the first line starting in column 0 ends the header and stays readable.
    inPlaceAndEcho("Authorization: Bearer\n\n   test-folded-cred\nnext line ok", `Authorization: ${M}\n\n${M}\nnext line ok`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Authorization: Bearer test-first-cred\n  test-folded-more\nok", `Authorization: Bearer ${M}\n${M}\nok`, "echo test-first-cred", `echo ${M}`);
    inPlaceAndEcho("Proxy-Authorization:\tBasic\n\ttest-folded-basic", `Proxy-Authorization:\t${M}\n${M}`, "echo test-folded-basic", `echo ${M}`);
    inPlaceAndEcho("Cookie: theme=dark;\n session=test-folded-cookie", `Cookie: ${M}\n${M}`, "echo test-folded-cookie", `echo ${M}`);
    // A key on a folded line is still read, so its value is remembered too.
    inPlaceAndEcho("Authorization: Bearer test-first-cred\n  password=test-folded-pass\nok", `Authorization: Bearer ${M}\n${M}\nok`, "echo test-folded-pass", `echo ${M}`);
    // In a JSON string the fold is an escaped line break followed by a blank.
    inPlaceAndEcho(JSON.stringify({ msg: "authorization: Bearer\n test-folded-cred", n: 1 }), `{"msg":"authorization: ${M}`, "echo test-folded-cred", `echo ${M}`);
    // A scheme word alone at the end of a credential's line labels the credential folded onto the next one.
    inPlaceAndEcho("api_key=bearer\n test-folded-cred\nok", `api_key=${M}\n${M}\nok`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("token: Basic  \n\ttest-folded-basic", `token: ${M}\n${M}`, "echo test-folded-basic", `echo ${M}`);
    // A blank after the scheme, a written or escaped CRLF, and escaped blank lines still fold.
    inPlaceAndEcho("Authorization: Bearer \n test-folded-cred", `Authorization: Bearer \n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Authorization: Basic\t\r\n\ttest-folded-cred\r\nHost: x", `Authorization: Basic\t\r\n${M}\r\nHost: x`, "echo test-folded-cred", `echo ${M}`);
    for (const msg of ["Authorization: Bearer\r\n test-folded-cred", "Authorization: Bearer\n\n test-folded-cred", "Authorization: Bearer \n\ttest-folded-cred"]) {
      inPlaceAndEcho(JSON.stringify({ msg }), `{"msg":"Authorization: ${msg.includes("Bearer ") ? "Bearer " : ""}${M}`, "echo test-folded-cred", `echo ${M}`);
    }
    inPlaceAndEcho(JSON.stringify({ m: "api_key=bearer\n test-esc-cred" }), `{"m":"api_key=${M}`, "echo test-esc-cred", `echo ${M}`);
    // A quote inside the folded credential cannot cut what is remembered.
    inPlaceAndEcho('Authorization: Bearer\n test-prefix"test-suffix', `Authorization: ${M}\n${M}`, 'echo test-prefix"test-suffix', `echo ${M}`);
    inPlaceAndEcho('api_key=basic\n test-prefix"test-suffix', `api_key=${M}\n${M}`, 'echo test-prefix"test-suffix', `echo ${M}`);
    // A one-word credential on the header's own line is remembered whatever the indented line after it holds, and a
    // header name there is not taken for a credential.
    inPlaceAndEcho("headers:\n  Authorization: test-yaml-cred\n  Content-Type: application/json", `headers:\n  Authorization: ${M}\n${M}`,
      "echo test-yaml-cred Content-Type: x", `echo ${M} Content-Type: x`);
    inPlaceAndEcho("Proxy-Authorization: test-proxy-cred\n\tat handler (x.js:1)", `Proxy-Authorization: ${M}\n${M}`, "echo test-proxy-cred at", `echo ${M} at`);
    inPlaceAndEcho('{"m":"Authorization: test-json-cred\\n  Host: y"}', `{"m":"Authorization: ${M}`, "echo test-json-cred Host:", `echo ${M} Host:`);
    inPlaceAndEcho(" auth: basic\n username: alice\n realm: x", ` auth: ${M}\n${M}\n${M}`, "echo username: alice", "echo username: alice");
    // Cookies: a value that starts on the folded line, a first-line cookie kept apart from the next line's, and a
    // cookie header on a folded line of another header.
    inPlaceAndEcho("Cookie: PHPSESSID=\r\n test-folded-cred", `Cookie: ${M}\r\n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Cookie: testCookieValue123\n  theme=dark", `Cookie: ${M}\n${M}`, "echo testCookieValue123 dark", `echo ${M} dark`);
    inPlaceAndEcho("Authorization: Bearer test-outer-value\n Cookie: theme=light;\n  foo=bar;\n  PHPSESSID=test-folded-cred", `Authorization: Bearer ${M}\n${M}\n${M}\n${M}`,
      "echo test-folded-cred test-outer-value", `echo ${M} ${M}`);
    // Set-Cookie reads its one cookie; a cookie header on its folded line still learns its own; cookies folded in a
    // JSON string; a cookie value starting on a Set-Cookie line's folded line.
    inPlaceAndEcho("  Set-Cookie: theme=dark; Path=/\n  Cookie: session_token=test-sess-val", `  Set-Cookie: ${M}\n${M}`, "echo test-sess-val", `echo ${M}`);
    inPlaceAndEcho("  Set-Cookie: theme=dark; Path=/\n  Set-Cookie: sid=test-sid-val; Path=/", `  Set-Cookie: ${M}\n${M}`, "echo test-sid-val", `echo ${M}`);
    inPlaceAndEcho("Set-Cookie: sid=test-first-cred; Path=/\n Cookie: PHPSESSID=test-folded-cred", `Set-Cookie: ${M}\n${M}`,
      "echo test-folded-cred test-first-cred", `echo ${M} ${M}`);
    for (const m of ["Cookie: theme=dark;\n PHPSESSID=test-folded-cred", "Cookie: PHPSESSID=\n test-folded-cred"]) {
      inPlaceAndEcho(JSON.stringify({ m }), `{"m":"Cookie: ${M}`, "echo test-folded-cred", `echo ${M}`);
    }
    inPlaceAndEcho("Set-Cookie: sid=\n test-sc-cred; Path=/", `Set-Cookie: ${M}\n${M}`, "echo test-sc-cred", `echo ${M}`);
    // An escaped tab is a blank, not a line break; an escaped cookie quote does not end the JSON string; a nested
    // cookie header's value may start on its folded line; a cookie name folded before its `=` keeps its value.
    inPlaceAndEcho(JSON.stringify({ m: "Set-Cookie: PHPSESSID\t=test-folded-cred" }), `{"m":"Set-Cookie: ${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'Cookie: theme=dark;\n PHPSESSID="test-folded-cred"' }), `{"m":"Cookie: ${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Cookie: theme=\n Cookie: PHPSESSID=\n  test-folded-cred", `Cookie: ${M}\n${M}\n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("Cookie: PHPSESSID\r\n =test-folded-cred", `Cookie: ${M}\r\n${M}`, "echo test-folded-cred", `echo ${M}`);
    // A cookie written without a name stays remembered when the folded line after it starts with `=`.
    inPlaceAndEcho("Cookie: testCookieValue123\n =next", `Cookie: ${M}\n${M}`, "echo testCookieValue123", `echo ${M}`);
    // A quoted folded credential, a JSON string's closing quote kept out of what is remembered, a scheme the engine
    // does not know, and a whole token after a credential's own name.
    inPlaceAndEcho('api_key=bearer\n "test-folded-cred"', `api_key=${M}\n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'api_key=bearer\n "test-folded-cred"' }), `{"m":"api_key=${M}`, "echo test-folded-cred", `echo ${M}`);
    // A quoted folded credential is one value up to its closing quote, written or escaped, whatever it holds.
    inPlaceAndEcho('api_key=bearer\n "test-first-part test-second-part"', `api_key=${M}\n${M}`, "echo test-first-part test-second-part", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'api_key=bearer\n "test-first-part test-second-part"' }), `{"m":"api_key=${M}""}`,
      "echo test-first-part test-second-part", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'api_key=bearer\n "test-cred:"' }), `{"m":"api_key=${M}""}`, "echo test-cred:", `echo ${M}`);
    // A quoted folded credential holding its own quote mark is hidden and remembered whole, and so is text glued after
    // a closing quote.
    inPlaceAndEcho(`{"m":"api_key=bearer\\n 'test-ab'cd-cred'"}`, `{"m":"api_key=${M}`, "echo test-ab'cd-cred", `echo ${M}`);
    inPlaceAndEcho("Authorization: Bearer\n 'test-ab'cd-cred'", `Authorization: ${M}\n${M}`, "echo test-ab'cd-cred", `echo ${M}`);
    inPlaceAndEcho('Authorization: Bearer\n "test-ab"cd-cred"', `Authorization: ${M}\n${M}`, 'echo test-ab"cd-cred', `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'api_key=bearer\n "test-prefix"test-suffix' }), `{"m":"api_key=${M}`, 'echo test-prefix"test-suffix', `echo ${M}`);
    // A backslash ending the credential before the JSON string's closing quote is part of it.
    inPlaceAndEcho(JSON.stringify({ m: "api_key=bearer\n test-folded-cred\\" }), `{"m":"api_key=${M}`, "echo test-folded-cred\\", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ m: 'Authorization: Bearer\n test-prefix"test-suffix' }), `{"m":"Authorization: ${M}`, 'echo test-prefix"test-suffix', `echo ${M}`);
    inPlaceAndEcho("Authorization: Custom\n test-folded-cred", `Authorization: ${M}\n${M}`, "echo test-folded-cred", `echo ${M}`);
    inPlaceAndEcho("api_key=basic\n test-prefix=test-tail", `api_key=${M}\n${M}`, "echo test-prefix=test-tail", `echo ${M}`);
    // Without a fold, the next line is not part of the header.
    inPlaceAndEcho("Authorization: Bearer\nnext line ok", `Authorization: ${M}\nnext line ok`, "echo next line ok", "echo next line ok");
    inPlaceAndEcho("api_key=bearer\nstatus ok", `api_key=${M}\nstatus ok`, "echo status ok", "echo status ok");
  });

  it("reads folded header lines in linear work", () => {
    for (const unit of ["Authorization: Bearer\n ", "Authorization: x\n authorization: y\n", "token=bearer\n token=bearer \n", "Cookie: a=b;\n\n\t",
      "Authorization: x\n Cookie: a=\n ", "Cookie: a=\n\n", "Authorization: Bearer\\n\\n\\t", "token=bearer\\n\\n ", "token=bearer\\n x\\n",
      "  Set-Cookie: a=\n", " Cookie: a=b;\n Cookie: c=\n", "Cookie: a=b;\\n c=d\\n ", "token=bearer\n \\\"x\\\" ",
      "token=bearer\n \"x ", " Cookie: a\n =\n", " Cookie: a=\n Cookie: b=\n", "token=bearer\n 'a'a'a ", "Cookie: a\n =b;"]) {
      const text = unit.repeat(Math.ceil(500_000 / unit.length));
      const context = createRedactionContext();
      context.clean(text);
      expect(context.lastWork, unit).toBeLessThanOrEqual(48 * text.length);
    }
  }, 30_000);

  it("hides and remembers a credential folded after an authorization header whose value reads as a type", () => {
    const M = DEFAULT_MARKER;
    for (const [value, hidden] of [
      ["test-typed-cred", M], ["Bearer test-typed-cred", M], ["Basic test-typed-cred", M], ["Custom test-typed-cred", M],
      ["''test-typed-cred''", M], ["Bearer\n test-typed-cred", `${M}\n${M}`],
    ]) {
      inPlaceAndEcho(`Authorization: string\n ${value}\nnext`, `Authorization: string\n ${hidden}\nnext`, "echo test-typed-cred string", `echo ${M} string`);
    }
    inPlaceAndEcho("Authorization: string | null\r\n\ttest-typed-cred", `Authorization: string | null\r\n\t${M}`, "echo test-typed-cred", `echo ${M}`);
    inPlaceAndEcho("Cookie: string\n sid=test-typed-cred; theme=dark", `Cookie: string\n ${M}`, "echo test-typed-cred dark", `echo ${M} dark`);
    // The credential after a scheme may be quoted, on a written fold and on one in a JSON string.
    for (const scheme of ["Bearer", "Basic", "Custom"]) {
      for (const quoted of ["test-typed-cred", '"test-typed-cred"', "'test-typed-cred'", "''test-typed-cred''"]) {
        const header = `Authorization: string\n ${scheme} ${quoted}`;
        inPlaceAndEcho(`${header}\nnext`, `Authorization: string\n ${M}\nnext`, "echo test-typed-cred", `echo ${M}`);
        inPlaceAndEcho(JSON.stringify({ h: header }), `{"h":"Authorization: ${M}`, "echo test-typed-cred", `echo ${M}`);
      }
    }
    inPlaceAndEcho("Proxy-Authorization: string\n Basic 'test pass phrase'", `Proxy-Authorization: string\n ${M}`, "echo test pass phrase", `echo ${M}`);
    // A declaration's next line is not a folded credential.
    for (const text of ["interface H {\n  authorization: string\n  cookie?: string\n}", "f(\n  authorization: string\n  ) {", "  authorization: string\n  // the caller's\n", "authorization: string\nnext"]) {
      expect(redactText(text)).toBe(text);
    }
    // Nor is the rest of a type, or any other member or statement: it stays, and so do its words later.
    for (const line of ["| CustomAuth", "| CustomAuth\n    | OtherAuth;", "& { scheme: CustomAuth }", "| 'CustomAuth'", "private readonly baseUrl: CustomAuth", "static readonly CustomAuth = 1", "constructor(options: CustomAuth) {",
      "constructor(private readonly options: CustomAuth) {", "constructor(\n    options: CustomAuth", "[key: string]: CustomAuth", "send(): CustomAuth", "send<T>(value: T): CustomAuth", "#CustomAuth: number", "return CustomAuth", "if (CustomAuth) {",
      "retries = CustomAuth", "@CustomAuth()", "* CustomAuth", "*/", "| readonly CustomAuth[]", "| `Bearer ${CustomAuth}`"]) {
      const text = `class H {\n  authorization: string\n  ${line}\n  plainMember: number\n}`;
      inPlaceAndEcho(text, text, "echo CustomAuth readonly plainMember", "echo CustomAuth readonly plainMember");
    }
    // A credential holding such punctuation is still hidden.
    for (const value of ["|test-typed-cred", "test(typed-cred", "test[typed]cred", "privatetest-typed-cred", "private test-typed-cred", "return test-typed-cred"]) {
      expect(redactText(`Authorization: string\n ${value}`)).toBe(`Authorization: string\n ${M}`);
    }
  });

  it("hides a single-quoted value holding an apostrophe up to its closing quote", () => {
    const M = DEFAULT_MARKER;
    for (const name of ["token", "token[a][b][c][d]"]) {
      inPlaceAndEcho(`?${name}='test-it's&also-secret'&q=1`, `?${name}='${M}'&q=1`, "echo test-it's&also-secret", `echo ${M}`);
      // The part up to the apostrophe, which may be the whole value, is remembered too.
      inPlaceAndEcho(`?${name}='test-it's&also-secret'&q=1`, `?${name}='${M}'&q=1`, "echo test-it's", `echo ${M}`);
    }
    inPlaceAndEcho("--token 'test-it's&also-secret' next", `--token '${M}' next`, "echo test-it's&also-secret", `echo ${M}`);
    inPlaceAndEcho("cookie='sid=test-it's&also-secret'", `cookie='${M}'`, "echo test-it's&also-secret then test-it's", `echo ${M} then ${M}`);
    inPlaceAndEcho("password='test-it's a pass phrase' next", `password='${M}' next`, "echo test-it's a pass phrase", `echo ${M}`);
    // A word of the value may start with a hyphen, as an option does.
    inPlaceAndEcho("password='test-it's a pass -phrase' next", `password='${M}' next`, "echo test-it's a pass -phrase", `echo ${M}`);
    // Nor does a double quote in the value, before or after such a word, make its closing quote part of an argument.
    for (const value of ["test-it's a \"pass -phrase", "test-it's a -word \"phrase", "test-it's a -word \"don't say\" it", "test-it's a -word \"don't say", "test-it's \"a\" -word \"phrase"]) {
      inPlaceAndEcho(`password='${value}' next`, `password='${M}' next`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(`--token '${value}'`, `--token '${M}'`, `echo ${value}`, `echo ${M}`);
    }
    // A value may end in `=` or a blank after such a word, and an apostrophe may end one of its words.
    for (const value of ["test-it's a -word \"phrase=", "test-it's a \"pass -phrase=", "test-it's a -word \"don't say\" x=", "test-it's a -word ", "test-users' secret words", "test-users' secret words=",
      "test-users' bob's 'quoted' words", "test-users' -word \"phrase", `test-users'${" it's".repeat(300)} words`]) {
      inPlaceAndEcho(`password='${value}' next`, `password='${M}' next`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(`--token '${value}' --label 'x y'`, `--token '${M}' --label 'x y'`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(`password='${value}' next`, `password='${M}' next`, "echo test-users", `echo ${value.startsWith("test-users") ? M : "test-users"}`);
    }
    inPlaceAndEcho(JSON.stringify({ m: "password='test-users' secret words'" }), `{"m":"password='${M}'"}`, "echo test-users' secret words", `echo ${M}`);
    // A closing quote before a blank still ends the value where only whole strings and words with apostrophes follow.
    for (const next of ["user='bob' isn't here", "user='' x", "user=' ' x", "--label 'x y' --other \"it's ready\"", "name='it''s' x", "f('x', 'y')", "user:'bob'"]) {
      expect(redactText(`password='test-closed' ${next}`)).toBe(`password='${M}' ${next}`);
    }
    // A very long one is hidden and remembered whole too, also written in JSON.
    for (const more of [" long words".repeat(400), " long words".repeat(5_900), "&also'more".repeat(1_000), "&also'more".repeat(6_000)]) {
      const value = `test-it's${more}`;
      expect(value.length).toBeGreaterThan(4_096);
      inPlaceAndEcho(`token='${value}' next`, `token='${M}' next`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(`token='${value}' next`, `token='${M}' next`, JSON.stringify({ m: value }), `{"m":"${M}"}`);
      const json = JSON.stringify(value);
      const encoded = encodeURIComponent(value);
      for (const echo of [json.replace(/&/g, "\\u0026"), json.replace(/&/g, "\\u0026").replace(/'/g, "\\u0027"), `"${encoded}"`, `"${encoded.replace(/%20/g, "+").replace(/'/g, "%27")}"`]) {
        inPlaceAndEcho(`token='${value}' next`, `token='${M}' next`, `{"m":${echo}}`, `{"m":"${M}"}`);
      }
    }
    // A value inside the text an apostrophe added to an earlier one is remembered up to its own closing quote.
    for (const value of ["test-it's&also-secret", "test-it's&bob's&more", `test-it's${"&bob's".repeat(12)}`, `test-it's${"&bob's".repeat(300)}`, "test-it's and more:'tail", "test-it's&x,'y", "test-it's (a:'b="]) {
      inPlaceAndEcho(`?token='test-a'b&password='${value}'&q=1`, `?token='${M}'&q=1`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(`?token='test-a'b&password='${value}'x&api_key='test-c'&q=1`, `?token='${M}'&q=1`, "echo test-c", `echo ${M}`);
    }
    inPlaceAndEcho("?token='test-a'b&password='test-users' secret words'&q=1", `?token='${M}'&q=1`, "echo test-users' secret words", `echo ${M}`);
    // So is the part up to the apostrophe, also where the key is itself in another value.
    inPlaceAndEcho("token=token='test-it's more' next", `${M}=${M}' next`, "echo test-it's", `echo ${M}`);
    // Text glued to the first closing quote makes that quote an apostrophe as well, so the value runs on to the last quote
    // that may close it. A credential in the text hidden with it is remembered on its own.
    inPlaceAndEcho("--token 'test-a'b --password 'test-second-cred'", `--token '${M}'`, "echo test-second-cred then test-a", `echo ${M} then ${M}`);
    inPlaceAndEcho("--token 'test-cred'suffix --label 'x y' next", `--token '${M}' next`, "echo test-cred", `echo ${M}`);
    expect(redactText("--token 'test-cred'suffix --label ready")).toBe(`--token '${M} --label ready`);
    // A quote that a delimiter follows closes the value, and so does one with no later quote on its line.
    expect(redactText("{'password': 'test-closed', 'user': 'bob's'}")).toBe(`{'password': '${M}', 'user': 'bob's'}`);
    expect(redactText("token='test-closed'x y\nz'w")).toBe(`token='${M} y\nz'w`);
  });

  it("hides a single-quoted value whole whatever punctuation follows its apostrophes and its closing quote", () => {
    const M = DEFAULT_MARKER;
    const punctuation = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~", " ", ""];
    for (const inner of punctuation) {
      for (const outer of punctuation) {
        const context = createRedactionContext();
        const values = [`test-it'${inner}more secret-tail`, `test-users'${inner} secret words`, `test-it's a -word${inner} x='${inner}y last`, `test-users'${inner}secret&more x=`];
        for (const value of values) {
          // `x=''` reads as an empty string of its own.
          if (outer === "'" && value.endsWith("=")) continue;
          for (const [before, after] of [["password='", " next"], ["?token='", "&q=1"], ["--token '", ""]]) {
            const cleaned = context.clean(`${before}${value}'${outer}${after}`);
            expect(cleaned.slice(0, before.length + M.length), value).toBe(before + M);
            expect(cleaned, value).not.toMatch(/test|more|secret|last|word /);
          }
          expect(context.clean(`echo ${value} end`), value).toBe(`echo ${M} end`);
        }
      }
    }
  }, 30_000);

  it("remembers a single-quoted value up to each quote that may close it", () => {
    const M = DEFAULT_MARKER;
    // A later quote on the line may close the value too, so the text up to it is hidden, and either end is remembered.
    for (const [value, next, rest] of [["test-it's a -word x=", " \"the users' guide\"", " guide\""], ["test-users' secret words", " for the users' list", " list"],
      ["test-users'-group secret words", ". The users' list", " list"], [`test-users'${" bob's' secret'".repeat(40)} words`, " the users' list", " list"],
      [`test-it's${" long words".repeat(500)}`, " the users' list", " list"]]) {
      inPlaceAndEcho(`password='${value}'${next}`, `password='${M}'${rest}`, `echo ${value}`, `echo ${M}`);
    }
    inPlaceAndEcho("cookie='sid=test-it'$x' for the users' list", `cookie='${M}' list`, "echo test-it'$x", `echo ${M}`);
    // Whole strings and words with apostrophes after a closing quote leave no doubt.
    for (const next of ["user='bob', x='y z'", "&user='bob'&x='c'd'", ", 'user': 'bob's', 'n': ''", "; isn't 'x y'.", "; he's 'x' (it's 'y')", ` ${"x='a b' ".repeat(50)}`]) {
      expect(redactText(`password='test-closed'${/^\w/.test(next) ? " " : ""}${next}`)).toBe(`password='${M}'${/^\w/.test(next) ? " " : ""}${next}`);
    }
  });

  it("counts each spelling of a long value once, however it is seen again", () => {
    const context = createRedactionContext();
    const values = [1, 2, 3, 4].map((n) => `test-it's${n}${"&also'more".repeat(5_900)}`);
    for (const value of values) context.clean(`token='${value}' next`);
    for (const value of values) context.clean(JSON.stringify({ token: value }));
    expect(context.clean("plain text")).toBe("plain text");
    for (const value of values) expect(context.clean(`echo ${value} end`)).toBe(`echo ${DEFAULT_MARKER} end`);
  }, 30_000);

  it("remembers the credentials of every header on one JSON line", () => {
    const M = DEFAULT_MARKER;
    inPlaceAndEcho(JSON.stringify({ h: "Set-Cookie: theme=dark\n Cookie: sid=test-later-cred" }), `{"h":"Set-Cookie: ${M}`, "echo test-later-cred dark", `echo ${M} dark`);
    inPlaceAndEcho(JSON.stringify({ a: "Cookie: theme=dark", b: "Cookie: sid=test-later-cred", status: 401 }), `{"a":"Cookie: ${M}`,
      "echo test-later-cred dark status", `echo ${M} dark status`);
    inPlaceAndEcho(JSON.stringify({ a: "Authorization: test-first-cred", b: "Proxy-Authorization: Basic test-later-cred", c: "Set-Cookie: sid=test-third-cred; Path=/" }),
      `{"a":"Authorization: ${M}`, "echo test-first-cred test-later-cred test-third-cred Path", `echo ${M} ${M} ${M} Path`);
    inPlaceAndEcho(JSON.stringify({ a: "Authorization: test-first-cred", Cookie: "sid=test-later-cred" }), `{"a":"Authorization: ${M}`, "echo test-later-cred", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify({ a: "Cookie: theme=dark", b: "Authorization: Bearer\n test-later-cred" }), `{"a":"Cookie: ${M}`, "echo test-later-cred", `echo ${M}`);
    // Header-like text in a value starts no header: the value is remembered whole.
    for (const value of ["Cookie:test-later-cred", "test-a/Cookie:test-later-cred", "Cookie:Cookie:test-later-cred", "Authorization:test-later-cred"]) {
      inPlaceAndEcho(JSON.stringify({ a: "Cookie: theme=dark", b: `Cookie: sid=${value}`, c: "x" }), `{"a":"Cookie: ${M}`, `echo ${value}`, `echo ${M}`);
      inPlaceAndEcho(JSON.stringify({ a: "Cookie: theme=dark", b: `Cookie: sid=${value}; lang=en` }), `{"a":"Cookie: ${M}`, `echo ${value}`, `echo ${M}`);
    }
    inPlaceAndEcho(JSON.stringify({ a: "Cookie: theme=dark", b: "Authorization: Bearer test-a/Cookie:test-later-cred" }), `{"a":"Cookie: ${M}`, "echo test-a/Cookie:test-later-cred", `echo ${M}`);
    // A further header whose value reads as a type holds no credential on its line, only one folded after it.
    for (const text of ["function h(cookie: Cookie, authorization: string): Promise<void>", "{ cookie: Cookie; authorization: string; userId: string }"]) {
      const context = createRedactionContext();
      context.clean(text);
      expect(context.clean("echo Promise<void> userId: string")).toBe("echo Promise<void> userId: string");
    }
    // A cookie header on a folded line is read whole, also after one on another header's line or a type.
    for (const before of ["Authorization: x Cookie: foo=", "Cookie: string\n foo=", "Authorization: x; Cookie: string\n foo="]) {
      const context = createRedactionContext();
      expect(context.clean(`${before}\n Cookie: sid\n =\n test-folded-cred`), before).not.toContain("test-folded-cred");
      expect(context.clean("echo test-folded-cred"), before).toBe(`echo ${M}`);
    }
    inPlaceAndEcho("Cookie: theme=dark; Authorization: string\n test-later-cred", `Cookie: ${M}\n${M}`, "echo test-later-cred string", `echo ${M} string`);
  });

  it("remembers a folded credential in doubled quotes without them", () => {
    const M = DEFAULT_MARKER;
    for (const [quoted, bare] of [["''test-dq''", "test-dq"], ["'''test-dq'''", "test-dq"], ["''test-it's''", "test-it's"], ["''test-dq second''", "test-dq second"],
      ["''test-it's second third''", "test-it's second third"], ["'''test-it's second third'''", "test-it's second third"], ['""test-a" second third""', 'test-a" second third']]) {
      inPlaceAndEcho(`Authorization: Bearer\n ${quoted}`, `Authorization: ${M}\n${M}`, `echo ${bare}`, `echo ${M}`);
      inPlaceAndEcho(`api_key=bearer\n ${quoted}`, `api_key=${M}\n${M}`, `echo ${bare}`, `echo ${M}`);
      inPlaceAndEcho(JSON.stringify({ m: `api_key=bearer\n ${quoted} next` }), `{"m":"api_key=${M} next"}`, `echo ${bare}`, `echo ${M}`);
    }
  });

  it("remembers a plain nameless cookie before a folded `=`", () => {
    const M = DEFAULT_MARKER;
    inPlaceAndEcho("Cookie: test-nameless-x\n  =y", `Cookie: ${M}\n${M}`, "echo test-nameless-x", `echo ${M}`);
    inPlaceAndEcho("Set-Cookie: test-nameless-x\n  =y", `Set-Cookie: ${M}\n${M}`, "echo test-nameless-x", `echo ${M}`);
    inPlaceAndEcho(JSON.stringify("Cookie: test-nameless-x\n  =y"), `"Cookie: ${M}`, "echo test-nameless-x", `echo ${M}`);
    // A CRLF fold, and one over blank lines, reads the same, written or escaped in a JSON string.
    for (const fold of ["\r\n", "\r\n\r\n", "\n\n", "\r\n \r\n"]) {
      for (const name of ["Cookie", "Set-Cookie"]) {
        const header = `${name}: test-nameless-x${fold}  =y`;
        inPlaceAndEcho(JSON.stringify(header), `"${name}: ${M}`, "echo test-nameless-x", `echo ${M}`);
        const context = createRedactionContext();
        expect(context.clean(header)).not.toContain("test-nameless-x");
        expect(context.clean("echo test-nameless-x")).toBe(`echo ${M}`);
      }
    }
    // One that only starts with the marker is a value.
    for (const header of ["Cookie: -----test-nameless-x1\n  =y", "Set-Cookie: -----test-nameless-x1\n  =y", JSON.stringify("Cookie: -----test-nameless-x1\n  =y")]) {
      const context = createRedactionContext({ marker: "-----" });
      expect(context.clean(header)).not.toContain("test-nameless-x1");
      expect(context.clean("echo -----test-nameless-x1")).toBe("echo -----");
    }
    // A plain nameless cookie with no folded `=` after it stays readable later.
    inPlaceAndEcho("Cookie: plainword", `Cookie: ${M}`, "echo plainword", "echo plainword");
  });

  it("charges all of a quoted folded credential's tail, and counts each closing quote's own backslashes", () => {
    const work = (text: string) => {
      const context = createRedactionContext();
      context.clean(text);
      return context.lastWork;
    };
    // The text after the closing quote is read for a later one up to the next blank, though there is none.
    const tail = "b".repeat(20_000);
    expect(work(`api_key=bearer\n 'a'${tail}`) - work(`api_key=bearer\n a${tail}`)).toBeGreaterThanOrEqual(tail.length);
    // The JSON string's own quote is not another closing quote, so the backslash before it is not remembered.
    inPlaceAndEcho(JSON.stringify({ m: 'api_key=bearer\n "test-slash"' }), `{"m":"api_key=${DEFAULT_MARKER}`, "echo test-slash\\ x", `echo ${DEFAULT_MARKER}\\ x`);
  });

  it("reads typed folds, apostrophes, further headers and doubled quotes in linear work", () => {
    for (const unit of ["authorization: string\n x ", "authorization: string\n ", " cookie: string\n a=b;\n", "cookie: string\n =", "token='a'b ", "token='a'b'", "token='a'b&",
      "--token 'a'b ", "cookie='a'b;", '"Cookie: a=b","', '"Authorization: x","', "Cookie: a=b ", "Authorization: x ", "Cookie: a\\n =b", "Set-Cookie: a\\n Cookie: b=\\n ",
      "'Authorization: Bearer\\n ", '"Cookie":"', "Cookie: [", "Authorization: x=' ", "cooki%65: a ", "token=bearer\n ''a'' ", "token=bearer\n ''''", "Cookie: a\n =\n",
      "token='a'b --c 'd ", "token='a'b 'c ", "authorization: string\n | a", "authorization: string\n a(", "Cookie: a; Authorization: string;", "Cookie: a; Authorization: string\n b ",
      "token='a'b&password='it's&", "token='a'b&x==", "Cookie: a\\r\\n =b", "Cookie: a\n\n\n", "\n", "Authorization: string\n Custom 'a' ", "Authorization: string\\n Custom 'a' ", "Authorization: string\\n",
      "token='a'b --c \"d'e ", "token='a'b --c \"d'e\" ", "token='a'b -c \"d'e\" f'g ", "token='a'b&password='i's's's's's's's's's's&", "token=bearer\n ''a'b c'' ", "token=bearer\n ''a'b ", "token=bearer\n \\'\\'a\\\\",
      "token='a' b' ", "token='a' 'b ", "token='a' b=' ", "token='a' 'b' ", "token='a' it's ", "token='a'b --c=' ", "token='a'b&password='it's a:'b&", "token='a'b&password='c' d' ", "token='a'b&password='", "--token 'a' b'c ",
      "token='a'. b'. ", "token='a'-'", "token=''", "token='a' ' b", "token='it's' users' ", "cookie='a=b' c' ", "token='a', 'b' ", "Cookie: a=Cookie:", "Cookie: a=b/Authorization:x", "Authorization: Cookie:"]) {
      const text = unit.repeat(Math.ceil(250_000 / unit.length));
      const context = createRedactionContext();
      const started = performance.now();
      context.clean(text);
      expect(context.lastWork, unit).toBeLessThanOrEqual(48 * text.length);
      // A generous guard against work no count shows.
      expect(performance.now() - started, unit).toBeLessThan(10_000);
    }
  }, 60_000);

  it("reads a credential name followed by bracketed segments as that credential", () => {
    const M = DEFAULT_MARKER;
    for (const name of ["token[a]", "token[a][b][c][d]", "token[a][b][c][d][e][f]", "token%5Ba%5D%5Bb%5D%5Bc%5D%5Bd%5D", "user[token][0][x]", "client_secret[key][0]", "id_token[]", "user%5B%61%5D%5Btoken%5D%5B0%5D", "user[%78password][password][0]"]) {
      inPlaceAndEcho(`https://search.test/?${name}=test-bracket-value`, `https://search.test/?${name}=${M}`, "echo test-bracket-value", `echo ${M}`);
    }
    inPlaceAndEcho("https://search.test/?token[a][b][c][d]=test-bracket-i&q=1", `https://search.test/?token[a][b][c][d]=${M}`, "echo test-bracket-i", `echo ${M}`);
    // Names that only hold a credential word inside a segment's name stay readable, as do plain bracketed keys.
    const plain = createRedactionContext();
    expect(plain.clean("items[0]=a&tokens[count]=3&maxTokens[0]=4096&session[page]=2")).toBe("items[0]=a&tokens[count]=3&maxTokens[0]=4096&session[page]=2");
    // A name with many segments is classified in linear work, escaped segments too.
    const text = `token${"[a]".repeat(200_000)}=test-deep-value`;
    const context = createRedactionContext();
    expect(context.clean(text)).toBe(`token${"[a]".repeat(200_000)}=${M}`);
    expect(context.lastWork).toBeLessThanOrEqual(48 * text.length);
    const escaped = `user${"[%78token]".repeat(64_000)}=x`;
    const started = performance.now();
    context.clean(escaped);
    expect(context.lastWork).toBeLessThanOrEqual(48 * escaped.length);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("classifies a key once for every element of the array under it", () => {
    const name = "k".repeat(20_000);
    const text = `password={"${name}":[${Array(20_000).fill('"word"').join(",")}]}`;
    const context = createRedactionContext();
    const started = performance.now();
    context.clean(text);
    expect(context.lastWork).toBeLessThanOrEqual(48 * text.length);
    // Classifying the key per element was uncharged quadratic work (about 45 s here), which no work count shows: a
    // generous guard a loaded runner still passes (the linear read takes milliseconds).
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("charges sorting the spans and the private-key header search to the work count", () => {
    // Same length, same rules: one text has 50,000 spans to sort, the other none.
    const context = createRedactionContext({ knownSecrets: ["q"] });
    context.clean("q ".repeat(50_000));
    const withSpans = context.lastWork;
    context.clean("r ".repeat(50_000));
    expect(withSpans - context.lastWork).toBeGreaterThanOrEqual(50_000 * Math.ceil(Math.log2(50_000)));
    // A text with no header is searched whole, and a text with blocks is charged for its gaps too.
    const none = new Work(Number.MAX_SAFE_INTEGER);
    privateKeyFindings("z".repeat(10_000), none);
    expect(none.count).toBeGreaterThanOrEqual(10_000);
    const gaps = new Work(Number.MAX_SAFE_INTEGER);
    privateKeyFindings(`${"z".repeat(10_000)}${BEGIN_KEY}\nb\n${END_KEY}${"z".repeat(10_000)}`, gaps);
    expect(gaps.count).toBeGreaterThanOrEqual(20_000);
  });

  it("registers a value both key scans find once", () => {
    // Both key scans read the quoted value (2 per character), its text is read once to find duplicates (1) and the
    // registry matches it (1): each registration adds 1 more, so one keeps the difference near 5 per character, where
    // two would make it 6.
    const value = fake("test-", "v".repeat(20_000));
    const work = (text: string) => {
      const context = createRedactionContext();
      context.clean(text);
      return context.lastWork;
    };
    expect(work(`password="${value}"`) - work(`nothing="${value}"`)).toBeLessThan(5.5 * value.length);
    // A context whose work limit fits one clean exactly keeps its later cleans readable.
    const limit = work('user=alice password="test-value"');
    const small = createRedactionContext({ maxWork: limit });
    expect(small.clean('user=alice password="test-value"')).toBe(`user=alice password="${DEFAULT_MARKER}"`);
    expect(small.clean("status=ready")).toBe("status=ready");
  });
});

describe("diagnostics never hold captured values", () => {
  const known = fake("test-", "diagnostic-known");
  const learned = fake("test-", "diagnostic-learned");

  function used(): RedactionContext {
    const context = createRedactionContext({ knownSecrets: [known], secretFields: ["x-field"] });
    context.clean(`password=${learned}`);
    return context;
  }

  const views = (context: RedactionContext): string[] => [
    String(context), `${context}`, context.toString(), JSON.stringify(context), JSON.stringify({ context }),
    inspect(context, { showHidden: true, depth: Infinity, getters: true }), inspect({ nested: [context] }, { showHidden: true, depth: Infinity }),
    JSON.stringify(Object.getOwnPropertyNames(context)), String(Object.getOwnPropertySymbols(context).length),
  ];

  it("keeps them out of toString, inspect and JSON", () => {
    for (const view of views(used())) {
      expect(view).not.toContain(known);
      expect(view).not.toContain(learned);
    }
  });

  it("keeps them out of thrown errors", () => {
    const context = used();
    const errors: unknown[] = [];
    const capture = (fn: () => unknown) => { try { fn(); } catch (error) { errors.push(error); } };
    capture(() => context.clean(42 as unknown as string));
    capture(() => context.addSecret({ toString: () => known } as unknown as string));
    context.discard();
    capture(() => context.clean(known));
    capture(() => context.lastWork);
    // A hostile option list whose iteration throws an error holding a value, or yields a non-string.
    capture(() => createRedactionContext({ knownSecrets: { *[Symbol.iterator]() { yield known; throw new Error(known); } } }));
    capture(() => createRedactionContext({ knownSecrets: [known, { toString: () => learned }] as unknown as string[] }));
    capture(() => createRedactionContext({ knownSecrets: new Proxy([known], { get: () => { throw new Error(learned); } }) }));
    capture(() => createRedactionContext({ get knownSecrets(): string[] { throw new Error(known); } }));
    expect(errors).toHaveLength(8);
    for (const error of errors) {
      const text = [String(error), (error as Error).stack, inspect(error, { showHidden: true, depth: Infinity }), JSON.stringify(error)].join("\n");
      expect(text).not.toContain(known);
      expect(text).not.toContain(learned);
    }
  });

  it("forgets every value when discarded", () => {
    const context = used();
    context.discard();
    expect(() => context.clean("x")).toThrow("redaction context was discarded");
  });
});

describe("browser bundle", () => {
  const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

  async function nodeImports(entry: string): Promise<string[]> {
    const found: string[] = [];
    const recordBuiltins: Plugin = {
      name: "record-builtins",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => builtins.has(args.path) || args.path.startsWith("node:")
          ? (found.push(args.path), { path: args.path, external: true })
          : undefined);
      },
    };
    await build({ entryPoints: [entry], bundle: true, write: false, platform: "browser", format: "esm", target: ["es2022"], logLevel: "silent", plugins: [recordBuiltins] });
    return found;
  }

  it("builds the ./redaction subpath for a browser target with no Node built-in import", async () => {
    expect(await nodeImports(here("../index.ts"))).toEqual([]);
  }, 60_000);

  it("detects a Node built-in import (the package root imports one)", async () => {
    expect(await nodeImports(here("../../index.ts"))).toContain("node:crypto");
  }, 60_000);
});
