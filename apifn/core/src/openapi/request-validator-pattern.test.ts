import { describe, expect, it } from "vitest";
import { OpenAPIRequestValidatorContractError, createOpenAPIRequestValidator } from "../index.js";

const createPatternValidator = (pattern: string, list = false) => {
  const schema = { type: "string", pattern };
  return createOpenAPIRequestValidator({
    openapi: "3.1.0",
    info: { title: "Pattern API", version: "1.0.0" },
    paths: {
      "/v": {
        get: {
          parameters: [{ name: "q", in: "query", schema: list ? { type: "array", items: schema } : schema }],
          responses: { "200": { description: "OK" } },
        },
      },
    },
  });
};

type PatternValidator = Awaited<ReturnType<typeof createPatternValidator>>;
const check = (validator: PatternValidator, value: string) =>
  validator.validate({ method: "GET", url: `/v?q=${encodeURIComponent(value)}` });

/** The fastest of three runs, so a pause of the test machine does not count as matching time. */
function fastestRun(run: () => unknown): number {
  return Math.min(
    ...Array.from({ length: 3 }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    }),
  );
}

/** Values of exactly 1,000 characters that repeat a unit and then end in something most patterns reject. */
const HOSTILE_VALUES = ["a", "b", "ab", "aab", "abc", "a-", "-", "1", "A", "é", "😀", " "].flatMap((unit) =>
  ["", "!", "c", "\n"].map((end) => [...unit.repeat(1000)].slice(0, 1000 - end.length).join("") + end),
).concat("a".repeat(500) + "b".repeat(500), "ab".repeat(499) + "a!");

/** A negated class of characters beyond U+FFFF that share no surrogate, which is the slowest kind to compile. */
const astralClass = (size: number) =>
  `[^${Array.from({ length: size }, (_, index) => String.fromCodePoint(0x10000 + 0x400 * index)).join("")}]`;

const ACCEPTED: Array<[pattern: string, matching: string[], failing: string[]]> = [
  // The contract's own examples.
  ["^[A-Z]{2}\\d{4}$", ["AB1234"], ["AB123", "ab1234", "AB12345"]],
  ["^[a-z]+-[a-z]+$", ["ab-cd"], ["ab-", "-cd", "ab-cd-ef"]],
  ["^(?:abc)+$", ["abc", "abcabc"], ["ab", "abcab"]],
  ["^\\p{L}+$", ["é", "abc"], ["a1", ""]],
  ["^.$", ["a", "😀"], ["ab", "\n"]],
  ["a+$", ["ba", "a"], ["ab"]],
  // Repeated groups, and fixed repetitions of any nesting.
  ["^(a{2}b)*$", ["", "aabaab"], ["aab a", "ab"]],
  ["^(?:(?:ab){2}c){1,3}$", ["ababc"], ["abc"]],
  ["(?:ab)+c", ["xababcx"], ["abab"]],
  // Repetitions kept apart by a required character, directly or after other fixed characters.
  ["^[^,]+,[^,]+$", ["a,b"], ["a,b,c", "ab"]],
  ["^\\w+(?:\\.)\\w+@[a-z]*$", ["a.b@c"], ["ab@c"]],
  ["^-?\\d\\d*$", ["-12", "3"], ["-", "1-"]],
  ["^[a-z]*[a-z]\\u{2d}[\\w-]*$", ["ab-c-d"], ["-a"]],
  ["^\\p{L}+[\\x30-9_]\\p{L}+$", ["é1é"], ["éé"]],
  [`^${"a*b".repeat(40)}$`, ["b".repeat(40), "ab".repeat(40)], ["b".repeat(39)]],
  // One repetition whose lengths are all tried, anchored and not.
  ["^[ab]+[ab]{500}c$", [`${"ab".repeat(251)}c`], ["abc"]],
  ["^[ab]+[ab]{990}c$", [`${"a".repeat(991)}c`], ["abc"]],
  ["[ab]+[ab]c", ["abc"], ["ac"]],
  ["^\\P{L}*\\P{L}{40}1$", [`${"-".repeat(40)}1`], ["-1"]],
  ["\\P{L}{2}", ["a--"], ["a-"]],
  ["^(?:(a)(b))+$", ["abab"], ["aba"]],
  [`^${"(".repeat(200)}a${")".repeat(200)}*b$`, ["aab"], ["a"]],
  ["^[^\\p{L}]*1", ["- 1"], ["a1"]],
  [".*x$", ["abx"], ["xa"]],
  ["[ab]{998}c", [`${"a".repeat(998)}c`], ["ac"]],
  // Alternatives outside a repeated group.
  ["^(?:asc|desc)$", ["asc", "desc"], ["ascdesc"]],
  ["^(?:-\\d+|\\d+)$", ["-1", "12"], ["--1"]],
  [`^${"(a|a)".repeat(9)}$`, ["a".repeat(9)], ["a".repeat(8)]],
  [Array.from({ length: 90 }, () => "aaaaaaaaab").join("|"), ["aaaaaaaaab"], ["aaab"]],
  // Escapes and an escaped class.
  ["^[\\]\\-^]\\/\\t\\cA\\x41\\0$", ["]/\t\u0001A\0", "-/\t\u0001A\0"], ["\\/\t\u0001A\0"]],
  ["^a{0}$", [""], ["a"]],
];

