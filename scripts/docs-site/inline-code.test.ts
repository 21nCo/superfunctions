import { describe, expect, it } from "vitest";
import { bodyRepeatsDescription, firstParagraph, inlineCode } from "./rails/inline-code";

describe("card titles with inline code", () => {
  it("splits single-backtick spans into code runs", () => {
    expect(inlineCode("Patching and `stop()`")).toEqual([
      { text: "Patching and ", code: false },
      { text: "stop()", code: true },
    ]);
    expect(inlineCode("`@iconfn/core` API")).toEqual([
      { text: "@iconfn/core", code: true },
      { text: " API", code: false },
    ]);
  });

  it("leaves plain titles and unmatched backticks as text", () => {
    expect(inlineCode("Quick start")).toEqual([{ text: "Quick start", code: false }]);
    expect(inlineCode("A ` stray")).toEqual([{ text: "A ` stray", code: false }]);
  });

  it("treats an escaped backtick as text", () => {
    expect(inlineCode("Use \\` and `foo`")).toEqual([
      { text: "Use ` and ", code: false },
      { text: "foo", code: true },
    ]);
  });

  it("keeps a code span after an escaped backslash", () => {
    expect(inlineCode("a \\\\`foo`")).toEqual([
      { text: "a \\", code: false },
      { text: "foo", code: true },
    ]);
  });

  it("matches backtick runs of the same length", () => {
    expect(inlineCode("Quote `` a`b `` here")).toEqual([
      { text: "Quote ", code: false },
      { text: "a`b", code: true },
      { text: " here", code: false },
    ]);
    expect(inlineCode("``open `x`")).toEqual([
      { text: "``open ", code: false },
      { text: "x", code: true },
    ]);
  });
});

describe("page lede", () => {
  it("reads the first paragraph as plain text", () => {
    expect(firstParagraph("\n\nLoad an *IconFn* `config`\nfrom disk.\n\nSecond.")).toBe("load an iconfn config from disk.");
  });

  it("is dropped when the body opens with the description", () => {
    const description = "Load an IconFn JSON configuration and resolve icon data.";
    expect(bodyRepeatsDescription("Load an IconFn JSON configuration and resolve icon data.\n\n```sh\nnpm i\n```", description)).toBe(true);
    expect(bodyRepeatsDescription("Load an IconFn JSON\nconfiguration and resolve icon data. More text.", description)).toBe(true);
  });

  it("is kept when the body says something else first", () => {
    expect(bodyRepeatsDescription("## Install\n\nRun it.", "Install and run.")).toBe(false);
    expect(bodyRepeatsDescription("Anything.", undefined)).toBe(false);
    expect(bodyRepeatsDescription("Anything.", "")).toBe(false);
  });

  it("keeps identifier spelling and needs a sentence boundary", () => {
    expect(bodyRepeatsDescription("Run with FOOBAR.", "Run with FOO_BAR.")).toBe(false);
    expect(bodyRepeatsDescription("Set ENV_`VAR`.", "Set ENVVAR.")).toBe(false);
    expect(bodyRepeatsDescription("Use `_count`.", "Use count.")).toBe(false);
    expect(bodyRepeatsDescription("Use `_count`.", "Use `_count`.")).toBe(true);
    expect(bodyRepeatsDescription("Installation takes two steps.", "Install")).toBe(false);
    expect(bodyRepeatsDescription("Install the package first.", "Install")).toBe(false);
  });
});
