import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

import { allCases } from "../../../test/redaction-corpus/cases/index.js";
import { evaluate, flatten, resolveCase } from "../../../test/redaction-corpus/evaluate.js";
import { readFloor } from "../../../test/redaction-corpus/floor-suite.js";
import { buildInput, fake, PRODUCTS, type RedactionCase } from "../../../test/redaction-corpus/schema.js";
import * as publicCore from "../../index.js";
import { createRedactionContext, DEFAULT_MARKER, redactText, type RedactionContext } from "../index.js";
import { Work, WorkLimitError } from "../work.js";
import { BEGIN_KEY, END_KEY } from "./pem-fixtures.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Remove this test when @secfn/core exports the redaction API.
it("keeps redaction functions out of the @secfn/core entry point", () => {
  expect(publicCore).not.toHaveProperty("createRedactionContext");
  expect(publicCore).not.toHaveProperty("redactText");
});

/** Text corpus cases grouped by tracking issue. */
const DEFERRED: Record<string, readonly string[]> = {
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
    "apifn/families/2273-file-two-slashes-fail-closed",
  ],
  "SEC-16": [
    ...["041", "042", "043", "054", "062", "063", "064", "065", "066", "067", "068", "069", "070", "073", "078", "079", "083", "084",
      "085", "086", "087", "088", "089", "090", "091", "093", "103", "104", "105", "108"].map((n) => `apifn/vectors/shape-${n}`),
    "apifn/vectors/configured-4",
    ...["022", "024", "025", "029"].map((n) => `apifn/vectors/structured-${n}`),
    "apifn/families/0741-start-tag-past-element-window", "apifn/families/1246-element-over-url-token",
    "apifn/families/1410-url-attribute-kept",
  ],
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

  it("validates the text corpus tracking list", () => {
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

describe("Authorization echoes (SEC-75)", () => {
  const credential = "test-cred-1";
  const padded = btoa("test:padded-cred").replace(/=*$/, "=");
  const marker = DEFAULT_MARKER;

  function hidesInPlaceAndOnEcho(first: string, value: string, expected: string, safe = "request rejected", replacement = marker) {
    const context = createRedactionContext({ marker: replacement });
    const clean = context.clean(first);
    expect(clean).toBe(expected);
    const later = `echo ${value} ${safe}`;
    expect(context.clean(later)).toBe(`echo ${replacement} ${safe}`);
    expect(context.clean(clean)).toBe(clean);
    expect(context.clean(later)).toBe(`echo ${replacement} ${safe}`);
  }

  function checksEcho(first: string, expected: string, later: string, echo: string, replacement = marker) {
    const context = createRedactionContext({ marker: replacement });
    const clean = context.clean(first);
    expect(clean).toBe(expected);
    expect(context.clean(later)).toBe(echo);
    expect(context.clean(clean)).toBe(clean);
    expect(context.clean(later)).toBe(echo);
  }

  it.each(["Basic", "Bot"])("1: remembers a credential after %s and a marker", (scheme) => {
    const shown = scheme === "Basic" ? "Basic " : "";
    hidesInPlaceAndOnEcho(`Authorization: ${scheme} ${marker} ${credential}`, credential, `Authorization: ${shown}${marker}`);
  });

  it("2: remembers a credential folded after a marker and scheme", () => {
    hidesInPlaceAndOnEcho(`Authorization: ${marker} Basic\n ${credential}`, credential, `Authorization: ${marker}\n${marker}`);
  });

  it("3: hides an ambiguous scheme and credential on echo after a marker", () => {
    const context = createRedactionContext({ marker });
    const clean = context.clean(`Authorization: ${marker} Custom ${credential}`);
    expect(clean).toBe(`Authorization: ${marker}`);
    const later = `echo ${credential} Custom configured`;
    expect(context.clean(later)).toBe(`echo ${marker} ${marker} configured`);
    expect(context.clean(clean)).toBe(clean);
    expect(context.clean(later)).toBe(`echo ${marker} ${marker} configured`);
  });

  it("4: remembers both candidates after an ambiguous schemeless credential", () => {
    checksEcho("Authorization: test/cred+1= rejected", `Authorization: ${marker}`, "echo test/cred+1= request rejected", `echo ${marker} request ${marker}`);
  });

  it.each([
    ["5: a Python repr with text before the header", `{'raw': 'sent Authorization: Basic ${credential}', 'status': 401}`, `{'raw': 'sent Authorization: Basic ${marker}`],
    ["6: an apostrophe in the scheme", `saw 'Authorization: Test'Scheme ${credential}' here`, `saw 'Authorization: ${marker}`],
  ])("remembers the credential inside %s", (_name, line, expected) => {
    hidesInPlaceAndOnEcho(line, credential, expected);
  });

  it("7: a spaced marker read as a credential hides its fragment too, as the first reading does", () => {
    const replacement = "<not shown>";
    const context = createRedactionContext({ marker: replacement });
    const clean = context.clean(`Authorization: Basic ${credential}`);
    expect(clean).toBe(`Authorization: Basic ${replacement}`);
    expect(context.clean(`echo ${credential} a ${replacement} b`)).toBe(`echo ${replacement} a ${replacement} b`);
    expect(context.clean(clean)).toBe(clean);
    expect(context.clean(`echo ${credential} a ${replacement} b`)).toBe(`echo ${replacement} a ${replacement} shown> b`);
  });

  it("8: reads the marker in source text when it contains a written escape", () => {
    const replacement = String.raw`~\x78~`;
    checksEcho(`Authorization: ${replacement} Basic ${credential}`, `Authorization: ${replacement}`, `echo ${credential} Basic configured`, `echo ${replacement} ${replacement} configured`, replacement);
  });

  it("9: skips the whole two-word placeholder before the scheme", () => {
    checksEcho(`Authorization: [not shown] Basic ${credential}`, `Authorization: ${marker}`, `echo ${credential} shown] Basic configured`, `echo ${marker} ${marker} Basic configured`);
  });

  it("10: remembers a parameter-shaped credential after a marker and Basic", () => {
    hidesInPlaceAndOnEcho(`Authorization: ${marker} Basic test-cred=part`, "test-cred=part", `Authorization: ${marker}`);
  });

  it("11: remembers Basic padding before doubled closing quotes", () => {
    hidesInPlaceAndOnEcho(`msg="Authorization: Basic ${padded}"" status=401"`, padded, `msg="Authorization: Basic ${marker}`);
  });

  it("12: uses the marker before matching a scheme of the same spelling", () => {
    checksEcho("Authorization: Digest Basic disabled", "Authorization: Digest Digest", "echo disabled Basic auth", "echo Digest Digest auth", "Digest");
  });

  it.each(["AWS4-HMAC-SHA256", "Basic"])("13: keeps public scheme %s and its comma-separated suffix readable on echo", (scheme) => {
    const context = createRedactionContext();
    const clean = context.clean(`Authorization: ${scheme},test-tail`);
    expect(clean).toBe(`Authorization: ${marker}`);
    const later = `echo ${scheme} test-tail`;
    expect(context.clean(later)).toBe(later);
    context.clean(clean);
    expect(context.clean(later)).toBe(later);
  });

  it.each(["Bearer", "Custom"])("14: reads a second scheme and credential on a fold after %s", (scheme) => {
    for (const folded of [`Bearer "${credential}"`, `Custom ${credential}`, `Custom '${credential}'`]) {
      const line = `Authorization: ${scheme}\n ${folded}`;
      const later = `echo ${credential} configured Bearer`;
      const echo = `echo ${marker} configured ${folded.startsWith("Bearer ") ? marker : "Bearer"}`;
      for (const [text, expected] of [[line, `Authorization: ${marker}\n${marker}`], [JSON.stringify(line), `"Authorization: ${marker}`]]) {
        const context = createRedactionContext({ marker });
        const clean = context.clean(text);
        expect(clean).toBe(expected);
        expect(context.clean(later)).toBe(echo);
        expect(context.clean(clean)).toBe(clean);
        expect(context.clean(later)).toBe(echo);
      }
    }
  });

  it("continues to remember a schemeless folded credential before prose", () => {
    const line = `Authorization: Bearer\n ${credential} rejected`;
    hidesInPlaceAndOnEcho(line, credential, `Authorization: ${marker}\n${marker}`);
    hidesInPlaceAndOnEcho(JSON.stringify(line), credential, `"Authorization: ${marker}`);
  });

  it.each(["status-401", "2026-01-01T00:00:00"])("remembers a credential after a marker before %s", (suffix) => {
    hidesInPlaceAndOnEcho(`Authorization: ${marker} testcredential ${suffix}`, "testcredential", `Authorization: ${marker}`);
  });

  it("remembers the second candidate after an unfamiliar scheme inside and outside quotes", () => {
    hidesInPlaceAndOnEcho(`Authorization: ${marker} SharedKey ${credential}`, credential, `Authorization: ${marker}`);
    const prefix = "{'raw': 'Authorization: ";
    hidesInPlaceAndOnEcho(`${prefix}${marker} Custom ${credential}', 'status': 401}`, credential, `${prefix}${marker}`);
  });

  it.each([".strip(), status)", "</code> was rejected", "part failed", "... rejected"])(
    "remembers a schemeless credential before a closing quote followed by %s",
    (suffix) => hidesInPlaceAndOnEcho(`log('Authorization: ${credential}'${suffix}`, credential, `log('Authorization: ${marker}`, "request finished"),
  );

  it("remembers a folded credential that spells a scheme before diagnostic prose", () => {
    hidesInPlaceAndOnEcho("Authorization: ApiKey\n negotiate rejected", "negotiate", `Authorization: ${marker}\n${marker}`);
  });

  it("remembers a schemeless credential before prose on an escaped typed fold", () => {
    const line = JSON.stringify(`Authorization: string\n ${credential} rejected`);
    hidesInPlaceAndOnEcho(line, credential, `"Authorization: ${marker}`, "request finished");
  });

  it.each(["negotiate", "basic", "digest", "bearer", "token", "dpop", "oauth", "apikey", "hoba", "mutual", "ntlm", "aws4-hmac-sha256"])(
    "remembers both lines of an escaped typed fold when the first spells the scheme %s",
    (word) => {
      const line = JSON.stringify(`Authorization: string\n ${word}\n ${credential}`);
      checksEcho(line, `"Authorization: ${marker}`, `echo ${credential} request ${word}`, `echo ${marker} request ${marker}`);
    },
  );

  it.each([
    ["header line", String.raw`Authorization: Basic \u0074est-cred-1`],
    ["header line of its own", String.raw`Authorization: \u0074est-cred-1`],
    ["fold", String.raw`Authorization: Bearer` + "\n " + String.raw`\u0074est-cred-1`],
    ["cookie fold", "Cookie: a=b;\n sid=" + String.raw`\u0074est-cred-1`],
  ])("remembers the decoded spelling of a credential written like the marker on a %s", (_name, line) => {
    const replacement = String.raw`\u0074est-cred-1`;
    const context = createRedactionContext({ marker: replacement });
    context.clean(line);
    expect(context.clean(`echo ${credential}`)).toBe(`echo ${replacement}`);
  });

  it.each([
    ["a bracket and an escape", String.raw`[\x78]y]`, String.raw`Authorization: [\x78]y] Digest configured`, "Digest"],
    ["quotes, on a fold", `'${credential}'`, `Authorization: Bearer\r\n\t'${credential}'`, credential],
    ["an escape at its end", String.raw`test-prefix\u00e9`, String.raw`Authorization: Basic test-prefix\u00e9`, "test-prefix"],
  ])("remembers what a marker holding %s spells", (_name, replacement, line, value) => {
    const context = createRedactionContext({ marker: replacement });
    context.clean(line);
    expect(context.clean(`echo ${value}`)).toBe(`echo ${replacement}`);
  });

  it("reads the next line of an escaped typed fold when the marker is a scheme and a blank", () => {
    const context = createRedactionContext({ marker: "Digest " });
    context.clean(JSON.stringify(`Authorization: string\n Digest \n ${credential}`));
    expect(context.clean(`echo ${credential}`)).toBe("echo Digest ");
  });

  it.each([`${credential} = rejected`, `'${credential}': rejected`])("preserves the credential on a declaration-shaped authorization fold %s", (folded) => {
    const line = JSON.stringify(`Authorization: string\n ${folded}`);
    hidesInPlaceAndOnEcho(line, credential, `"Authorization: ${marker}`);
  });

  it("preserves the credential on a typed fold whose scheme matches the marker", () => {
    const replacement = "Digest";
    const line = `Authorization: string\n ${replacement}\n ${credential}`;
    hidesInPlaceAndOnEcho(line, credential, `Authorization: string\n ${replacement}\n${replacement}`, "request rejected", replacement);
    hidesInPlaceAndOnEcho(JSON.stringify(line), credential, `"Authorization: ${replacement}`, "request rejected", replacement);
  });

  it("preserves the candidate following a decoded placeholder and scheme", () => {
    const replacement = String.raw`[\x78] Basic`;
    hidesInPlaceAndOnEcho(`Authorization: ${replacement} Digest configured`, "Digest", `Authorization: ${replacement}`, "request rejected", replacement);
  });

  it.each(["SharedKey", "Signature"])("remembers a second folded credential after %s", (scheme) => {
    for (const value of [credential, `"${credential}"`]) {
      const line = `Authorization: Bearer\n ${scheme} ${value}`;
      hidesInPlaceAndOnEcho(line, credential, `Authorization: ${marker}\n${marker}`);
      hidesInPlaceAndOnEcho(JSON.stringify(line), credential, `"Authorization: ${marker}`);
    }
  });

  it.each(["OAuth/2.0", "testprefix="])("remembers both candidates after a prefix spelled %s", (first) => {
    const line = `Authorization: ${first} ${credential}`;
    hidesInPlaceAndOnEcho(line, first, `Authorization: ${marker}`);
    hidesInPlaceAndOnEcho(line, credential, `Authorization: ${marker}`);
  });

  it.each(["ApiKey", "Bearer", "Bot"])("remembers an equals sign inside a %s credential after a marker", (scheme) => {
    hidesInPlaceAndOnEcho(`Authorization: ${marker} ${scheme} test-cred=part`, "test-cred=part", `Authorization: ${marker}`);
  });

  const repr = (header: string) => `{'raw': '${header}', 'status': 401}`;
  it.each([
    ["an equals sign after a marker, inside single quotes", repr(`Authorization: Basic ${marker} test-cred=part`), "test-cred=part"],
    ["a fold inside single quotes", repr(`Authorization: Bearer\n ${credential}`), credential],
    ["a second scheme on a fold inside single quotes", repr(`Authorization: Bearer\n Custom ${credential}`), credential],
    ["a second scheme on a fold after a marker", `Authorization: ${marker}\n Custom ${credential}`, credential],
    ["quotes and a comma on a typed fold after a marker", `Authorization: string\n ${marker} Custom "testcred,tail"`, "testcred,tail"],
    ["a third line after a type and a scheme", `Authorization: string\n Basic\n Token '${credential}'`, credential],
    ["single quotes around a comma", "Authorization: Token 'testcred,tail' rejected", "testcred,tail"],
    ["a known scheme and a quoted phrase on a fold", 'Authorization: Digest\n Bearer "test cred two"', "test cred two"],
    ["a known scheme and a quoted word on a fold", "Authorization: Token\n Basic 'testcredential'", "testcredential"],
    ["prose after a two-word placeholder", `Authorization: [not shown] ${credential} rejected`, credential],
  ])("remembers a credential with %s", (_name, line, value) => {
    const context = createRedactionContext();
    context.clean(line);
    expect(context.clean(`echo ${value} request finished`)).toBe(`echo ${marker} request finished`);
  });

  it.each([
    "at Module._compile (node:internal/modules/cjs/loader:123:45)",
    "at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)",
    "at /srv/app/main.js:23:42",
    "at file:///srv/app/main.js:23:42",
    "at https://app.example.com/main.js:23:42",
    "at UserProvider2",
    "from app/models/user.rb:12:in 'User#name'",
    'File "/srv/app/main.py", line 23, in load',
    "#1  0x0000000100003f50 in main (argc=1) at main.c:12",
    'return "request finished"',
    "return user2_name",
    "import os.path2",
    "del user2_name",
    'case "request finished":',
    "puts 'request finished'",
    'expected "finished" but got nothing',
    "user 'first name' not found",
    "GET /api/v1/users 401",
    "GET https://api.example.com/v1/users 401 23ms",
    "INFO 2026-12-31T10:00:00Z request finished",
    "PASS src/main.test.ts",
    "node v22.10.0",
    "request 12345678 failed",
    "* Connected to api.example.com port 443",
  ])("keeps the ordinary line %j readable after it follows a header", (line) => {
    // The line's first word may be hidden: it is where a folded credential stands.
    const rest = line.slice(line.indexOf(" "));
    for (const start of ["Authorization: Bearer\n    ", "Authorization: Custom\n    ", `Authorization: ${marker}\n    `, `Authorization: ${marker} `]) {
      for (const text of [`${start}${line}`, JSON.stringify(`${start}${line}`)]) {
        const context = createRedactionContext();
        context.clean(text);
        expect([line, `${marker}${rest}`], text).toContain(context.clean(line));
      }
    }
  });

  it.each([
    ["[2026-12-31 10:00:00] INFO request finished", "INFO request finished"],
    ["HTTP/1.1 401 Unauthorized", "HTTP/1.1 401 Unauthorized"],
  ])("keeps the words of the log line %j readable after it stands in a header", (line, later) => {
    const context = createRedactionContext();
    context.clean(`Authorization: ${line}`);
    expect(context.clean(later)).toBe(later);
  });

  // Quotes written fewer times after each header, so none has a closing one written as often.
  const fewerQuotes = (header: string, quote: string, end = "x ") =>
    Array.from({ length: 190 }, (_, index) => `${header}${quote.repeat(190 - index)}${end}`).join("");
  it.each([
    ["escaped double quotes", fewerQuotes(`Authorization: ${marker} `, '\\"')],
    ["escaped single quotes", fewerQuotes(`Authorization: ${marker} `, "\\'")],
    ["escaped double quotes on a typed fold", fewerQuotes(`Authorization: string\\n ${marker} `, '\\"', "x\\n")],
    ["escaped double quotes after a placeholder", fewerQuotes("Authorization: [x] ", '\\"')],
  ])("reads headers with ever fewer %s in linear work", (_name, text) => {
    const context = createRedactionContext();
    context.clean(text);
    expect(context.lastWork).toBeLessThanOrEqual(48 * text.length);
    expect(context.clean("plain text")).toBe("plain text");
  });

  it("reads folds written with escapes and no blank in linear time", () => {
    // The shortest of three runs, so a busy machine does not count.
    const time = (length: number): number => Math.min(...[1, 2, 3].map(() => {
      const text = "Authorization:x\\n\\tat\\tb,".repeat(length / 25);
      const started = performance.now();
      createRedactionContext().clean(text);
      return performance.now() - started;
    }));
    const short = time(25_000);
    // Eight times the text takes about eight times as long, and 64 times where the time grows with the square.
    expect(time(200_000)).toBeLessThan(30 * Math.max(short, 5));
  }, 30_000);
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