describe("parameter pattern time bound", () => {
  it.each([
    ["^(a+)+$", "holds a variable repetition"],
    ["^(a|a)*$", "holds alternatives"],
    ["^(a|aa)+$", "holds alternatives"],
    ["^\\d*\\d*\\d*$", "two variable repetitions"],
    ["^(\\w+\\s?)*$", "holds a variable repetition"],
    ["^(a{1,50}){1,50}$", "holds a variable repetition"],
    ["(?=a+)a+", "lookahead"],
    ["^(a+)\\1$", "backreference"],
    // The same risks written another way.
    ["^(?:a+b){3}$", "holds a variable repetition"],
    ["^(?:a|b){4}$", "holds alternatives"],
    ["^(?:(?:a?))*$", "holds a variable repetition"],
    ["^(?:^a)*$", "an anchor"],
    ["^(?:)*$", "empty group"],
    ["^(?:a{0})*$", "empty group"],
    ["^a+b?a+$", "two variable repetitions"],
    ["^a+$a+", "two variable repetitions"],
    ["^\\w+a\\w+$", "two variable repetitions"],
    ["^\\w+\\d\\w+$", "two variable repetitions"],
    ["^a+[^a]a+$", "two variable repetitions"],
    ["^(?:ab)+b(?:ab)+$", "two variable repetitions"],
    ["^(?:x|a+)a+$", "two variable repetitions"],
    // The character between them can also be taken by the one before it, so more than one length fits.
    ["^a*[ab]b[ab]*c$", "two variable repetitions"],
    [`^${"(a|a)".repeat(30)}$`, "too many alternatives"],
    ["[ab]+[ab]{500}c", "too long"],
    ["(?:a+b|a+c|a+d)", "too long"],
    // Sets of Unicode properties are slow to test, above all on characters outside the basic plane.
    ["[^\\p{L}]+\\P{L}{2}$", "too long"],
    ["\\P{L}*\\P{L}$", "too long"],
    ["\\p{L}{2}\\p{L}{2}\\p{L}{2}\\p{L}{2}", "too long"],
    ["(?:\\P{L}\\P{L}){3,9}\\P{L}", "too long"],
    ["\\P{L}{4}\\S\\S{3}", "too long"],
    // A long class written by hand costs as much as a property set.
    [`[^${Array.from({ length: 60 }, (_, index) => String.fromCodePoint(0x1f000 + 2 * index)).join("")}]{8}`, "too long"],
    [`${astralClass(12)}{8}`, "too long"],
    [`${astralClass(4)}{20}`, "too long"],
    // One alternative without ^ leaves the whole pattern unanchored.
    ["^\\P{L}{8}a{20}\\S{20}|.{10}$", "too long"],
    [`${astralClass(200).repeat(2)}${astralClass(4).repeat(6)}`, "too long"],
    [`^(?:${"z".repeat(540)})+${"[A-z]{1000}".repeat(16)}$`, "too long"],
    // Capture groups are saved on every round.
    [`${"(".repeat(200)}a${")".repeat(200)}*b`, "too long"],
    [`(?:${"()".repeat(300)}a)*b`, "too long"],
    // Refused before their expansion uses much memory.
    [`^${"(a|b)".repeat(9)}${"a{1000}".repeat(100)}$`, "too many alternatives"],
    ["(a|b)".repeat(40), "too many alternatives"],
    ["a".repeat(1001), "longer than 1000 characters"],
    [`^(?:${"[a-z]".repeat(150)})+[ -\`]${"(?:x|y)".repeat(10)}$`, "too long"],
    ["^(?:a{1000}){1000}$", "longer than 1000 characters"],
    // Syntax the check does not read.
    ["(?<=a)b", "lookbehind"],
    ["(?!a)b", "lookahead"],
    ["^(?<word>a)$", "named group"],
    ["\\ba", "escape"],
    ["^a+?$", "lazy"],
    ["\\ud83d\\ude00", "surrogate escape"],
  ])("refuses %s at creation and names the parameter", async (pattern, reason) => {
    const error = await createPatternValidator(pattern).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenAPIRequestValidatorContractError);
    expect((error as Error).message).toContain("query parameter 'q' of '/v'");
    expect((error as Error).message).toContain(reason);
  });

  it("refuses a risky pattern on list items", async () => {
    await expect(createPatternValidator("^(a+)+$", true)).rejects.toThrow("the items of query parameter 'q' of '/v'");
  });

  // Runs before any other use of these patterns: engines compile a pattern during its first matches.
  it.each(ACCEPTED)("answers the first values for %s in bounded time", async (pattern) => {
    const validator = await createPatternValidator(pattern);
    for (const value of ["漢", "a", "漢a"]) {
      const start = performance.now();
      check(validator, value);
      expect(performance.now() - start).toBeLessThan(100);
    }
  });

  it.each(ACCEPTED)("accepts %s and matches as before", async (pattern, matching, failing) => {
    const validator = await createPatternValidator(pattern);
    for (const value of matching) {
      expect(check(validator, value)).toMatchObject({ valid: true, parameters: { query: { q: value } } });
    }
    for (const value of failing) expect(check(validator, value)).toMatchObject({ valid: false, code: "invalid_parameters" });
    const native = new RegExp(pattern, "u");
    for (const value of HOSTILE_VALUES) expect(check(validator, value).valid).toBe(native.test(value));
  });

  it.each(ACCEPTED)("answers a hostile value for %s in bounded time", async (pattern) => {
    const validator = await createPatternValidator(pattern);
    for (const value of HOSTILE_VALUES) expect(fastestRun(() => check(validator, value))).toBeLessThan(100);

    const start = performance.now();
    expect(check(validator, `${"a".repeat(99_999)}!`).valid).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("counts the length limit in characters and applies it to each list item", async () => {
    const validator = await createPatternValidator("^.*$");
    expect(check(validator, "😀".repeat(1000)).valid).toBe(true);
    for (const value of ["😀".repeat(1001), "a".repeat(1001)]) {
      expect(check(validator, value)).toMatchObject({
        valid: false,
        issues: [{ code: "invalid_parameter", name: "q", message: "String length must be at most 1000 for a value with a pattern" }],
      });
    }
    const list = await createPatternValidator("^a*$", true);
    const item = "a".repeat(1000);
    expect(list.validate({ method: "GET", url: `/v?q=${item}&q=${item}` }).valid).toBe(true);
    expect(list.validate({ method: "GET", url: `/v?q=${item}&q=${item}a` }).valid).toBe(false);
  });
});
