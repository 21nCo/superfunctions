// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createEditor } from "@mdfn/core";
import { createMarkdownProjector } from "@mdfn/markdown";
import { TextSelection } from "prosemirror-state";
import { createDomEditor, mdfnSchema, type DomEditor, type DomEditorOptions } from "./index";

const mdfnTypes = () => mdfnSchema.nodes;

const mounted: DomEditor[] = [];
afterEach(() => { while (mounted.length) mounted.pop()?.destroy(); });

function mount(markdown = "\n", options: Partial<DomEditorOptions> = {}) {
  const controller = createEditor({ markdown, projector: createMarkdownProjector() });
  const target = document.createElement("div");
  document.body.append(target);
  const editor = createDomEditor({ target, controller, ...options });
  mounted.push(editor);
  const { view } = editor;
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
  // Type one character at a time, the way the browser does: rules see each character before it is inserted.
  const type = (text: string): void => {
    for (const character of text) {
      const { from, to } = view.state.selection;
      if (!view.someProp("handleTextInput", (handler) => handler(view, from, to, character))) view.dispatch(view.state.tr.insertText(character, from, to));
    }
  };
  return { controller, editor, view, type, markdown: () => controller.getState().markdown };
}

const marksOf = (view: DomEditor["view"], text: string): readonly string[] => {
  let found: readonly string[] = [];
  view.state.doc.descendants((node) => { if (node.isText && node.text === text) found = node.marks.map((mark) => mark.type.name); });
  return found;
};

