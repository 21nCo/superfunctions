// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

function mountTabs(labels: string[]) {
  document.body.innerHTML = `<div data-docsfn-tabs="true"><div role="tablist">${labels
    .map((label, i) => `<button role="tab" tabindex="${i === 0 ? 0 : -1}" aria-selected="${i === 0}">${label}</button>`)
    .join("")}</div></div>`;
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-docsfn-tabs] [role="tab"]'));
  const clicked: string[] = [];
  for (const tab of tabs) tab.addEventListener("click", () => clicked.push(tab.textContent ?? ""));
  return { tabs, clicked };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("content tab selection from the URL fragment", () => {
  it("selects the tab whose label matches a fragment with no element", async () => {
    const { selectTabFromHash } = await import("./rails/tab-hash");
    const { tabs, clicked } = mountTabs(["Browser", "iOS native"]);
    expect(selectTabFromHash("#ios-native")).toBe(true);
    expect(clicked).toEqual(["iOS native"]);
    // Already selected: matched, but not clicked again.
    expect(selectTabFromHash("#browser")).toBe(true);
    expect(clicked).toEqual(["iOS native"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  });

  it("leaves real anchors and unmatched or malformed fragments alone", async () => {
    const { selectTabFromHash } = await import("./rails/tab-hash");
    const { clicked } = mountTabs(["TypeScript", "Python"]);
    document.body.insertAdjacentHTML("beforeend", '<h2 id="python">Python</h2>');
    expect(selectTabFromHash("#python")).toBe(false);
    expect(selectTabFromHash("#nothing")).toBe(false);
    expect(selectTabFromHash("#%E0%A4%A")).toBe(false);
    expect(selectTabFromHash("")).toBe(false);
    expect(clicked).toEqual([]);
  });

  it("selects the tab for a rendered tab anchor", async () => {
    const { selectTabFromHash } = await import("./rails/tab-hash");
    const { clicked } = mountTabs(["TypeScript", "Python"]);
    document.body.insertAdjacentHTML("afterbegin", '<span id="python" data-rails-tab-anchor></span>');
    expect(selectTabFromHash("#python")).toBe(true);
    expect(clicked).toEqual(["Python"]);
  });
});

describe("nested content tab groups", () => {
  it("selects the tab in the group that follows the anchor", async () => {
    const { selectTabFromHash } = await import("./rails/tab-hash");
    const group = (labels: string[], inner = "") => `<div data-docsfn-tabs="true"><div role="tablist">${labels
      .map((label, i) => `<button role="tab" aria-selected="${i === 0}">${label}</button>`).join("")}</div><div role="tabpanel">${inner}</div></div>`;
    document.body.innerHTML = group(["Overview", "Python"], `<span id="ruby" data-rails-tab-anchor></span>${group(["Ruby", "Python"])}`);
    const clicked: string[] = [];
    document.querySelectorAll<HTMLElement>('[role="tab"]').forEach((tab, i) => tab.addEventListener("click", () => clicked.push(`${i}:${tab.textContent}`)));
    expect(selectTabFromHash("#ruby")).toBe(true);
    expect(clicked).toEqual([]); // Ruby is already selected in the inner group
    document.body.insertAdjacentHTML("afterbegin", '<span id="python" data-rails-tab-anchor></span>');
    expect(selectTabFromHash("#python")).toBe(true);
    expect(clicked).toEqual(["1:Python"]); // the outer group's tab, not the inner one
    document.body.innerHTML = "";
  });

  it("anchors only tab groups outside other tab groups", async () => {
    const { addTabAnchors } = await import("./rails/tab-anchors");
    const inner = { type: "tabs", tabs: [{ label: "Ruby", nodes: [] }] };
    const outer = { type: "tabs", tabs: [{ label: "Python", nodes: [inner] }] };
    const result = addTabAnchors({ blocks: [outer] });
    expect(result.blocks).toEqual([
      { type: "list", html: '<span id="python" class="rails-tab-anchor" data-rails-tab-anchor></span>' },
      outer,
    ]);
  });
});

describe("content tab anchors", () => {
  it("adds an anchor per tab label before its group, skipping heading slugs", async () => {
    const { addTabAnchors } = await import("./rails/tab-anchors");
    const tabs = {
      type: "tabs",
      items: ["TypeScript", "iOS native"],
      tabs: [
        { value: "TypeScript", label: "TypeScript", nodes: [{ type: "paragraph" }] },
        { value: "iOS native", label: "iOS native", nodes: [] },
      ],
    };
    const compiled = { blocks: [{ type: "heading", slug: "typescript" }, tabs] };
    const result = addTabAnchors(compiled);
    expect(result.blocks).toEqual([
      { type: "heading", slug: "typescript" },
      { type: "list", html: '<span id="ios-native" class="rails-tab-anchor" data-rails-tab-anchor></span>' },
      tabs,
    ]);
    expect(compiled.blocks).toHaveLength(2);
  });

  it("never produces the skip link's target id", async () => {
    // The page wrapper is id="main_content"; tab and heading slugs use only a-z, 0-9 and "-".
    const { addTabAnchors } = await import("./rails/tab-anchors");
    const tabs = {
      type: "tabs",
      items: ["Main_content"],
      tabs: [{ value: "Main_content", label: "Main_content", nodes: [] }],
    };
    const result = addTabAnchors({ blocks: [tabs] });
    expect(result.blocks[0]).toEqual({
      type: "list",
      html: '<span id="main-content" class="rails-tab-anchor" data-rails-tab-anchor></span>',
    });
  });

  it("leaves pages without tabs untouched", async () => {
    const { addTabAnchors } = await import("./rails/tab-anchors");
    const compiled = { blocks: [{ type: "paragraph" }] };
    expect(addTabAnchors(compiled)).toBe(compiled);
  });
});

describe("content tab anchors and headings in panels", () => {
  it("never adds an anchor with the id of a heading inside a panel", async () => {
    const { addTabAnchors } = await import("./rails/tab-anchors");
    const tabs = { type: "tabs", tabs: [{ label: "Python", nodes: [{ type: "heading", slug: "python" }] }, { label: "Ruby", nodes: [] }] };
    const result = addTabAnchors({ blocks: [tabs] });
    expect(result.blocks).toEqual([
      { type: "list", html: '<span id="ruby" class="rails-tab-anchor" data-rails-tab-anchor></span>' },
      tabs,
    ]);
  });
});
