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
    ...["007", "029", "045", "048", "051", "052", "053", "059", "061", "080", "081", "082", "094", "095", "096"].map((n) => `apifn/vectors/shape-${n}`),
    ...["001", "002", "003", "007", "010", "031", "032", "033", "034", "035"].map((n) => `apifn/vectors/structured-${n}`),
    "apifn/capture/url-011/no-base",
  ],
  // HTTP: header lines that fail closed to the line end, multipart form fields, decoded Basic pairs.
  "SEC-14": ["nos/base64-credentials", ...["036", "055", "099", "100", "106"].map((n) => `apifn/vectors/shape-${n}`)],
  // Structured values and output shapes: name/value objects and tuples, markup elements and attributes.
  "SEC-16": [
    ...["041", "042", "043", "054", "062", "063", "064", "065", "066", "067", "068", "069", "070", "073", "078", "079", "083", "084",
      "085", "086", "087", "088", "089", "090", "091", "093", "103", "104", "105", "108"].map((n) => `apifn/vectors/shape-${n}`),
    "apifn/vectors/configured-4",
    ...["022", "024", "025", "029"].map((n) => `apifn/vectors/structured-${n}`),
  ],
  // Identity: LogFn's email pattern after adversarial runs.
  "SEC-7": ["0", "9", "10", "16", "19", "21", "28"].map((n) => `logfn/no-at-sign/${n}`),
};
const deferred = new Map(Object.entries(DEFERRED).flatMap(([issue, ids]) => ids.map((id) => [id, issue] as const)));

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
    expect([...deferred.keys()].filter((id) => !textCases.some((testCase) => testCase.id === id))).toEqual([]);
  });

  it("hides every span each product hides and keeps every safe span it keeps", () => {
    const failures: string[] = [];
    for (const testCase of textCases.filter((entry) => !deferred.has(entry.id))) {
      const { missed, lost } = againstFloor(testCase);
      if (missed.length > 0 || lost.length > 0) failures.push(`${testCase.id}: missed ${missed.join(",")} lost ${lost.join(",")}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it("still misses each deferred case, so the deferred list only shrinks", () => {
    const met = [...deferred.keys()].filter((id) => againstFloor(textCases.find((testCase) => testCase.id === id)!).missed.length === 0);
    expect(met).toEqual([]);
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
    "--token [", "token=[", "code=\"", "\\u0070", "\\\\", "{\"password\":[", BEGIN_KEY, END_KEY, "token: string = ", "x%41", "\"", "ſ"];

  it.each(units)("reads a 1 MB run of %j in linear work", (unit) => {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    const context = createRedactionContext();
    const started = performance.now();
    context.clean(text);
    expect(context.lastWork).toBeLessThanOrEqual(32 * text.length);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 30_000);

  it("hides the whole text when the work limit is reached (fail closed), keeping its line count", () => {
    expect(() => new Work(3).step(4)).toThrow(WorkLimitError);
    expect(redactText("plain text\nsecond line", { maxWork: 10 })).toBe(`${DEFAULT_MARKER}\n${DEFAULT_MARKER}`);
    expect(() => createRedactionContext({ maxWork: 0 })).toThrow(TypeError);
  });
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
    expect(errors).toHaveLength(7);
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