describe("markdown input rules in the visual editor", () => {
  it.each([
    ["*some*", "em", "*some*"],
    ["_some_", "em", "*some*"],
    ["**some**", "strong", "**some**"],
    ["__some__", "strong", "**some**"],
    ["~~some~~", "strike", "~~some~~"],
    ["`some`", "code", "`some`"],
  ])("typing %s adds the %s mark and writes plain Markdown", (typed, mark, source) => {
    const { view, type, markdown } = mount();
    type(`Make ${typed}`);
    expect(marksOf(view, "some")).toEqual([mark]);
    expect(view.state.doc.textContent).toBe("Make some");
    expect(markdown()).toBe(`Make ${source}\n`);
    expect(markdown()).not.toContain("\\");
  });

  it("continues typing outside the mark", () => {
    const { view, type, markdown } = mount();
    type("Make *some* text");
    expect(marksOf(view, " text")).toEqual([]);
    expect(markdown()).toBe("Make *some* text\n");
  });

  it("leaves spaced asterisks and unclosed markers literal", () => {
    const { type, markdown, view } = mount();
    type("a * b * c and *open");
    expect(view.state.doc.textContent).toBe("a * b * c and *open");
    expect(markdown()).toBe("a \\* b \\* c and \\*open\n");
  });

  it.each([
    ["# ", "heading", { level: 1 }, "# Title"],
    ["### ", "heading", { level: 3 }, "### Title"],
    ["> ", "blockquote", {}, "> Title"],
    ["- ", "bullet_list", {}, "* Title"],
    ["1. ", "ordered_list", {}, "1. Title"],
  ])("typing %s at a block start makes a %s", (prefix, node, attrs, source) => {
    const { view, type, markdown } = mount();
    type(`${prefix}Title`);
    const first = view.state.doc.firstChild!;
    expect(first.type.name).toBe(node);
    for (const [name, value] of Object.entries(attrs)) expect(first.attrs[name]).toBe(value);
    expect(markdown()).toBe(`${source}\n`);
  });

  it.each([["[ ] ", false, "* [ ] Task"], ["[x] ", true, "* [x] Task"]])("typing - %s makes a task item", (prefix, checked, source) => {
    const { view, type, markdown } = mount();
    type(`- ${prefix}Task`);
    const item = view.state.doc.firstChild!.firstChild!;
    expect(item.type.name).toBe("list_item");
    expect(item.attrs.checked).toBe(checked);
    expect(item.textContent).toBe("Task");
    expect(markdown()).toBe(`${source}\n`);
  });

  it("keeps nested marks and links when a mark closes around them", () => {
    const nested = mount();
    nested.type("*a **b** c*");
    expect(marksOf(nested.view, "b").sort()).toEqual(["em", "strong"]);
    const linked = mount("*see [docs](https://example.test/x) now\n");
    linked.view.dispatch(linked.view.state.tr.setSelection(TextSelection.atEnd(linked.view.state.doc)));
    linked.type("*");
    expect(marksOf(linked.view, "docs").sort()).toEqual(["em", "link"]);
    expect(linked.markdown()).toContain("[docs](https://example.test/x)");
  });

  it("keeps pending marks the user toggled and leaves selections and escaped markers alone", () => {
    const pending = mount();
    pending.type("*a **b*");
    pending.type("*");
    pending.type(" c");
    expect(marksOf(pending.view, "b")).toEqual(["strong"]);
    expect(marksOf(pending.view, " c")).toEqual([]);
    const escaped = mount();
    escaped.type("*\\*");
    expect(escaped.view.state.doc.textContent).toBe("*\\*");
  });

  it("does not format across inline code or inside table cells", () => {
    const code = mount();
    code.type("`a*b`");
    code.type("c*");
    expect(marksOf(code.view, "a*b")).toEqual(["code"]);
    const adjacent = mount();
    adjacent.type("`x`*a*");
    expect(marksOf(adjacent.view, "a")).toEqual(["em"]);
    const heading = mount();
    heading.type("`x` #");
    heading.type(" y");
    expect(heading.view.state.doc.firstChild!.type.name).toBe("paragraph");
    const table = mount("| h |\n| - |\n| c |\n");
    table.editor.view.dispatch(table.view.state.tr.setSelection(TextSelection.create(table.view.state.doc, 4)));
    table.type("# ");
    table.view.state.doc.descendants((node) => { expect(node.type.name).not.toBe("heading"); });
  });

  it("keeps a new quote separate from the one before it, limits list numbers and honours escapes and non-ASCII letters", () => {
    const quotes = mount("> old\n\n");
    quotes.view.dispatch(quotes.view.state.tr.setSelection(TextSelection.atEnd(quotes.view.state.doc)));
    quotes.view.dispatch(quotes.view.state.tr.insert(quotes.view.state.doc.content.size, mdfnTypes().paragraph.create()));
    quotes.view.dispatch(quotes.view.state.tr.setSelection(TextSelection.atEnd(quotes.view.state.doc)));
    quotes.type("> New");
    expect(quotes.view.state.doc.childCount).toBe(2);
    const digits = mount();
    digits.type("1234567890. text");
    expect(digits.view.state.doc.firstChild!.type.name).toBe("paragraph");
    const literal = mount();
    literal.type("café_bar_ and *a\\*");
    expect(marksOf(literal.view, "bar")).toEqual([]);
    expect(literal.view.state.doc.textContent).toBe("café_bar_ and *a\\*");
  });

  it("does nothing in code blocks", () => {
    const { view, type, markdown } = mount("```\n\n```\n");
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    type("*a* # ");
    expect(view.state.doc.firstChild!.type.name).toBe("code_block");
    expect(markdown()).toContain("*a* # ");
  });

  it("does nothing while read-only or when the option is off", () => {
    const readOnly = mount("", { readOnly: true });
    expect(readOnly.view.someProp("handleTextInput", (handler) => handler(readOnly.view, 1, 1, "*"))).toBeFalsy();
    const off = mount("\n", { markdownInputRules: false });
    off.type("*some* ");
    expect(marksOf(off.view, "*some* ")).toEqual([]);
    off.type("");
    const toggled = mount();
    toggled.editor.setReadOnly(true);
    toggled.type("**a**");
    expect(toggled.view.state.doc.textContent).toBe("");
  });

  it.each(["Mod-z", "Backspace"])("%s right after a rule restores the typed characters", (key) => {
    const { view, type, markdown } = mount();
    type("Make *some*");
    expect(marksOf(view, "some")).toEqual(["em"]);
    const event = new KeyboardEvent("keydown", key === "Mod-z" ? { key: "z", ctrlKey: true } : { key });
    expect(view.someProp("handleKeyDown", (handler) => handler(view, event))).toBe(true);
    expect(view.state.doc.textContent).toBe("Make *some*");
    expect(marksOf(view, "Make *some*")).toEqual([]);
    expect(markdown()).toBe("Make \\*some\\*\n");
  });
});
