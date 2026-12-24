import { createHash, createSecretKey, webcrypto } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { allCases, casesByProduct } from "./cases/index.js";
import { drivers } from "./drivers/index.js";
import { createOAuthDriver, oauthDetails, oauthDriver } from "./drivers/oauth.js";
import { redactOAuthValue } from "./drivers/vendor/oauth-core-0.2.2-redaction.js";
import { evaluate, flatten, resolveCase, runCase, snapshot, type CaseFloor, type Driver } from "./evaluate.js";
import { describeFloor, expectCoverage, expectFloorShape, expectSpansLocated, expectedDetails, verifyAndRecordFloor, type FloorFile } from "./floor-suite.js";
import { buildInput, fake, isBuilder, validateCase, validateManifest, type RedactionCase } from "./schema.js";
import { findSecretLiterals } from "./secret-literals.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const cryptoKey = await webcrypto.subtle.importKey("raw", Buffer.from("test-hmac-key"), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);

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
    // A quoted value with a parenthesis is a literal; only an unquoted one is a call.
    expect(flagged(fake('const line = "pass', 'word=\\"opaque(pa', 'ss)\\"";'))).toEqual(["password"]);
    expect(flagged(fake('const line = "pass', 'word=readValue(', ')";'))).toEqual([]);
    // A tag other than String.raw may read the cooked text or the raw text; a name in both is reported once.
    expect(flagged(fake("const line = tag`pass\\u0077", "ord=opaque-", "value`;"))).toEqual(["password"]);
    expect(flagged(fake("const line = tag`client_sec", "ret='left\\'right'", "`;"))).toEqual(["client_secret"]);
    expect(flagged(fake("const line = tag`pass", "word=opaque-value\\n", "`;"))).toEqual(["password"]);
    expect(flagged(fake("const line = String.raw`pass\\u0077", "ord=opaque-", "value`;"))).toEqual([]);
    // One `=` that ends the literal, line or quoted value after a scheme word is base64 padding.
    expect(flagged(fake('const line = "Authorization: Basic ', 'YWxpY2U6', 'cGFzczE=";'))).toEqual(["Authorization"]);
    expect(flagged(fake('const line = "Authorization: Basic ', 'YWxpY2U6', 'cGFzczE=\\nHost: api.example.com";'))).toEqual(["Authorization"]);
    expect(flagged(fake(`const line = '{"author`, 'ization":"Basic ', "YWxpY2U6", `cGFzczE="}';`))).toEqual(["authorization"]);
    expect(flagged(fake("const line = `Authorization: Digest user", "name=${", "user}`;"))).toEqual([]);
    // An empty parameter is not padded base64.
    expect(flagged(fake('const line = "Authorization: Digest user', 'name=";'))).toEqual([]);
    expect(flagged(fake('const line = "Authorization: Digest user', 'name=" + user;'))).toEqual([]);
    // Digest takes parameters, so a name that also has the padded form is still an empty parameter.
    expect(flagged(fake('const line = "Authorization: Digest net', 'work=";'))).toEqual([]);
    expect(flagged(fake('const line = "password=test-', 'password token: string apiKey: process.env.API_KEY";'))).toEqual([]);
    expect(flagged(fake('const line = "Authorization: Digest username=\\"', 'fixture-user\\"";'))).toEqual([]);
    expect(flagged(fake("const value = { pass", 'word: fake("pwd-", "private"), line: `token=${fake("a", "b")}` };'))).toEqual([]);
  });

  it("reports where an OAuth value was truncated, not a caller marker that looks like truncation", async () => {
    const oauth = drivers.find((driver) => driver.product === "oauth")!;
    const run = (input: string, options: Record<string, unknown>, expected?: Record<string, unknown>) =>
      oauth.run({ ...sample(), input, context: { options }, expect: expected }, input);
    const truncatedAt = async (input: string, options: Record<string, unknown>) => {
      return (await run(input, options, {})).lateDetails?.();
    };
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "…" })).toEqual({ truncatedAt: null });
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…" })).toEqual({ truncatedAt: null });
    // The cut replaces the marker's own ellipsis with an identical one, so only the length shows it.
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…", maxStringLength: 10 })).toEqual({ truncatedAt: 10 });
    expect(await truncatedAt("token=test-sample-token", { redactionMarker: "test…", maxStringLength: 11 })).toEqual({ truncatedAt: null });
    expect(await truncatedAt("plain sample text", { redactionMarker: "…", maxStringLength: 5 })).toEqual({ truncatedAt: 5 });
    expect(await truncatedAt("plain sample text", { maxStringLength: 5 })).toEqual({ truncatedAt: 5 });
    // The timed run redacts once: only reading the late details redacts again, and a case without `expect` has none.
    let redactions = 0;
    const counted = { maxStringLength: 5, get redactionMarker() { redactions += 1; return "…"; } };
    const { details, lateDetails } = await run("plain sample text", counted, {});
    expect({ redactions, details, late: typeof lateDetails }).toEqual({ redactions: 1, details: undefined, late: "function" });
    expect((await run("plain sample text", counted)).lateDetails).toBeUndefined();
    expect(redactions).toBe(2);
  });

  it("lists every source in the README coverage table with its case count, and no source with zero cases", () => {
    expectCoverage(allCases);
  });
});

