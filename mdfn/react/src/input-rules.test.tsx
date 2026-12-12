// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { createEditor } from "@mdfn/core";
import { createMarkdownProjector } from "@mdfn/markdown";
import { MdfnEditor } from "./index";

const domMount = vi.hoisted(() => ({ options: [] as { markdownInputRules?: boolean }[] }));

vi.mock("@mdfn/dom", () => ({
  createDomEditor(options: { markdownInputRules?: boolean }) {
    domMount.options.push(options);
    return { destroy() {}, focus() {}, run: () => false, can: () => false, setLink: () => false, removeLink: () => false, insertTable: () => false, insertMarkdown: () => false };
  },
}));

describe("@mdfn/react markdownInputRules", () => {
  it.each([[undefined, true], [false, false]])("passes markdownInputRules=%s to the visual editor as %s", async (prop, expected) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const controller = createEditor({ markdown: "x", projector: createMarkdownProjector() });
    const root = createRoot(document.createElement("div"));
    domMount.options.length = 0;
    await act(async () => { root.render(<MdfnEditor controller={controller} mode="visual" markdownInputRules={prop} />); });
    await act(async () => { await Promise.resolve(); });
    expect(domMount.options.at(-1)?.markdownInputRules).toBe(expected);
    await act(async () => { root.unmount(); });
  });
});
