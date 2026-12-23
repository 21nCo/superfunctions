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
    expect(validateCase({ ...sample(), hidden: [{ path: "x", exact: true }] })).toContain("an exact hidden span needs text");
    expect(validateCase({ ...sample(), hidden: [{ text: "x", exact: true, occurrence: 1 }] })).toContain("an exact hidden span cannot use occurrence");
    expect(validateCase({ ...sample(), hidden: [{ text: "x", path: "a", exact: true }] })).toContain("an exact hidden span with a path must be scoped");
    expect(validateCase({ ...sample(), hidden: [{ path: "x", maskedAs: "[REDACTED]" }] })).toContain("maskedAs needs a scoped hidden span that is not exact");
    expect(validateCase({ ...sample(), hidden: [{ text: "x", path: "a", scoped: true, maskedAs: "[REDACTED]" }] })).toContain("maskedAs checks a whole field, so it takes no text or occurrence");
    expect(validateCase({ ...sample(), bounds: { maxOutputBytes: 0 } })).toContain("bounds.maxOutputBytes must be a positive integer");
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
    expect(flagged(fake('const line = "password=test-', 'password token: string apiKey: process.env.API_KEY";'))).toEqual([]);
    expect(flagged(fake('const line = "Authorization: Digest username=\\"', 'fixture-user\\"";'))).toEqual([]);
    expect(flagged(fake("const value = { pass", 'word: fake("pwd-", "private"), line: `token=${fake("a", "b")}` };'))).toEqual([]);
  });

  it("lists every source in the README coverage table with its case count, and no source with zero cases", () => {
    expectCoverage(allCases);
  });
});

for (const driver of drivers) await describeFloor(driver, casesByProduct[driver.product]);
