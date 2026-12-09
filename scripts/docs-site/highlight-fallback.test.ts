import { afterEach, describe, expect, it, vi } from "vitest";

// The highlighter can fail to load (for example a runtime that refuses part of the engine).
// Pages must still render, with each code block as escaped plain text.
vi.mock("shiki/core", () => ({
  createHighlighterCore: () => Promise.reject(new Error("highlighter unavailable")),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("code highlighting fallback", () => {
  it("renders escaped plain text when the highlighter fails to load", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { highlightCode } = await import("./rails/highlight");
    const result = await highlightCode({ blocks: [{ type: "code", lang: "ts", code: "const a = 1 < 2 && \"x\";\n" }] });
    expect(result.blocks).toEqual([{
      type: "list",
      html: '<pre data-docsfn-code="true" class="rails-code"><code data-lang="ts">const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;</code></pre>',
    }]);
    expect(error).toHaveBeenCalledOnce();
  });
});