describe("redaction corpus harness hardening", () => {
  const testDriver = (mode: Driver["mode"], run: Driver["run"]): Driver => ({
    product: "oauth",
    mode,
    entries: ["oauth.redactOAuthValue"],
    implementation: "test-driver",
    available: async () => true,
    run,
  });

  it("treats unreadable native Error stacks as unverified without invoking stack getters", async () => {
    const token = "test-foreign-stack-secret";
    const foreign = runInNewContext(`new Error("password=${token}")`) as Error;
    const caseFor = (input: unknown, hidden: RedactionCase["hidden"] = [token]): RedactionCase => ({
      ...sample(),
      input,
      hidden,
      safe: [],
    });
    const driver = testDriver("redact", async (_tc, input) => ({ output: flatten(input), value: input }));

    // A foreign Error with an explicit accessor stack is unreadable across every Node version and never invokes the getter.
    let foreignStackReads = 0;
    const clearedForeign = runInNewContext(`new Error("password=[REDACTED]")`) as Error;
    expect(clearedForeign instanceof Error).toBe(false);
    Object.defineProperty(clearedForeign, "stack", {
      configurable: true,
      get() { foreignStackReads += 1; return `Error: password=${token}`; },
    });
    const foreignResult = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(clearedForeign),
      value: clearedForeign,
    });
    expect(foreignResult.hidden).toEqual([]);
    expect(foreignResult.missed).toHaveLength(1);

    // Even when a driver omits `value`, `flatten` marks the unreadable stack in `output`.
    const outputOnly = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(clearedForeign),
    });
    expect(outputOnly.hidden).toEqual([]);
    expect(outputOnly.missed).toHaveLength(1);

    // Even when a driver does not call `flatten`, `evaluate` checks `value` for unreadable native stacks.
    const valueOnly = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: "password=[REDACTED]",
      value: clearedForeign,
    });
    expect(valueOnly.hidden).toEqual([]);
    expect(valueOnly.missed).toHaveLength(1);

    // A custom stack getter on a local Error is never invoked and yields no hidden verdict.
    let stackReads = 0;
    const trapping = new Error("password=[REDACTED]");
    Object.defineProperty(trapping, "stack", {
      configurable: true,
      get() { stackReads += 1; return `Error: password=${token}`; },
    });
    const trapResult = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(trapping),
      value: trapping,
    });
    expect(stackReads).toBe(0);
    expect(trapResult.hidden).toEqual([]);
    expect(trapResult.missed).toHaveLength(1);

    // Enumerable, because a non-enumerable stack may still be lazy before Node 22 and is then left unread.
    // Explicit stack data properties are verified normally on both local and foreign Errors (redacted -> hidden, leaked -> missed).
    const redactedErr = new Error("password=[REDACTED]");
    Object.defineProperty(redactedErr, "stack", { value: "Error: password=[REDACTED]", enumerable: true, writable: true, configurable: true });
    const verified = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(redactedErr),
      value: redactedErr,
    });
    expect(verified.hidden).toHaveLength(1);
    expect(verified.missed).toEqual([]);

    const foreignDataRedacted = runInNewContext(`new Error("password=[REDACTED]")`) as Error;
    Object.defineProperty(foreignDataRedacted, "stack", { value: "Error: password=[REDACTED]", enumerable: true, writable: true, configurable: true });
    const foreignDataVerified = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(foreignDataRedacted),
      value: foreignDataRedacted,
    });
    expect(foreignDataVerified.hidden).toHaveLength(1);
    expect(foreignDataVerified.missed).toEqual([]);

    const leakedErr = new Error("password=[REDACTED]");
    Object.defineProperty(leakedErr, "stack", { value: `Error: password=${token}`, enumerable: true, writable: true, configurable: true });
    const leaked = evaluate(driver, resolveCase(caseFor(foreign), foreign), {
      output: flatten(leakedErr),
      value: leakedErr,
    });
    expect(leaked.hidden).toEqual([]);
    expect(leaked.missed).toHaveLength(1);

    // A scoped hidden span whose output field holds an unreadable native Error is also unverified.
    const scopedInput = { field: `password=${token}` };
    const scopedCase = caseFor(scopedInput, [{ path: "field", text: token, scoped: true }]);
    const scopedResult = evaluate(driver, resolveCase(scopedCase, scopedInput), {
      output: "clean",
      value: { field: clearedForeign },
    });
    expect(scopedResult.hidden).toEqual([]);
    expect(scopedResult.missed).toHaveLength(1);
    expect(foreignStackReads).toBe(0);
  });

  it("inspects enumerable own fields on cross-realm Map, Set, and Date built-ins", () => {
    let getterCalls = 0;
    const attachFields = <T extends object>(target: T, secret: string): T => {
      Object.defineProperty(target, "extra", { value: secret, enumerable: true, configurable: true });
      Object.defineProperty(target, "trap", {
        enumerable: true,
        configurable: true,
        get() { getterCalls += 1; return "unexpected"; },
      });
      return target;
    };
    const fixtures = [
      {
        secret: "test-cross-realm-map-secret",
        intrinsic: "map-entry-visible",
        leaked: () => attachFields(runInNewContext('new Map([["k", "map-entry-visible"]])') as Map<string, string>, "test-cross-realm-map-secret"),
        cleaned: () => attachFields(runInNewContext('new Map([["k", "map-entry-visible"]])') as Map<string, string>, "[REDACTED]"),
      },
      {
        secret: "test-cross-realm-set-secret",
        intrinsic: "set-entry-visible",
        leaked: () => attachFields(runInNewContext('new Set(["set-entry-visible"])') as Set<string>, "test-cross-realm-set-secret"),
        cleaned: () => attachFields(runInNewContext('new Set(["set-entry-visible"])') as Set<string>, "[REDACTED]"),
      },
      {
        secret: "test-cross-realm-date-secret",
        intrinsic: "2026-08-26T00:00:00.000Z",
        leaked: () => attachFields(runInNewContext('new Date("2026-08-26T00:00:00.000Z")') as Date, "test-cross-realm-date-secret"),
        cleaned: () => attachFields(runInNewContext('new Date("2026-08-26T00:00:00.000Z")') as Date, "[REDACTED]"),
      },
    ];
    const driver = testDriver("redact", async (_tc, input) => ({ output: flatten(input), value: input }));
    for (const fixture of fixtures) {
      const leakedValue = fixture.leaked();
      const guardedValue = fixture.cleaned();
      const cleanedValue = fixture.cleaned();
      Reflect.deleteProperty(cleanedValue, "trap");
      const flattened = flatten(leakedValue);
      expect(flattened).toContain(fixture.intrinsic);
      expect(flattened).toContain(fixture.secret);
      const testCase: RedactionCase = { ...sample(), input: leakedValue, hidden: [fixture.secret], safe: [fixture.intrinsic] };
      const spans = resolveCase(testCase, leakedValue);
      const missed = evaluate(driver, spans, { output: flattened, value: leakedValue });
      expect(missed.hidden).toEqual([]);
      expect(missed.missed).toHaveLength(1);
      expect(missed.kept).toHaveLength(1);
      const hidden = evaluate(driver, spans, { output: flatten(cleanedValue), value: cleanedValue });
      expect(hidden.hidden).toHaveLength(1);
      expect(hidden.missed).toEqual([]);
      expect(hidden.kept).toHaveLength(1);
      // The same value with a field left behind a getter was not fully read, so nothing is credited as hidden.
      const guarded = evaluate(driver, spans, { output: flatten(guardedValue), value: guardedValue });
      expect(guarded.hidden).toEqual([]);
      expect(guarded.missed).toHaveLength(1);
      expect(guarded.kept).toHaveLength(1);
    }
    expect(getterCalls).toBe(0);
  });

  it("skips stack verification when no hidden verdict needs it and never invokes Error.prepareStackTrace", () => {
    const redactDriver = testDriver("redact", async (_tc, input) => ({ output: flatten(input), value: input }));
    const detectDriver = testDriver("detect", async () => ({ output: "", findings: ["test-detect-secret"] }));
    const lazySafe = new Error("lazy-safe-value");
    const lazyDetect = new Error("lazy-detect-value");
    const lazyAlreadyLeaked = new Error("lazy-leaked-value");
    const lazyCleanHidden = new Error("password=[REDACTED]");
    const lazyThrowingDesc = new Error("password=[REDACTED]");
    const untouchedErrors = new Set<object>([lazySafe, lazyDetect, lazyAlreadyLeaked]);
    const untouchedLookups: object[] = [];
    let prepareCalls = 0;
    const originalPrepare = Error.prepareStackTrace;
    const originalDesc = Object.getOwnPropertyDescriptor;
    const descSpy = vi.spyOn(Object, "getOwnPropertyDescriptor").mockImplementation((target, key) => {
      if (key === "stack" && typeof target === "object" && target !== null) {
        if (untouchedErrors.has(target)) untouchedLookups.push(target);
        if (target === lazyThrowingDesc) throw new Error("simulated Node 18 lazy stack formatter throw");
      }
      return originalDesc(target, key);
    });
    try {
      Error.prepareStackTrace = () => {
        prepareCalls += 1;
        throw new Error("prepareStackTrace should not be called during evaluation");
      };
      // Safe-only case where the driver supplies output independently from its structured value.
      const safeOnlyCase: RedactionCase = { ...sample(), input: "safe text", hidden: [], safe: ["safe text"] };
      const safeResult = evaluate(redactDriver, resolveCase(safeOnlyCase, "safe text"), {
        output: "safe text",
        value: { err: lazySafe },
      });
      expect(safeResult.kept).toHaveLength(1);
      expect(safeResult.lost).toEqual([]);

      // Detect mode never inspects structured values for stacks.
      const detectCase: RedactionCase = { ...sample(), input: "token=test-detect-secret", hidden: ["test-detect-secret"], safe: [] };
      const detectResult = evaluate(detectDriver, resolveCase(detectCase, detectCase.input), {
        output: "",
        findings: ["test-detect-secret"],
        value: { err: lazyDetect },
      });
      expect(detectResult.hidden).toHaveLength(1);

      // Output already reveals the hidden span, so structured stack verification is skipped.
      const leakedCase: RedactionCase = { ...sample(), input: "token=test-leaked-secret", hidden: ["test-leaked-secret"], safe: [] };
      const leakedResult = evaluate(redactDriver, resolveCase(leakedCase, leakedCase.input), {
        output: "token=test-leaked-secret",
        value: { err: lazyAlreadyLeaked },
      });
      expect(leakedResult.hidden).toEqual([]);
      expect(leakedResult.missed).toHaveLength(1);

      // When an unscoped hidden verdict needs verification, lazy or throwing stack lookups never invoke the formatter or abort.
      const cleanHiddenCase: RedactionCase = { ...sample(), input: "password=test-lazy-secret", hidden: ["test-lazy-secret"], safe: [] };
      const cleanSpans = resolveCase(cleanHiddenCase, cleanHiddenCase.input);
      const cleanResult = evaluate(redactDriver, cleanSpans, { output: "password=[REDACTED]", value: lazyCleanHidden });
      expect(cleanResult.hidden).toEqual([]);
      expect(cleanResult.missed).toHaveLength(1);

      const throwingResult = evaluate(redactDriver, cleanSpans, { output: "password=[REDACTED]", value: lazyThrowingDesc });
      expect(throwingResult.hidden).toEqual([]);
      expect(throwingResult.missed).toHaveLength(1);
    } finally {
      Error.prepareStackTrace = originalPrepare;
      descSpy.mockRestore();
    }
    expect(prepareCalls).toBe(0);
    expect(untouchedLookups).toEqual([]);
  });

  it("never credits a hidden span from a lazy stack while an own or inherited formatter is configured", () => {
    const token = "test-formatter-secret";
    const testCase: RedactionCase = { ...sample(), input: `password=${token}`, hidden: [token], safe: [] };
    const driver = testDriver("redact", async (_tc, input) => ({ output: flatten(input), value: input }));
    const spans = resolveCase(testCase, testCase.input);
    const holders: Array<[string, object]> = [["own", Error], ["inherited", Object.getPrototypeOf(Error) as object]];
    for (const [label, holder] of holders) {
      const ownDescriptor = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
      const holderDescriptor = Object.getOwnPropertyDescriptor(holder, "prepareStackTrace");
      let formatterCalls = 0;
      const formatter = () => { formatterCalls += 1; return `Error: password=${token}`; };
      let results: CaseFloor[];
      let formatterKept: boolean;
      try {
        Reflect.deleteProperty(Error, "prepareStackTrace");
        Object.defineProperty(holder, "prepareStackTrace", { value: formatter, configurable: true, writable: true });
        const lazy = new Error("password=[REDACTED]");
        results = [
          evaluate(driver, spans, { output: "password=[REDACTED]", value: lazy }),
          evaluate(driver, spans, { output: flatten(lazy) }),
        ];
        formatterKept = Object.getOwnPropertyDescriptor(holder, "prepareStackTrace")?.value === formatter;
      } finally {
        Reflect.deleteProperty(holder, "prepareStackTrace");
        if (holderDescriptor) Object.defineProperty(holder, "prepareStackTrace", holderDescriptor);
        if (ownDescriptor) Object.defineProperty(Error, "prepareStackTrace", ownDescriptor);
      }
      expect(formatterCalls, label).toBe(0);
      expect(formatterKept, label).toBe(true);
      for (const result of results) {
        expect(result.hidden, label).toEqual([]);
        expect(result.missed, label).toHaveLength(1);
      }
    }
  });

  it("does not count the unreadable-stack marker as kept safe text", () => {
    const input = { note: "stack" };
    const unreadable = new Error("cleared");
    Object.defineProperty(unreadable, "stack", { configurable: true, get: () => "unused" });
    const driver = testDriver("redact", async () => ({ output: "" }));
    for (const safe of ["stack", { path: "note", text: "stack" }]) {
      const spans = resolveCase({ ...sample(), input, hidden: [], safe: [safe] }, input);
      const markerOnly = evaluate(driver, spans, { output: flatten(unreadable), value: { note: unreadable } });
      expect(markerOnly.kept).toEqual([]);
      expect(markerOnly.lost).toHaveLength(1);
      const kept = evaluate(driver, spans, { output: flatten([unreadable, "stack"]), value: { note: [unreadable, "stack"] } });
      expect(kept.kept).toHaveLength(1);
      expect(kept.lost).toEqual([]);
    }
  });

  it("never runs a proxied array's get trap, and never credits the proxy as kept", async () => {
    let lengthReads = 0;
    const proxied = () => new Proxy(["keep"], {
      get(target, key, receiver) {
        if (key === "length") { lengthReads += 1; throw new Error("length read through the get trap"); }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    let driverCalls = 0;
    const result = await runCase(
      testDriver("redact", async (_tc, input) => {
        driverCalls += 1;
        const value = { secret: "[REDACTED]", items: (input as { items: unknown }).items };
        return { output: flatten(value), value };
      }),
      {
        ...sample(),
        input: { build: () => ({ secret: "test-proxy-secret", items: proxied() }) },
        hidden: [{ path: "secret" }],
        safe: [{ path: "items" }],
      },
    );
    expect(driverCalls).toBe(1);
    expect(result.floor.kept).toEqual([]);
    expect(result.floor.lost).toHaveLength(1);

    const literal = (id: string): RedactionCase => ({ ...sample(), id, input: proxied(), hidden: ["keep"], safe: [] });
    expect(validateManifest([literal("oauth/proxy-1"), literal("oauth/proxy-2")])).toEqual([]);
    expect(lengthReads).toBe(0);
  });

  it("validates context proxies without running a prototype trap or stopping at one it cannot read", () => {
    let prototypeReads = 0;
    const getPrototypeOf = () => { prototypeReads += 1; throw new Error("prototype read during manifest validation"); };
    const refuse = () => { throw new Error("inspection refused"); };
    const revoked = () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; };
    const withContext = (id: string, filter: unknown): RedactionCase => ({ ...sample(), id, context: { options: { filter } } });
    const validatePair = (first: unknown, second: unknown) =>
      validateManifest([withContext("oauth/context-1", first), withContext("oauth/context-2", second)]);
    const duplicate = ["oauth/context-2: same input as oauth/context-1"];

    const proxied = (mode: string) => new Proxy({ mode }, { getPrototypeOf });
    const inheriting = (mode: string) => Object.assign(Object.create(proxied("parent")) as object, { mode });
    const inheritingError = (message: string) => Object.setPrototypeOf(new Error(message), proxied("parent")) as object;
    for (const make of [inheriting, inheritingError]) {
      expect(validatePair(make("one"), make("two")), make.name).toEqual([]);
      expect(validatePair(make("one"), make("one")), make.name).toEqual(duplicate);
    }
    expect(prototypeReads).toBe(0);

    // A proxy matches only itself, whether or not its fields could be read.
    for (const make of [() => proxied("one"), () => new Proxy({}, { ownKeys: refuse }), () => new Proxy({ mode: "one" }, { getOwnPropertyDescriptor: refuse }), revoked]) {
      const unreadable = make();
      expect(validatePair(unreadable, make())).toEqual([]);
      expect(validatePair(unreadable, unreadable)).toEqual(duplicate);
    }
    expect(prototypeReads).toBe(0);
  });

  it("compares a proxy by identity without running any trap, wherever a case holds it", () => {
    const trapped: string[] = [];
    // Every trap lookup is a property read on the handler, so this records traps of any kind.
    const recording = new Proxy({}, { get: (_target, trap) => { trapped.push(String(trap)); return undefined; } });
    const targets: Array<[string, () => object]> = [
      ["object", () => ({ note: "keep" })],
      ["array", () => ["keep"]],
      ["function", () => () => "keep"],
    ];
    const literal = (id: string, input: unknown): RedactionCase => ({ ...sample(), id, input, hidden: ["keep"], safe: [] });
    const places: Array<[string, (id: string, proxy: object) => RedactionCase]> = [
      ["literal input", literal],
      ["nested input", (id, proxy) => literal(id, { note: "keep", items: [proxy], byName: new Map([["proxy", proxy]]) })],
      ["context", (id, proxy) => ({ ...sample(), id, context: { options: { filter: proxy } } })],
    ];
    for (const [kind, target] of targets) {
      for (const [place, build] of places) {
        const proxy = new Proxy(target(), recording);
        expect(validateManifest([build("oauth/same-1", proxy), build("oauth/same-2", proxy)]), `${kind} as ${place}`)
          .toEqual(["oauth/same-2: same input as oauth/same-1"]);
        expect(validateManifest([build("oauth/two-1", proxy), build("oauth/two-2", new Proxy(target(), recording))]), `${kind} as ${place}`)
          .toEqual([]);
      }
    }
    expect(trapped).toEqual([]);
  });

  it("finishes validating a proxied array whatever length it reports", () => {
    for (const length of [Infinity, NaN, -1, 0.5, 2 ** 32 - 1, "1", undefined]) {
      const make = () => new Proxy(["keep"], {
        getOwnPropertyDescriptor(target, key) {
          const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
          return key === "length" ? { ...descriptor, value: length } : descriptor;
        },
      });
      const literal = (id: string, input: unknown): RedactionCase => ({ ...sample(), id, input, hidden: ["keep"], safe: [] });
      const unreadable = make();
      // Its contents cannot be trusted, so it matches only itself.
      expect(validateManifest([literal("oauth/length-1", unreadable), literal("oauth/length-2", make())]), String(length)).toEqual([]);
      expect(validateManifest([literal("oauth/length-1", unreadable), literal("oauth/length-2", unreadable)]), String(length))
        .toEqual(["oauth/length-2: same input as oauth/length-1"]);
    }
  });

  it("never takes a proxy input for a builder, and runs none of its traps to decide", () => {
    const trapped: string[] = [];
    const recording = new Proxy({}, { get: (_target, trap) => { trapped.push(String(trap)); return undefined; } });
    const refusing = new Proxy({}, { ownKeys: () => { throw new Error("inspection refused"); } });
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const input of [new Proxy({ build: () => "built" }, recording), refusing, revoked]) expect(isBuilder(input)).toBe(false);
    expect(trapped).toEqual([]);
    for (const input of [refusing, revoked]) {
      const literal = { ...sample(), input, hidden: ["test-token"], safe: [] };
      expect(validateManifest([literal])).toEqual([]);
      expect(buildInput(literal) === input).toBe(true);
    }
  });

  it("validates objects that only inherit from a URL prototype by their own fields", () => {
    const literal = (id: string, input: unknown): RedactionCase => ({ ...sample(), id, input, hidden: ["keep"], safe: [] });
    const validatePair = (first: unknown, second: unknown) =>
      validateManifest([literal("oauth/url-1", first), literal("oauth/url-2", second)]);
    const duplicate = ["oauth/url-2: same input as oauth/url-1"];
    for (const prototype of [URL.prototype, URLSearchParams.prototype]) {
      const inheriting = (note: string) => Object.assign(Object.create(prototype) as object, { note });
      expect(validatePair(inheriting("keep one"), inheriting("keep two"))).toEqual([]);
      expect(validatePair(inheriting("keep one"), inheriting("keep one"))).toEqual(duplicate);
    }
    // Real instances are still told apart by their text.
    for (const make of [(q: string) => new URL(`https://example.test/?q=${q}`), (q: string) => new URLSearchParams({ q })]) {
      expect(validatePair(make("one"), make("two"))).toEqual([]);
      expect(validatePair(make("one"), make("one"))).toEqual(duplicate);
    }
  });

  it("keeps evaluating when a driver's structured value cannot be inspected", () => {
    const refuse = () => { throw new Error("inspection refused"); };
    const refusals: Array<[string, ProxyHandler<object>]> = [
      ["ownKeys", { ownKeys: refuse }],
      ["getPrototypeOf", { getPrototypeOf: refuse }],
      ["getOwnPropertyDescriptor", { getOwnPropertyDescriptor: refuse }],
    ];
    const input = { secret: "test-uninspectable-secret", meta: { status: "ok" } };
    const verdict = (mode: Driver["mode"], spec: Pick<RedactionCase, "hidden" | "safe">, value: unknown) =>
      evaluate(testDriver(mode, async () => ({ output: "" })), resolveCase({ ...sample(), input, ...spec }, input), {
        output: "secret=[REDACTED]",
        findings: ["unrelated finding"],
        value,
      });
    for (const [trap, handler] of refusals) {
      const nested = { secret: "[REDACTED]", meta: { status: new Proxy({ status: "ok" }, handler) } };
      for (const mode of ["redact", "report"] as const) {
        const unscoped = verdict(mode, { hidden: [{ path: "secret" }], safe: [] }, nested);
        expect(unscoped.hidden, `${mode} ${trap}`).toEqual([]);
        expect(unscoped.missed, `${mode} ${trap}`).toHaveLength(1);
      }
      const scoped = verdict("redact", { hidden: [{ path: "secret", scoped: true }], safe: [] }, { secret: nested.meta });
      expect(scoped.hidden, trap).toEqual([]);
      expect(scoped.missed, trap).toHaveLength(1);
      for (const safe of [{ path: "meta" }, { path: "meta", text: "ok" }]) {
        const lost = verdict("redact", { hidden: [], safe: [safe] }, nested);
        expect(lost.kept, trap).toEqual([]);
        expect(lost.lost, trap).toHaveLength(1);
      }
    }
    // The same clean output with an inspectable value is still credited.
    expect(verdict("redact", { hidden: [{ path: "secret" }], safe: [] }, { secret: "[REDACTED]" }).hidden).toHaveLength(1);
  });

  describe("values the harness cannot fully read", () => {
    const refuse = () => { throw new Error("inspection refused"); };
    const throwing = () => new Proxy({}, { ownKeys: refuse });
    const revoked = () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; };
    const argumentsOf = (...values: unknown[]): unknown => (function () { return arguments; }).apply(undefined, values as []);
    class PrivateState { #state: string; constructor(state: string) { this.#state = state; } same(other: string) { return this.#state === other; } }
    class RootlessState { #state = "keep"; same(other: string) { return this.#state === other; } }
    Object.setPrototypeOf(RootlessState.prototype, null);
    const unknowns: Array<[string, () => unknown]> = [
      ["throwing proxy", throwing],
      ["revoked proxy", revoked],
      ["arguments object", () => argumentsOf("keep")],
      ["KeyObject", () => createSecretKey(Buffer.from("test-key-object"))],
      ["CryptoKey", () => cryptoKey],
      ["Promise", () => Promise.resolve("keep")],
      ["WeakMap", () => new WeakMap()],
      ["WeakRef", () => new WeakRef({})],
      ["array iterator", () => ["keep"].values()],
      ["private fields", () => new PrivateState("keep")],
      ["private fields without Object.prototype", () => new RootlessState()],
      ["Map subclass with private fields", () => new (class extends Map { #state = "keep"; same(other: string) { return this.#state === other; } })()],
      ["Map with an unreadable own field", () => Object.assign(new Map([["k", "v"]]), { extra: throwing() })],
      ["DOMException", () => new DOMException("keep", "AbortError")],
      ["object with an enumerable getter", () => ({ get state(): never { throw new Error("getter read"); } })],
    ];

    it.each(unknowns)("never counts a %s as hidden or kept, and never aborts the case", async (_label, make) => {
      const shared = make();
      // A distinct value, and the very same value returned unchanged.
      for (const next of [make, () => shared]) {
        const { floor } = await runCase(
          createOAuthDriver(() => ({ secret: "[REDACTED]", status: "ok", meta: { label: "same", state: next() } })),
          {
            ...sample(),
            input: { build: () => ({ secret: "test-unknown-secret", status: "ok", meta: { label: "same", state: shared } }) },
            hidden: [{ path: "secret" }],
            safe: [{ path: "meta" }, { path: "status" }],
          },
        );
        expect(floor.hidden).toEqual([]);
        expect(floor.missed).toHaveLength(1);
        expect(floor.lost).toHaveLength(1);
        expect(floor.lost[0]).toMatch(/^meta:/);
        // Readable fields beside the unknown value keep their own verdict.
        expect(floor.kept).toEqual(["status:0-2"]);
      }
    });

    it("loses a safe arguments object replaced by a plain object with the same entries", async () => {
      const { floor } = await runCase(createOAuthDriver(() => ({ items: { 0: "keep" } })), {
        ...sample(),
        input: { build: () => ({ items: argumentsOf("keep") }) },
        hidden: [],
        safe: [{ path: "items" }],
      });
      expect(floor.kept).toEqual([]);
      expect(floor.lost).toHaveLength(1);
    });

    it("runs a case whose explicit span may be inside an unreadable input, and leaves the span unverified", async () => {
      const secret = "test-opaque-secret";
      const inputs: Array<[string, () => unknown, string | undefined]> = [
        ["proxy input", () => new Proxy({ token: secret, note: "keep" }, {}), undefined],
        ["nested proxy", () => ({ meta: new Proxy({ token: secret, note: "keep" }, {}) }), "meta"],
      ];
      for (const [label, make, path] of inputs) {
        const at = (text: string) => (path === undefined ? text : { path, text });
        const testCase: RedactionCase = { ...sample(), input: { build: make }, hidden: [at(secret), at("secfn-unknown")], safe: [at("keep")] };
        for (const mode of ["redact", "detect", "report"] as const) {
          let driverCalls = 0;
          const run = () => runCase(testDriver(mode, async () => {
            driverCalls += 1;
            // Output and findings that would earn credit if the spans had been located.
            return { output: "keep", findings: mode === "redact" ? [] : [secret, "secfn-unknown"], value: path === undefined ? "keep" : { [path]: "keep" } };
          }), testCase);
          const { floor } = await run();
          expect(floor.hidden, `${label} ${mode}`).toEqual([]);
          expect(floor.kept, `${label} ${mode}`).toEqual([]);
          expect(new Set(floor.missed).size, `${label} ${mode}`).toBe(2);
          expect(floor.lost, `${label} ${mode}`).toHaveLength(1);
          for (const span of [...floor.missed, ...floor.lost]) expect(span).toMatch(path === undefined ? /^unverified-/ : /^meta:unverified-/);
          expect(floor.unflagged, `${label} ${mode}`).toEqual(mode === "report" ? floor.missed : undefined);
          expect((await run()).floor, `${label} ${mode}`).toEqual(floor);
          expect(driverCalls).toBe(2);
        }
      }
      // Text missing from an input that was read in full is still a mistake in the case.
      expect(() => resolveCase({ ...sample(), hidden: ["absent"] }, { note: "keep" })).toThrow("is not in the input");
    });

    it("gives no verdict credit when the declared span itself is unknown", () => {
      const input = { state: throwing() };
      const spec = { ...sample(), input, hidden: [{ path: "state" }], safe: [{ path: "state" }] };
      for (const mode of ["redact", "detect", "report"] as const) {
        const floor = evaluate(testDriver(mode, async () => ({ output: "" })), resolveCase(spec, input), { output: "", findings: ["other"], value: {} });
        expect(floor.hidden, mode).toEqual([]);
        expect(floor.kept, mode).toEqual([]);
      }
    });

    it("locates path-only spans on separate unreadable fields without comparing them, and credits neither", async () => {
      const testCase: RedactionCase = {
        ...sample(),
        input: { build: () => ({ secret: throwing(), state: throwing() }) },
        hidden: [{ path: "secret" }],
        safe: [{ path: "state" }],
      };
      expect(() => expectSpansLocated([testCase])).not.toThrow();
      const { floor } = await runCase(createOAuthDriver(() => ({ secret: "[REDACTED]", state: "ok" })), testCase);
      expect(floor).toMatchObject({ hidden: [], kept: [] });
      expect(floor.missed).toHaveLength(1);
      expect(floor.lost).toHaveLength(1);
      // Readable text is still compared.
      const overlapping: RedactionCase = { ...testCase, input: { secret: "test-overlap", state: "test-overlap" } };
      expect(() => expectSpansLocated([overlapping])).toThrow();
    });

    it("runs no getter stored under a symbol that Node's key objects use", () => {
      const symbols = [createSecretKey(Buffer.from("test-key-object")), cryptoKey].flatMap((key) => Object.getOwnPropertySymbols(key));
      let reads = 0;
      const accessors = () => Object.defineProperties({}, Object.fromEntries(symbols.map((key) => [key, {
        enumerable: true,
        get() { reads += 1; return undefined; },
      }]))) as object;
      for (const value of [accessors(), Object.create(accessors()) as object]) {
        flatten({ value });
        snapshot({ value });
      }
      expect(reads).toBe(0);
    });

    it("runs no trap of a proxy whose descriptors look readable, as a value or as a prototype", async () => {
      const trapped: string[] = [];
      // Every trap records its name, then behaves normally.
      const recording = new Proxy({}, { get: (_target, trap) => { trapped.push(String(trap)); return undefined; } });
      const proxied = () => new Proxy({ label: "[REDACTED]" }, recording);
      const makers: Array<[string, () => unknown]> = [
        ["value", proxied],
        ["prototype", () => Object.setPrototypeOf({ label: "[REDACTED]" }, proxied()) as unknown],
      ];
      for (const [label, make] of makers) {
        const build = () => ({ secret: "test-proxied-secret", meta: { label: "same", state: make() } });
        const { floor } = await runCase(createOAuthDriver(() => ({ secret: "[REDACTED]", meta: build().meta })), {
          ...sample(),
          input: { build },
          hidden: [{ path: "secret" }],
          safe: [{ path: "meta" }],
        });
        expect(floor.hidden, label).toEqual([]);
        expect(floor.kept, label).toEqual([]);
        expect(trapped, label).toEqual([]);
      }
    });

    it("loses a safe path that cannot be read on either side", () => {
      const lookup = { getOwnPropertyDescriptor: refuse };
      const make = () => ({ meta: new Proxy({ status: "ok" }, lookup) });
      const input = make();
      const spans = resolveCase({ ...sample(), input, hidden: [], safe: [{ path: "meta.status" }] }, input);
      const floor = evaluate(testDriver("redact", async () => ({ output: "" })), spans, { output: "", value: make() });
      expect(floor.kept).toEqual([]);
      expect(floor.lost).toHaveLength(1);
    });

    it("loses a safe field holding a shared getter or a function, and never runs either", async () => {
      let calls = 0;
      const values = new WeakMap<object, string>();
      const descriptor = { enumerable: true, get(this: object) { calls += 1; return values.get(this); } };
      const withGetter = (value: string) => {
        const target = Object.defineProperty({ label: "same" }, "state", descriptor);
        values.set(target, value);
        return target;
      };
      const callback = () => { calls += 1; };
      const pairs: Array<[string, unknown, unknown]> = [
        ["shared getter", withGetter("before"), withGetter("after")],
        ["same function", { label: "same", callback }, { label: "same", callback }],
      ];
      for (const [label, before, after] of pairs) {
        const { floor } = await runCase(createOAuthDriver(() => ({ meta: after })), {
          ...sample(),
          input: { build: () => ({ meta: before }) },
          hidden: [],
          safe: [{ path: "meta" }],
        });
        expect(floor.kept, label).toEqual([]);
        expect(floor.lost, label).toHaveLength(1);
      }
      expect(calls).toBe(0);
    });

    it("still credits readable built-ins and class instances", async () => {
      class Labelled { label = "keep"; }
      class HashText { label = "#ready"; /* #note */ pattern = /#hex/; }
      const plainPrototype = { kind: "keep" };
      const makers: Array<[string, () => unknown]> = [
        ["Buffer", () => Buffer.from("keep")],
        ["URL", () => new URL("https://example.test/keep")],
        ["URLSearchParams", () => new URLSearchParams("q=keep")],
        ["Map", () => new Map([["k", "keep"]])],
        ["Set", () => new Set(["keep"])],
        ["Date", () => new Date(0)],
        ["RegExp", () => /keep/g],
        ["class instance", () => new Labelled()],
        ["class with # in text", () => new HashText()],
        ["prototype without a constructor", () => Object.assign(Object.create(plainPrototype) as object, { label: "keep" })],
        ["null prototype", () => Object.assign(Object.create(null) as object, { label: "keep" })],
      ];
      for (const [label, make] of makers) {
        const { floor } = await runCase(
          createOAuthDriver(() => ({ secret: "[REDACTED]", meta: { label: "same", state: make() } })),
          {
            ...sample(),
            input: { build: () => ({ secret: "test-readable-secret", meta: { label: "same", state: make() } }) },
            hidden: [{ path: "secret" }],
            safe: [{ path: "meta" }],
          },
        );
        expect(floor.hidden, label).toHaveLength(1);
        expect(floor.kept, label).toHaveLength(1);
      }
    });
  });

  it("compares non-enumerable array elements in path-only safe fields without invoking getters", () => {
    let getterCalls = 0;
    const list = (element?: PropertyDescriptor): unknown[] => {
      const items: unknown[] = ["first"];
      items.length = 2;
      if (element) Object.defineProperty(items, 1, { ...element, enumerable: false, configurable: true });
      return items;
    };
    const getter = { get() { getterCalls += 1; return "keep"; } };
    const keptAfter = (before: unknown[], after: unknown[]) => {
      const testCase: RedactionCase = { ...sample(), input: { items: before }, hidden: [], safe: [{ path: "items" }] };
      const spans = resolveCase(testCase, testCase.input);
      return evaluate(testDriver("redact", async () => ({ output: "" })), spans, { output: "", value: { items: after } }).kept.length === 1;
    };
    expect(keptAfter(list({ value: "keep" }), list({ value: "keep" }))).toBe(true);
    expect(keptAfter(list({ value: "keep" }), list({ value: "changed" }))).toBe(false);
    // An occupied slot holding undefined is not a hole.
    expect(keptAfter(list({ value: undefined }), list())).toBe(false);
    expect(keptAfter(list(), list())).toBe(true);
    // An accessor does not show its value, so even the same getter on both sides is lost.
    expect(keptAfter(list(getter), list(getter))).toBe(false);
    expect(keptAfter(list(getter), list({ value: "keep" }))).toBe(false);
    expect(getterCalls).toBe(0);
  });

  it("snapshots path-only safe fields before the driver runs without invoking getters", async () => {
    // A driver that mutates the input object in place and returns it must lose the safe field.
    const mutatingCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-mutate-secret", meta: { status: "ok", items: ["keep"] } }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const mutatingDriver = testDriver("redact", async (_tc, input) => {
      const value = input as { secret: string; meta: { status: string; items: string[] } };
      value.secret = "[REDACTED]";
      value.meta.status = "mutated";
      return { output: flatten(value), value };
    });
    const mutated = await runCase(mutatingDriver, mutatingCase);
    expect(mutated.floor.kept).toEqual([]);
    expect(mutated.floor.lost).toEqual(["meta:0-30"]);

    // Comparing separate objects for path-only safe specs never invokes getters on expected or actual values.
    let getterCalls = 0;
    const getterCase: RedactionCase = {
      ...sample(),
      input: {
        build: () => ({
          secret: "test-getter-secret",
          meta: {
            status: "ok",
            get trap(): string { getterCalls += 1; return "unexpected"; },
          },
        }),
      },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const separateDriver = testDriver("redact", async () => {
      const value = {
        secret: "[REDACTED]",
        meta: {
          status: "ok",
          get trap(): string { getterCalls += 1; return "unexpected"; },
        },
      };
      return { output: flatten(value), value };
    });
    const separate = await runCase(separateDriver, getterCase);
    expect(getterCalls).toBe(0);
    expect(separate.floor.kept).toEqual([]);
    expect(separate.floor.lost).toHaveLength(1);

    // Identical getter-free structured values survive intact.
    const cleanDriver = testDriver("redact", async () => {
      const value = { secret: "[REDACTED]", meta: { status: "ok", items: ["keep"] } };
      return { output: flatten(value), value };
    });
    const clean = await runCase(cleanDriver, mutatingCase);
    expect(clean.floor.kept).toEqual(["meta:0-30"]);
    expect(clean.floor.lost).toEqual([]);

    // Prototype identity is preserved: structurally identical sibling classes and cross-realm objects count as lost.
    class AlphaMeta { status = "ok"; }
    class BetaMeta { status = "ok"; }
    const classCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-proto-secret", meta: new AlphaMeta() }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const siblingClass = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: new BetaMeta() };
        return { output: flatten(value), value };
      }),
      classCase,
    );
    expect(siblingClass.floor.kept).toEqual([]);
    expect(siblingClass.floor.lost).toHaveLength(1);

    const sameClass = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: new AlphaMeta() };
        return { output: flatten(value), value };
      }),
      classCase,
    );
    expect(sameClass.floor.kept).toHaveLength(1);
    expect(sameClass.floor.lost).toEqual([]);

    const realmCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-realm-secret", meta: { status: "ok" } }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const foreignRealm = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: runInNewContext('({ status: "ok" })') };
        return { output: flatten(value), value };
      }),
      realmCase,
    );
    expect(foreignRealm.floor.kept).toEqual([]);
    expect(foreignRealm.floor.lost).toHaveLength(1);

    // RegExp safe fields preserve lastIndex and never invoke overridden instance flag getters.
    let flagGetterCalls = 0;
    const withTrappedFlags = (pattern: RegExp, lastIndex: number): RegExp => {
      pattern.lastIndex = lastIndex;
      Object.defineProperty(pattern, "global", {
        configurable: true,
        get() { flagGetterCalls += 1; return false; },
      });
      return pattern;
    };
    const regexpCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-regexp-secret", meta: { label: "alpha", pattern: withTrappedFlags(/alpha/g, 2) } }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const changedLastIndex = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "alpha", pattern: withTrappedFlags(/alpha/g, 0) } };
        return { output: flatten(value), value };
      }),
      regexpCase,
    );
    expect(flagGetterCalls).toBe(0);
    expect(changedLastIndex.floor.kept).toEqual([]);
    expect(changedLastIndex.floor.lost).toHaveLength(1);

    const mutatedLastIndex = await runCase(
      testDriver("redact", async (_tc, input) => {
        const value = input as { secret: string; meta: { label: string; pattern: RegExp } };
        value.secret = "[REDACTED]";
        value.meta.pattern.lastIndex = 0;
        return { output: flatten(value), value };
      }),
      regexpCase,
    );
    expect(flagGetterCalls).toBe(0);
    expect(mutatedLastIndex.floor.kept).toEqual([]);
    expect(mutatedLastIndex.floor.lost).toHaveLength(1);

    const sameRegexp = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "alpha", pattern: withTrappedFlags(/alpha/g, 2) } };
        return { output: flatten(value), value };
      }),
      regexpCase,
    );
    expect(flagGetterCalls).toBe(0);
    expect(sameRegexp.floor.kept).toHaveLength(1);
    expect(sameRegexp.floor.lost).toEqual([]);

    const differentFlags = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "alpha", pattern: withTrappedFlags(/alpha/gi, 2) } };
        return { output: flatten(value), value };
      }),
      regexpCase,
    );
    expect(flagGetterCalls).toBe(0);
    expect(differentFlags.floor.kept).toEqual([]);
    expect(differentFlags.floor.lost).toHaveLength(1);

    // SharedArrayBuffer bytes and AggregateError.errors are captured getter-free in path-only safe snapshots.
    let sabLengthCalls = 0;
    const makeSab = (bytes: readonly number[]): SharedArrayBuffer => {
      const sab = new SharedArrayBuffer(bytes.length);
      new Uint8Array(sab).set(bytes);
      Object.defineProperty(sab, "byteLength", {
        configurable: true,
        get() { sabLengthCalls += 1; return 0; },
      });
      return sab;
    };
    const sabCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-sab-secret", meta: { label: "buf", buf: makeSab([1, 2, 3, 4]) } }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const sabChanged = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "buf", buf: makeSab([1, 2, 3, 9]) } };
        return { output: flatten(value), value };
      }),
      sabCase,
    );
    expect(sabChanged.floor.kept).toEqual([]);
    expect(sabChanged.floor.lost).toHaveLength(1);

    const sabMutated = await runCase(
      testDriver("redact", async (_tc, input) => {
        const value = input as { secret: string; meta: { label: string; buf: SharedArrayBuffer } };
        value.secret = "[REDACTED]";
        new Uint8Array(value.meta.buf)[0] = 99;
        return { output: flatten(value), value };
      }),
      sabCase,
    );
    expect(sabMutated.floor.kept).toEqual([]);
    expect(sabMutated.floor.lost).toHaveLength(1);

    const sabSame = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "buf", buf: makeSab([1, 2, 3, 4]) } };
        return { output: flatten(value), value };
      }),
      sabCase,
    );
    expect(sabSame.floor.kept).toHaveLength(1);
    expect(sabSame.floor.lost).toEqual([]);
    expect(sabLengthCalls).toBe(0);

    const aggregateCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-agg-secret", meta: new AggregateError([new Error("first")], "summary") }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const aggChanged = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: new AggregateError([new Error("second")], "summary") };
        return { output: flatten(value), value };
      }),
      aggregateCase,
    );
    expect(aggChanged.floor.kept).toEqual([]);
    expect(aggChanged.floor.lost).toHaveLength(1);

    const aggSame = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: new AggregateError([new Error("first")], "summary") };
        return { output: flatten(value), value };
      }),
      aggregateCase,
    );
    expect(aggSame.floor.kept).toHaveLength(1);
    expect(aggSame.floor.lost).toEqual([]);

    // TypedArray intrinsic kind is preserved even when raw bytes and immediate prototype match.
    const sharedTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
    let typedArrayTagCalls = 0;
    const makeSharedTypedArray = <T extends ArrayBufferView>(view: T): T => {
      Object.setPrototypeOf(view, sharedTypedArrayProto);
      Object.defineProperty(view, Symbol.toStringTag, {
        configurable: true,
        get() { typedArrayTagCalls += 1; return "SpoofedArray"; },
      });
      return view;
    };
    const typedArrayCase: RedactionCase = {
      ...sample(),
      input: { build: () => ({ secret: "test-typed-secret", meta: { label: "bytes", data: makeSharedTypedArray(new Int8Array([-1])) } }) },
      hidden: [{ path: "secret" }],
      safe: [{ path: "meta" }],
    };
    const wrongKind = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "bytes", data: makeSharedTypedArray(new Uint8Array([255])) } };
        return { output: flatten(value), value };
      }),
      typedArrayCase,
    );
    expect(wrongKind.floor.kept).toEqual([]);
    expect(wrongKind.floor.lost).toHaveLength(1);

    const sameKind = await runCase(
      testDriver("redact", async () => {
        const value = { secret: "[REDACTED]", meta: { label: "bytes", data: makeSharedTypedArray(new Int8Array([-1])) } };
        return { output: flatten(value), value };
      }),
      typedArrayCase,
    );
    expect(sameKind.floor.kept).toHaveLength(1);
    expect(sameKind.floor.lost).toEqual([]);
    expect(typedArrayTagCalls).toBe(0);
  });

  it("snapshots only path-only safe spans so hidden objects with detached buffers reach the driver", async () => {
    const makeDetachedPayload = () => {
      const buf = new ArrayBuffer(4);
      structuredClone(buf, { transfer: [buf] });
      return { payload: { text: "token=test-detached-secret", raw: buf }, keep: "visible" };
    };
    const hiddenDetachedCase: RedactionCase = {
      ...sample(),
      input: { build: makeDetachedPayload },
      hidden: [{ path: "payload" }],
      safe: [{ path: "keep" }],
    };
    const resolved = resolveCase(hiddenDetachedCase, makeDetachedPayload());
    expect("value" in resolved.hidden[0]).toBe(false);
    expect("value" in resolved.safe[0]).toBe(true);

    let driverCalls = 0;
    const redacted = await runCase(
      testDriver("redact", async () => {
        driverCalls += 1;
        const value = { payload: "[REDACTED]", keep: "visible" };
        return { output: flatten(value), value };
      }),
      hiddenDetachedCase,
    );
    expect(driverCalls).toBe(1);
    expect(redacted.floor.hidden).toHaveLength(1);
    expect(redacted.floor.missed).toEqual([]);
    expect(redacted.floor.kept).toHaveLength(1);

    const leaked = await runCase(
      testDriver("redact", async (_tc, input) => {
        driverCalls += 1;
        return { output: flatten(input), value: input };
      }),
      hiddenDetachedCase,
    );
    expect(driverCalls).toBe(2);
    expect(leaked.floor.hidden).toEqual([]);
    expect(leaked.floor.missed).toHaveLength(1);
  });

  it("detects builders via own data descriptors and fingerprints literal inputs without reading accessors", () => {
    let buildReads = 0;
    const getterBuilder = {
      get build() {
        buildReads += 1;
        return () => "should-not-run";
      },
    };
    expect(isBuilder(getterBuilder)).toBe(false);
    expect(buildReads).toBe(0);

    const inheritedBuilder = Object.assign(Object.create({ build: () => "inherited" }), { other: 1 });
    expect(isBuilder(inheritedBuilder)).toBe(false);
    expect(isBuilder({ build: () => "ok" })).toBe(true);

    let inputReads = 0;
    const makeLiteral = (id: string, extra?: string): RedactionCase => {
      const input: Record<string, unknown> = { token: "test-accessor-token" };
      if (extra !== undefined) input.extra = extra;
      Object.defineProperty(input, "trap", {
        enumerable: true,
        get() { inputReads += 1; throw new Error("accessor read during manifest validation"); },
      });
      Object.defineProperty(input, "toJSON", {
        enumerable: true,
        get() { inputReads += 1; throw new Error("toJSON read during manifest validation"); },
      });
      return { ...sample(), id, input, hidden: ["test-accessor-token"], safe: [] };
    };

    const distinct = validateManifest([makeLiteral("oauth/accessor-a", "one"), makeLiteral("oauth/accessor-b", "two")]);
    expect(inputReads).toBe(0);
    expect(distinct).toEqual([]);

    const duplicate = validateManifest([makeLiteral("oauth/accessor-dup-1"), makeLiteral("oauth/accessor-dup-2")]);
    expect(inputReads).toBe(0);
    expect(duplicate.join("\n")).toContain("same input as oauth/accessor-dup-1");

    // Fingerprinting a RegExp in input or context reads intrinsic flags without dispatching to overridden flag getters.
    let regExpFlagReads = 0;
    const makeRegExpCase = (id: string, pattern: RegExp, contextPattern: RegExp): RedactionCase => {
      for (const target of [pattern, contextPattern]) {
        Object.defineProperty(target, "global", {
          configurable: true,
          get() { regExpFlagReads += 1; throw new Error("RegExp flag getter read during manifest validation"); },
        });
      }
      return {
        ...sample(),
        id,
        context: { options: { filter: contextPattern } },
        input: { token: "test-regexp-token", pattern },
        hidden: ["test-regexp-token"],
        safe: [],
      };
    };
    const distinctRegExps = validateManifest([
      makeRegExpCase("oauth/regexp-flags-a", /alpha/g, /beta/i),
      makeRegExpCase("oauth/regexp-flags-b", /alpha/gi, /beta/i),
    ]);
    expect(regExpFlagReads).toBe(0);
    expect(distinctRegExps).toEqual([]);

    const duplicateRegExps = validateManifest([
      makeRegExpCase("oauth/regexp-dup-1", /alpha/g, /beta/i),
      makeRegExpCase("oauth/regexp-dup-2", /alpha/g, /beta/i),
    ]);
    expect(regExpFlagReads).toBe(0);
    expect(duplicateRegExps.join("\n")).toContain("same input as oauth/regexp-dup-1");

    // Fingerprinting Error literals never materializes lazy native stacks or reads non-enumerable stack descriptors.
    let prepareStackTraceCalls = 0;
    const originalPrepareStackTrace = Error.prepareStackTrace;
    const errA = new Error("test-error-token-a");
    const errB = new Error("test-error-token-b");
    const errDup1 = new Error("test-error-token-same");
    const errDup2 = new Error("test-error-token-same");
    const ctxErr = new Error("test-context-error");
    const watchedErrors = new Set<object>([errA, errB, errDup1, errDup2, ctxErr]);
    const stackDescriptorLookups: unknown[] = [];
    const originalGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const descSpy = vi.spyOn(Object, "getOwnPropertyDescriptor").mockImplementation((target, key) => {
      if (key === "stack" && typeof target === "object" && target !== null && watchedErrors.has(target)) {
        stackDescriptorLookups.push(target);
      }
      return originalGetOwnPropertyDescriptor(target, key);
    });
    let distinctErrors: string[];
    let duplicateErrors: string[];
    try {
      Error.prepareStackTrace = () => {
        prepareStackTraceCalls += 1;
        throw new Error("prepareStackTrace should not be called during manifest validation");
      };
      distinctErrors = validateManifest([
        { ...sample(), id: "oauth/error-a", context: { options: { cause: ctxErr } }, input: { token: "test-error-token", err: errA }, hidden: ["test-error-token"], safe: [] },
        { ...sample(), id: "oauth/error-b", context: { options: { cause: ctxErr } }, input: { token: "test-error-token", err: errB }, hidden: ["test-error-token"], safe: [] },
      ]);
      duplicateErrors = validateManifest([
        { ...sample(), id: "oauth/error-dup-1", input: { token: "test-error-token", err: errDup1 }, hidden: ["test-error-token"], safe: [] },
        { ...sample(), id: "oauth/error-dup-2", input: { token: "test-error-token", err: errDup2 }, hidden: ["test-error-token"], safe: [] },
      ]);
    } finally {
      Error.prepareStackTrace = originalPrepareStackTrace;
      descSpy.mockRestore();
    }
    expect(prepareStackTraceCalls).toBe(0);
    expect(stackDescriptorLookups).toEqual([]);
    expect(distinctErrors).toEqual([]);
    expect(duplicateErrors.join("\n")).toContain("same input as oauth/error-dup-1");

    // Boxed primitives are fingerprinted by intrinsic value without invoking instance overrides.
    let boxedOverrideCalls = 0;
    const trapBoxed = <T extends object>(boxed: T): T => {
      for (const prop of ["valueOf", "toJSON"] as const) {
        Object.defineProperty(boxed, prop, {
          configurable: true,
          get() { boxedOverrideCalls += 1; throw new Error(`${prop} override read during manifest validation`); },
        });
      }
      return boxed;
    };
    const boxedCase = (id: string, inputVal: object, ctxVal: object): RedactionCase => ({
      ...sample(),
      id,
      context: { options: { boxed: ctxVal } },
      input: { token: "test-boxed-token", boxed: inputVal },
      hidden: ["test-boxed-token"],
      safe: [],
    });
    const distinctBoxed = validateManifest([
      boxedCase("oauth/boxed-num-1", trapBoxed(new Number(1)), trapBoxed(new Boolean(true))),
      boxedCase("oauth/boxed-num-2", trapBoxed(new Number(2)), trapBoxed(new Boolean(true))),
      boxedCase("oauth/boxed-neg-zero", trapBoxed(new Number(-0)), trapBoxed(new Boolean(true))),
      boxedCase("oauth/boxed-pos-zero", trapBoxed(new Number(0)), trapBoxed(new Boolean(true))),
      boxedCase("oauth/boxed-bool-false", trapBoxed(new Number(1)), trapBoxed(new Boolean(false))),
    ]);
    expect(boxedOverrideCalls).toBe(0);
    expect(distinctBoxed).toEqual([]);

    const duplicateBoxed = validateManifest([
      boxedCase("oauth/boxed-dup-1", trapBoxed(new Number(7)), trapBoxed(new Boolean(false))),
      boxedCase("oauth/boxed-dup-2", trapBoxed(new Number(7)), trapBoxed(new Boolean(false))),
    ]);
    expect(boxedOverrideCalls).toBe(0);
    expect(duplicateBoxed.join("\n")).toContain("same input as oauth/boxed-dup-1");
  });

  it("requires oauth/caller-marker to emit the configured redactionMarker in accessToken and detail", async () => {
    const callerMarker = casesByProduct.oauth.find((testCase) => testCase.id === "oauth/caller-marker")!;
    expect(callerMarker.expect).toBeDefined();

    const honoring = await runCase(oauthDriver, callerMarker);
    expect(honoring.floor.missed).toEqual([]);
    expect(honoring.floor.lost).toEqual([]);
    expect(expectedDetails(honoring.floor.details, callerMarker.expect!)).toEqual(callerMarker.expect);

    const ignoringDriver = createOAuthDriver((input) => redactOAuthValue(input), "ignores-redactionMarker");
    const ignored = await runCase(ignoringDriver, callerMarker);
    expect(ignored.floor.missed).toEqual([]);
    expect(ignored.floor.lost).toEqual([]);
    expect(expectedDetails(ignored.floor.details, callerMarker.expect!)).not.toEqual(callerMarker.expect);

    const partialDriver = createOAuthDriver((input, options) => ({
      ...(input as Record<string, unknown>),
      accessToken: options?.redactionMarker ?? "[REDACTED]",
      detail: "Authorization: [REDACTED]",
    }), "ignores-detail-marker");
    const partial = await runCase(partialDriver, callerMarker);
    expect(expectedDetails(partial.floor.details, callerMarker.expect!)).not.toEqual(callerMarker.expect);

    // Substring-only matches with extra text in accessToken or an altered Authorization prefix in detail must fail.
    for (const bad of [
      { accessToken: "extra-${MCPFN_SECRET}", detail: "Authorization: ${MCPFN_SECRET}" },
      { accessToken: "${MCPFN_SECRET}", detail: "Bearer: ${MCPFN_SECRET}" },
    ]) {
      const substringOnly = await runCase(
        createOAuthDriver((input) => ({ ...(input as Record<string, unknown>), ...bad }), "substring-only-marker"),
        callerMarker,
      );
      expect(substringOnly.floor.missed).toEqual([]);
      expect(substringOnly.floor.lost).toEqual([]);
      expect(expectedDetails(substringOnly.floor.details, callerMarker.expect!)).not.toEqual(callerMarker.expect);
    }
  });

  it("records no marked text for a field the harness cannot read", () => {
    const testCase: RedactionCase = { ...sample(), expect: { marked: { "credential.token": "[MARKED]", detail: "[MARKED]" } } };
    const value = { credential: new Proxy({ token: "[MARKED]" }, {}), detail: "[MARKED]" };
    expect(oauthDetails(testCase, {}, value)).toEqual({ marked: { "credential.token": null, detail: "[MARKED]" } });
  });

  it("fails record mode before writing when a shipped case exceeds its time bound", async () => {
    const slowCase: RedactionCase = {
      ...sample(),
      id: "oauth/slow-bound-check",
      status: "shipped",
      input: "token=test-slow-token",
      hidden: ["test-slow-token"],
      safe: [],
      bounds: { maxMs: 0 },
    };
    const slowDriver = testDriver("redact", async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { output: "token=[REDACTED]", value: "token=[REDACTED]" };
    });
    const write = vi.fn();
    await expect(verifyAndRecordFloor(slowDriver, [slowCase], {
      record: true,
      read: () => undefined,
      write,
    })).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  it("requires unflagged to be an array in report mode and absent in other modes", () => {
    const reportCase: RedactionCase = {
      ...sample(),
      id: "secfn/intended-bounded",
      product: "secfn",
      entry: "secfn.scanner",
      status: "intended",
      input: "token=test-unflagged-token",
      hidden: ["test-unflagged-token"],
      safe: [],
      bounds: { maxMs: 1_000 },
    };
    const makeFloor = (entry: Record<string, unknown>): FloorFile => ({
      product: "secfn",
      implementation: "test",
      cases: { [reportCase.id]: entry as unknown as CaseFloor },
    });

    const nullUnflagged = makeFloor({ hidden: ["6-26"], missed: [], kept: [], lost: [], unflagged: null });
    expect(() => expectFloorShape({ mode: "report" }, [reportCase], nullUnflagged, "test")).toThrow();

    const missingUnflagged = makeFloor({ hidden: ["6-26"], missed: [], kept: [], lost: [] });
    expect(() => expectFloorShape({ mode: "report" }, [reportCase], missingUnflagged, "test")).toThrow();

    const validReport = makeFloor({ hidden: ["6-26"], missed: [], kept: [], lost: [], unflagged: [] });
    expect(() => expectFloorShape({ mode: "report" }, [reportCase], validReport, "test")).not.toThrow();

    const nonReportCase: RedactionCase = { ...sample(), id: "oauth/non-report-check", hidden: ["test-sample-token"], safe: [] };
    const withUnflagged: FloorFile = {
      product: "oauth",
      implementation: "test",
      cases: { [nonReportCase.id]: { hidden: ["6-23"], missed: [], kept: [], lost: [], unflagged: [] } },
    };
    const withNullUnflagged: FloorFile = {
      product: "oauth",
      implementation: "test",
      cases: { [nonReportCase.id]: { hidden: ["6-23"], missed: [], kept: [], lost: [], unflagged: null } as unknown as CaseFloor },
    };
    const withoutUnflagged: FloorFile = {
      product: "oauth",
      implementation: "test",
      cases: { [nonReportCase.id]: { hidden: ["6-23"], missed: [], kept: [], lost: [] } },
    };
    expect(() => expectFloorShape({ mode: "redact" }, [nonReportCase], withUnflagged, "test")).toThrow();
    expect(() => expectFloorShape({ mode: "redact" }, [nonReportCase], withNullUnflagged, "test")).toThrow();
    expect(() => expectFloorShape({ mode: "detect" }, [nonReportCase], withUnflagged, "test")).toThrow();
    expect(() => expectFloorShape({ mode: "redact" }, [nonReportCase], withoutUnflagged, "test")).not.toThrow();
  });
});

for (const driver of drivers) await describeFloor(driver, casesByProduct[driver.product]);
