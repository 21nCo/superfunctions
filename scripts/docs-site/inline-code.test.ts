import { describe, expect, it } from "vitest";
import { inlineCode, openingParagraph, repeatsDescription, visibleText } from "./rails/inline-code";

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
  const paragraph = (text: string) => [{ type: "paragraph", text }];

  it("reads the first paragraph of the compiled page, after an H1", () => {
    expect(openingParagraph([{ type: "heading", level: 1, text: "Title" }, { type: "paragraph", text: "Load  an\nIconFn config." }])).toBe("Load an IconFn config.");
    expect(openingParagraph([{ type: "heading", level: 2, text: "Install" }, { type: "paragraph", text: "Run it." }])).toBeUndefined();
    expect(openingParagraph(undefined)).toBeUndefined();
    expect(openingParagraph([{ type: "paragraph", text: "Install the CLI.", html: 'Install <img src="cli.svg" alt="the CLI">.' }])).toBeUndefined();
  });

  it("shows the description as a reader sees it", () => {
    expect(visibleText("Use `createWatch()` and \\*name")).toBe("Use createWatch() and *name");
  });

  it("is dropped when the page opens with the description", () => {
    const description = "Load an IconFn JSON configuration and resolve icon data.";
    expect(repeatsDescription(openingParagraph(paragraph(description)), description)).toBe(true);
    expect(repeatsDescription("Load an IconFn JSON configuration and resolve icon data. More text.", description)).toBe(true);
    // A link in the paragraph reads as its text.
    const linked = [{ type: "paragraph", text: "Runnable examples for each package.", html: 'Runnable <a href="/docs/examples">examples</a> for each package.' }];
    expect(repeatsDescription(openingParagraph(linked), "Runnable examples for each package.")).toBe(true);
    const coded = (html: string) => openingParagraph([{ type: "paragraph", text: html.replace(/<[^>]*>/g, ""), html }]);
    expect(repeatsDescription(coded("Use <code>_count</code>."), "Use `_count`.")).toBe(true);
    expect(repeatsDescription(coded('Set <code class="x">a &amp;&amp; b</code> first.'), "Set `a && b` first.")).toBe(true);
  });

  it("only matches text when its code spans line up", () => {
    const coded = (html: string) => openingParagraph([{ type: "paragraph", text: html.replace(/<[^>]*>/g, ""), html }]);
    expect(repeatsDescription(coded("Run <code>echo ready: failed</code> to report a failure."), "Run `echo ready:`")).toBe(false);
    expect(repeatsDescription(coded("Run <code>echo ready. Then wait</code> as a single command."), "Run `echo ready`.")).toBe(false);
    expect(repeatsDescription(coded("Run <code>echo ready:</code> now. Then wait."), "Run `echo ready:` now.")).toBe(true);
    expect(repeatsDescription(coded("Use _count."), "Use `_count`.")).toBe(false);
    expect(repeatsDescription(coded("Match <code>^a b$</code>."), "Match `^a  b$`.")).toBe(false);
    expect(repeatsDescription(coded("Match <code>^a  b$</code>."), "Match `^a  b$`.")).toBe(true);
    expect(repeatsDescription(coded("Run <code>npm\ntest</code> now."), "Run `npm test` now.")).toBe(true);
    expect(openingParagraph([{ type: "paragraph", text: "x", html: "Bad &#x110000; and &#65;" }])).toBe("Bad &#x110000; and A");
    // DocsFn compiles a blockquote as one paragraph block.
    const quote = { type: "paragraph", text: "Install the packagebefore deploying.", html: "<blockquote>\n<p>Install the package</p>\n<p>before deploying.</p>\n</blockquote>\n" };
    expect(openingParagraph([quote])).toBeUndefined();
    // A hard line break stays inside one paragraph and reads as a space.
    expect(repeatsDescription(coded("Foo.<br>\nBar"), "Foo.")).toBe(true);
    // Tags inside code are dropped, a code tag that never closes reads as plain text.
    expect(repeatsDescription(coded("Call <code>a<span>b</span>c</code> once."), "Call `abc` once.")).toBe(true);
    expect(repeatsDescription(coded("Call <code>abc once."), "Call abc once.")).toBe(true);
    expect(repeatsDescription(coded("Call <CODE>abc</CODE> once."), "Call `abc` once.")).toBe(true);
    expect(repeatsDescription(coded("Call <code>a<code-note>b</code-note>c</code> once."), "Call `abc` once.")).toBe(true);
    // A plain description matches a body that only adds code formatting, but not across a code span.
    expect(repeatsDescription(coded("<code>ConsoleCollector</code> wraps <code>console.log</code>; more here."), "ConsoleCollector wraps console.log; more here.")).toBe(true);
    expect(repeatsDescription(coded("Every event has a <code>seq</code> number. The format is closed."), "Every event has a seq number.")).toBe(true);
    expect(repeatsDescription(coded("Run <code>echo ready. Then wait</code> as one command."), "Run echo ready.")).toBe(false);
    expect(repeatsDescription(coded("Match <code>a  b</code> here."), "Match a b here.")).toBe(true);
    // Leading space inside the first code span doesn't shift the punctuation check.
    expect(repeatsDescription(coded("<code> configure</code>. Then reload."), "configure.")).toBe(true);
    expect(repeatsDescription(coded("<code> run it. Now</code> and wait."), "run it.")).toBe(false);
  });

  it("is kept when the page says something else first", () => {
    expect(repeatsDescription(undefined, "Install and run.")).toBe(false);
    expect(repeatsDescription("Anything.", undefined)).toBe(false);
    expect(repeatsDescription("Anything.", "")).toBe(false);
    expect(repeatsDescription("Run with FOOBAR.", "Run with FOO_BAR.")).toBe(false);
    expect(repeatsDescription("Match *name.", "Match name.")).toBe(false);
    expect(repeatsDescription("Installation takes two steps.", "Install")).toBe(false);
    expect(repeatsDescription("Install the package first.", "Install")).toBe(false);
  });
});
