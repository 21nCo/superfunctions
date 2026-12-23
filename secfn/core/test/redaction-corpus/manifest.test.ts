import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { allCases, casesByProduct } from "./cases/index.js";
import { drivers } from "./drivers/index.js";
import { describeFloor, expectCoverage, expectSpansLocated } from "./floor-suite.js";
import { fake, validateCase, validateManifest, type RedactionCase } from "./schema.js";
import { findSecretLiterals } from "./secret-literals.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const sample = (): RedactionCase => structuredClone({ ...allCases[0], input: "token=test-sample-token" }) as RedactionCase;

describe("redaction corpus manifest", () => {
  it("pins the vendored oauth-core 0.2.2 source", () => {
    const source = readFileSync(here("./drivers/vendor/oauth-core-0.2.2-redaction.ts"));
    expect(createHash("sha256").update(source).digest("hex")).toBe("2ae65633491ee152c02b9438ec6b961df5dffc1691a935a246d10a23c4b9a89a");
  });

  it("accepts every committed case", () => {
    expect(validateManifest(allCases)).toEqual([]);
  });

  it("rejects a case without origin, status or expected hidden spans", () => {
    expect(validateCase(sample())).toEqual([]);
    for (const [field, message] of [["origin", "origin is required"], ["status", "status must be"], ["hidden", "hidden spans are required"]] as const) {
      const invalid = sample() as Partial<RedactionCase>;
      delete invalid[field];
      expect(validateCase(invalid).join("\n")).toContain(message);
    }
    expect(validateCase({ ...sample(), origin: { source: "x", repository: "r", ref: "dev" } })).toContain("origin needs a file or a card");
    expect(validateCase({ ...sample(), status: "deferred" })).toContain("deferred cases need a disposition");
    expect(validateCase({ ...sample(), hidden: [], safe: [] })).toContain("a case with no hidden spans must name the safe text it keeps");
  });

  it("rejects duplicate IDs and identical inputs within an entry", () => {
    const errors = validateManifest([sample(), sample()]).join("\n");
    expect(errors).toContain("duplicate id");
    expect(errors).toContain("same input as");
  });

  it("locates every hidden and safe span in its input, and no hidden span inside safe text", () => {
    expectSpansLocated(allCases);
  });

  it("commits no credential-shaped literal in a case file", () => {
    const found = readdirSync(here("./cases/")).filter((file) => file.endsWith(".ts")).flatMap((file) =>
      findSecretLiterals(file, readFileSync(here(`./cases/${file}`), "utf8")).map((hit) => `${file}:${hit.line} ${hit.rule} ${hit.name}`));
    expect(found).toEqual([]);
  });

  it("flags a made-up credential literal unless it reads as fake or is built at runtime", () => {
    // Each sample is assembled here, so this file commits none of them.
    // Only the field name is reported, so a failure never prints the value.
    const flagged = (source: string) => findSecretLiterals("sample.ts", source).map((hit) => hit.name);
    expect(flagged(fake("const value = { pass", 'word: "hunter', '2" };'))).toEqual(["password"]);
    expect(flagged(fake("const value = { pass", 'word: "contest', 'winner9", pin: { password: "1234', '567890" } };'))).toEqual(["password", "password"]);
    expect(flagged(fake('const line = "pwd=', "pwd-", 'private tokenizer=kept";'))).toEqual(["pwd"]);
    expect(flagged(fake('const line = "const pass', "word = `minio-", '${crypto.randomUUID()}`;";'))).toEqual(["password"]);
    expect(flagged(fake('const line = "Authorization: Bearer ', 'opaque-', 'value";'))).toEqual(["Authorization"]);
    expect(flagged(fake('const line = "Authorization: Basic ', 'YWxpY2U6', 'c2VjcmV0IQ==";'))).toEqual(["Authorization"]);
    expect(flagged(fake('const line = "https://api.example.com/cb?tok', 'en=url-field-', 'value&id=42";'))).toEqual(["token"]);
    expect(flagged(fake("const line = '{\"value\":\"pass", "word=cycle-", "value\"}';"))).toEqual(["password"]);
    expect(flagged(fake('const line = "pass', 'word=\\"one two three\\" next=1";'))).toEqual(["password"]);
    expect(flagged(fake(String.raw`const line = '{"tok`, String.raw`en":"abc\\"def"}';`))).toEqual(["token"]);
    expect(flagged(fake("const value = { pass", 'word: "testa', 'ment99", secret: "undef', 'ined" };'))).toEqual(["password", "secret"]);
    // A reported value is not scanned again, so no part of it is printed as a name.
    expect(flagged(fake('const line = "pass', 'word=\\"opaque-secret=un', 'marked\\"";'))).toEqual(["password"]);
    expect(flagged(fake("const value = { pass", 'word: "opaque-secret=un', 'marked" };'))).toEqual(["password"]);
    // String.raw keeps the escapes it commits, so its raw text is what is checked.
    expect(flagged(fake("const line = String.raw`client_sec", "ret='left\\'right'`;"))).toEqual(["client_secret"]);
    // A quoted value with a parenthesis is a literal; only an unquoted one is a call.
    expect(flagged(fake('const line = "pass', 'word=\\"opaque(pa', 'ss)\\"";'))).toEqual(["password"]);
    expect(flagged(fake('const line = "pass', 'word=readValue(', ')";'))).toEqual([]);
    // A tag other than String.raw may read the cooked text or the raw text; a name in both is reported once.
    expect(flagged(fake("const line = tag`pass\\u0077", "ord=opaque-", "value`;"))).toEqual(["password"]);
    expect(flagged(fake("const line = tag`client_sec", "ret='left\\'right'", "`;"))).toEqual(["client_secret"]);
    expect(flagged(fake("const line = tag`pass", "word=opaque-value\\n", "`;"))).toEqual(["password"]);
    for (const tag of ["String.raw", 'String["raw"]', "(String.raw)", "(String).raw", '(String as StringConstructor)["raw"]']) {
      expect(flagged(fake(`const line = ${tag}`, "`pass\\u0077", "ord=opaque-", "value`;"))).toEqual([]);
    }
    // One `=` that ends the value after a scheme word is base64 padding; before a quote or `${…}` it is an assignment.
    expect(flagged(fake('const line = "Authorization: Basic ', 'YWxpY2U6', 'cGFzczE=";'))).toEqual(["Authorization"]);
    expect(flagged(fake('const line = "Authorization: Basic ', 'YWxpY2U6', 'cGFzczE=\\nHost: api.example.com";'))).toEqual(["Authorization"]);
    expect(flagged(fake(`const line = '{"author`, 'ization":"Basic YWxpY2U6', `cGFzczE="}';`))).toEqual(["authorization"]);
    expect(flagged(fake("const line = `Authorization: Digest user", "name=${", "user}`;"))).toEqual([]);
    // An empty parameter is not padded base64, and a value that the next joined part continues is assembled at runtime.
    expect(flagged(fake('const line = "Authorization: Digest user', 'name=";'))).toEqual([]);
    expect(flagged(fake('const line = "Authorization: Digest user', 'name=" + user;'))).toEqual([]);
    // Digest takes parameters, so a name that also has the padded form is still an empty parameter.
    expect(flagged(fake('const line = "Authorization: Digest net', 'work=";'))).toEqual([]);
    for (const [before, after] of [['"', '" + user'], ['("', '") + user'], ['"x" + "', '" + user'], ['fake("', '", user)'], ['fake("', '") + user'],
      ['("', '" as const) + user'], ['("', '" satisfies string)! + user']]) {
      expect(flagged(fake(`const line = ${before}Authorization: Basic `, "YWxpY2U6", `cGFzczE=${after};`))).toEqual([]);
    }
    for (const [before, after] of [['"', '" + "\\nHost: a"'], ['fake("', '", "\\nHost: a")'], ['"x" + "', '"'], ['read("', '", user)'],
      ['("', '" as const) + ("\\nHost: a" as const)'], ['"', '" + fake("\\nHost: ", "a")']]) {
      expect(flagged(fake(`const line = ${before}Authorization: Basic `, "YWxpY2U6", `cGFzczE=${after};`))).toEqual(["Authorization"]);
    }
    expect(flagged(fake('const line = "password=test-', 'password token: string apiKey: process.env.API_KEY";'))).toEqual([]);
    expect(flagged(fake('const line = "Authorization: Digest username=\\"', 'fixture-user\\"";'))).toEqual([]);
    expect(flagged(fake("const value = { pass", 'word: fake("pwd-", "private"), line: `token=${fake("a", "b")}` };'))).toEqual([]);
  });

  it("reports where an OAuth value was truncated, not a caller marker that looks like truncation", async () => {
    const oauth = drivers.find((driver) => driver.product === "oauth")!;
    const run = (input: string, options: Record<string, unknown>, expected?: Record<string, unknown>) =>
      oauth.run({ ...sample(), input, context: { options }, expect: expected }, input);
    const truncatedAt = async (input: string, options: Record<string, unknown>) => {
      const { details } = await run(input, options, {});
      return typeof details === "function" ? details() : details;
    };
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "…" })).toEqual({ truncatedAt: null });
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…" })).toEqual({ truncatedAt: null });
    // The cut replaces the marker's own ellipsis with an identical one, so only the length shows it.
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…", maxStringLength: 10 })).toEqual({ truncatedAt: 10 });
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…", maxStringLength: 11 })).toEqual({ truncatedAt: null });
    expect(await truncatedAt("plain sample text", { redactionMarker: "…", maxStringLength: 5 })).toEqual({ truncatedAt: 5 });
    expect(await truncatedAt("plain sample text", { maxStringLength: 5 })).toEqual({ truncatedAt: 5 });
    // The timed run redacts once: only reading the details redacts again, and a case without `expect` has none.
    let redactions = 0;
    const counted = { maxStringLength: 5, get redactionMarker() { redactions += 1; return "…"; } };
    const { details } = await run("plain sample text", counted, {});
    expect({ redactions, late: typeof details }).toEqual({ redactions: 1, late: "function" });
    expect((await run("plain sample text", counted)).details).toBeUndefined();
    expect(redactions).toBe(2);
  });

  it("lists every source in the README coverage table with its case count, and no source with zero cases", () => {
    expectCoverage(allCases);
  });
});

for (const driver of drivers) await describeFloor(driver, casesByProduct[driver.product]);
