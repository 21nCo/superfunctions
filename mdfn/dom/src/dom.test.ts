// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createEditor, Transaction } from "@mdfn/core";
import { createMarkdownProjector, parseMarkdown, serializeMarkdown } from "@mdfn/markdown";
import { commonmarkExtension, createDirectiveExtension } from "@mdfn/extensions";
import { EditorState, Selection, TextSelection } from "prosemirror-state";
import { createDomEditor, documentToProseMirror, mdfnSchema, proseMirrorToDocument } from "./index";
import { inlineSignature } from "./spans";

describe("@mdfn/dom", () => {
  it("projects documents without losing top-level source metadata", () => {
    const projector = createMarkdownProjector();
    const parsed = projector.parse("# Title\n\nParagraph.\n");
    const pm = documentToProseMirror(parsed.document);
    const roundTrip = proseMirrorToDocument(pm, pm);
    expect(roundTrip.content.map((node) => node.type)).toEqual(["heading", "paragraph"]);
    expect(roundTrip.content[0].source?.raw).toBe("# Title");
    expect(roundTrip.content[0].source?.dirty).toBe(false);
  });

  it("mounts a vanilla editor and dispatches shared controller changes", () => {
    const projector = createMarkdownProjector();
    const controller = createEditor({ markdown: "Text.\n", projector });
    const target = document.createElement("div");
    document.body.append(target);
    const editor = createDomEditor({ target, controller });
    expect(target.querySelector('[data-mdfn-editor="visual"]')).not.toBeNull();
    expect(target.querySelector('[role="textbox"][aria-multiline="true"]')).not.toBeNull();
    expect(editor.can("bold")).toBe(true);
    editor.setReadOnly(true);
    expect(editor.can("bold")).toBe(false);
    expect(editor.run("bold")).toBe(false);
    editor.destroy();
    expect(target.querySelector('[data-mdfn-editor="visual"]')).toBeNull();
  });

  it("uses controller history and selection as the only canonical authority", () => {
    const projector = createMarkdownProjector();
    const controller = createEditor({ markdown: "a\n", projector });
    const target = document.createElement("div");
    document.body.append(target);
    const editor = createDomEditor({ target, controller });
    editor.view.dispatch(editor.view.state.tr.insertText("b", 2));
    expect(controller.getState().markdown).toBe("ab\n");
    expect(controller.getState().selection?.kind).toBe("text");
    expect(editor.run("undo")).toBe(true);
    expect(controller.getState().markdown).toBe("a\n");
    expect(editor.view.state.doc.textContent).toBe("a");
    expect(editor.can("undo")).toBe(false);
    expect(editor.run("redo")).toBe(true);
    expect(controller.getState().markdown).toBe("ab\n");
    expect(editor.view.state.doc.textContent).toBe("ab");
    editor.destroy();
  });

  it("refreshes visual source spans after each canonical document edit", () => {
    const controller = createEditor({ markdown: "a\n", projector: createMarkdownProjector() });
    const editor = createDomEditor({ target: document.createElement("div"), controller });

    editor.view.dispatch(editor.view.state.tr.insertText("b", 2));
    editor.view.dispatch(editor.view.state.tr.insertText("c", 3));

    expect(controller.getState().markdown).toBe("abc\n");
    expect(editor.view.state.doc.textContent).toBe("abc");
    editor.destroy();
  });

  it("keeps the visual view canonical when controller validation rejects an edit", () => {
    const controller = createEditor({ markdown: "a\n", projector: createMarkdownProjector({ maxBytes: 2 }) });
    const editor = createDomEditor({ target: document.createElement("div"), controller });

    expect(() => editor.view.dispatch(editor.view.state.tr.insertText("b", 2))).toThrowError(/MDFN_SOURCE_TOO_LARGE/);
    expect(controller.getState().markdown).toBe("a\n");
    expect(editor.view.state.doc.textContent).toBe("a");
    editor.destroy();
  });

  it("maps visual insertion, deletion, and replacement selections to exact source offsets", () => {
    const cases = [
      { apply: (editor: ReturnType<typeof createDomEditor>) => editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 3)).insertText("X"), markdown: "abXcd\n", offset: 3 },
      { apply: (editor: ReturnType<typeof createDomEditor>) => editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 2, 3)).deleteSelection(), markdown: "acd\n", offset: 1 },
      { apply: (editor: ReturnType<typeof createDomEditor>) => editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 2, 4)).insertText("X"), markdown: "aXd\n", offset: 2 },
    ];
    for (const entry of cases) {
      const controller = createEditor({ markdown: "abcd\n", projector: createMarkdownProjector() });
      const editor = createDomEditor({ target: document.createElement("div"), controller });
      editor.view.dispatch(entry.apply(editor));
      expect(controller.getState()).toMatchObject({
        markdown: entry.markdown,
        selection: { kind: "text", anchor: entry.offset, head: entry.offset },
      });
      editor.destroy();
    }
  });

  it("does not dispatch controller history shortcuts while read-only", () => {
    const controller = createEditor({ markdown: "a\n", projector: createMarkdownProjector() });
    controller.dispatch(new Transaction().replaceSource(1, 1, "b"));
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller, readOnly: true });
    const runUndoShortcut = (): void => {
      const dispatch = (event: KeyboardEvent): void => {
        editor.view.someProp("handleKeyDown", (handler) => handler(editor.view, event));
      };
      dispatch(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
      if (controller.getState().markdown === "ab\n") dispatch(new KeyboardEvent("keydown", { key: "z", ctrlKey: true }));
    };

    runUndoShortcut();
    expect(controller.getState().markdown).toBe("ab\n");
    editor.setReadOnly(false);
    runUndoShortcut();
    expect(controller.getState().markdown).toBe("a\n");
    editor.destroy();
  });

  it("blocks fallback visual keymaps and document transactions while read-only", () => {
    const controller = createEditor({ markdown: "Text\n", projector: createMarkdownProjector() });
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller, readOnly: true });
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 3)));
    const pressEnter = (): boolean | undefined => editor.view.someProp("handleKeyDown", (handler) => (
      handler(editor.view, new KeyboardEvent("keydown", { key: "Enter" }))
    ));

    expect(pressEnter()).toBeFalsy();
    expect(controller.getState().markdown).toBe("Text\n");
    expect(editor.view.state.doc.childCount).toBe(1);
    editor.view.dispatch(editor.view.state.tr.insertText("X", 3));
    expect(editor.view.state.doc.textContent).toBe("Text");

    editor.setReadOnly(false);
    // Document transactions and keymaps work again once editable: Mod-z (Ctrl
    // outside macOS, as in jsdom) undoes through the controller.
    editor.view.dispatch(editor.view.state.tr.insertText("X", 3));
    expect(controller.getState().markdown).toBe("TeXxt\n");
    const undo = editor.view.someProp("handleKeyDown", (handler) => (
      handler(editor.view, new KeyboardEvent("keydown", { key: "z", ctrlKey: true }))
    ));
    expect(undo).toBe(true);
    expect(controller.getState().markdown).toBe("Text\n");
    // Enter splits the block into two paragraphs at the caret (next records
    // this as the SFN-56 known failure; dev's adapter splits the source exactly).
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 3)));
    expect(pressEnter()).toBe(true);
    expect(controller.getState().markdown).toBe("Te\n\nxt\n");
    expect(editor.view.state.doc.childCount).toBe(2);
    editor.destroy();
  });

  it("reconciles command-driven Markdown insertion into the visual view", () => {
    const controller = createEditor({
      markdown: "a\n",
      projector: createMarkdownProjector(),
      selection: { kind: "text", anchor: 1, head: 1 },
    });
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller });
    expect(editor.insertMarkdown("b")).toBe(true);
    expect(controller.getState().markdown).toBe("ab\n");
    expect(editor.view.state.doc.textContent).toBe("ab");
    editor.destroy();
  });

  it("maps visual selections through inline source spans instead of block delimiters", () => {
    const controller = createEditor({ markdown: "# Hello\n", projector: createMarkdownProjector() });
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller });

    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 6)));
    expect(controller.getState().selection).toEqual({ kind: "text", anchor: 7, head: 7 });

    controller.dispatch(new Transaction().setSelection({ kind: "text", anchor: 2, head: 2 }).withSource("external"));
    expect(editor.view.state.selection).toMatchObject({ anchor: 1, head: 1 });
    editor.destroy();
  });

  it("round-trips inline code from visual projection", () => {
    const projector = createMarkdownProjector();
    const source = "Use `value` here.\n";
    const parsed = projector.parse(source);
    const pm = documentToProseMirror(parsed.document);
    const visual = proseMirrorToDocument(pm, undefined);
    expect(projector.serialize(visual, source).markdown).toContain("`value`");
  });

  it("preserves table alignment and loose-list semantics through visual projection", () => {
    const source = "| Left | Right |\n| :--- | ---: |\n| A | B |\n\n- first\n\n- second\n";
    const parsed = parseMarkdown(source);
    const visual = documentToProseMirror(parsed.document);
    const roundTrip = proseMirrorToDocument(visual, visual);
    expect(roundTrip.content[0].attrs?.align).toEqual(["left", "right"]);
    expect(roundTrip.content[1].attrs?.spread).toBe(true);
  });

  it("does not retain stale raw source on visually edited nodes", () => {
    const parsed = parseMarkdown("Paragraph.\n");
    const before = documentToProseMirror(parsed.document);
    const state = EditorState.create({ schema: before.type.schema, doc: before });
    const after = state.apply(state.tr.insertText("Changed ", 1)).doc;
    const changed = proseMirrorToDocument(after, before);
    expect(changed.content[0].source).toMatchObject({ dirty: true });
    expect(changed.content[0].source).not.toHaveProperty("raw");
  });

  it("serializes top-level block deletion without retaining deleted source", () => {
    const source = "First.\n\nSecond.\n";
    const projector = createMarkdownProjector();
    const before = documentToProseMirror(projector.parse(source).document);
    const after = before.type.create(before.attrs, [before.child(1)]);
    const changed = proseMirrorToDocument(after, before);
    const output = projector.serialize(changed, source).markdown;
    expect(output).not.toContain("First.");
    expect(output).toContain("Second.");
  });

  it("serializes top-level block reordering without reusing stale source spans", () => {
    const source = "First.\n\nSecond.\n";
    const projector = createMarkdownProjector();
    const before = documentToProseMirror(projector.parse(source).document);
    const after = before.type.create(before.attrs, [before.child(1), before.child(0)]);
    const output = projector.serialize(proseMirrorToDocument(after, before), source).markdown;
    expect(output.indexOf("Second.")).toBeLessThan(output.indexOf("First."));
  });

  it("preserves unsupported inline source and reference links through nearby visual edits", () => {
    for (const source of [
      "before <custom-inline>inside</custom-inline> after\n",
      "[label][ref]\n\n[ref]: https://example.com\n",
    ]) {
      const projector = createMarkdownProjector({ dialect: "commonmark" });
      const parsed = projector.parse(source);
      const before = documentToProseMirror(parsed.document);
      const state = EditorState.create({ schema: before.type.schema, doc: before });
      const after = state.apply(state.tr.insertText("X", 1)).doc;
      const changed = proseMirrorToDocument(after, before);
      const output = projector.serialize(changed, source).markdown;
      if (source.includes("custom-inline")) expect(output).toContain("<custom-inline>inside</custom-inline>");
      else expect(output).toContain("[label][ref]");
    }
  });

  it("keeps extension identity and unsafe URLs inert in the visual model", () => {
    const callout = createDirectiveExtension({ name: "callout" });
    const extensionDocument = parseMarkdown(":::callout\nBody\n:::\n", { extensions: [commonmarkExtension, callout] }).document;
    const projected = documentToProseMirror(extensionDocument);
    expect(projected.firstChild?.type.name).toBe("extension_block");
    expect(projected.firstChild?.attrs.nodeType).toBe("directive-callout");
    expect(proseMirrorToDocument(projected, projected).content[0]).toMatchObject({ type: "directive-callout", text: "Body" });

    const unsafe = documentToProseMirror(parseMarkdown("[click](javascript:alert(1))\n").document);
    const link = unsafe.firstChild?.firstChild?.marks[0];
    expect(link?.attrs).toMatchObject({ blocked: true, href: "", sourceHref: "javascript:alert(1)" });
  });

  it("blocks unsafe link commands, inserts tables, and routes file drops to the host", async () => {
    const controller = createEditor({ markdown: "link", projector: createMarkdownProjector() });
    const target = document.createElement("div");
    document.body.append(target);
    const dropped: File[][] = [];
    const editor = createDomEditor({ target, controller, onFiles: (files) => { dropped.push([...files]); } });
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 1, 5)));
    expect(editor.setLink("java%0ascript:alert(1)")).toBe(false);
    expect(editor.setLink("https://example.com")).toBe(true);
    expect(editor.setLink("https://updated.example", "Updated")).toBe(true);
    expect(editor.view.state.doc.firstChild?.firstChild?.marks[0]?.attrs).toMatchObject({ href: "https://updated.example", title: "Updated" });
    expect(editor.insertTable(2, 2)).toBe(true);
    const file = new File(["x"], "x.txt", { type: "text/plain" });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
    target.querySelector(".ProseMirror")?.dispatchEvent(event);
    await Promise.resolve();
    expect(dropped).toEqual([[file]]);
    editor.destroy();
  });

  it("executes extension input rules and structured visual hooks in the DOM adapter", () => {
    const directive = createDirectiveExtension({ name: "note", label: "Note" });
    const rules = {
      name: "dom-rules",
      version: "1.0.0",
      preservation: { noEdit: "exact", edited: "semantic", unsupported: "opaque" } as const,
      inputRules: [{ name: "arrow", match: /->/, replace: () => "→" }],
    };
    const extensions = [commonmarkExtension, directive, rules];
    const controller = createEditor({ markdown: ":::note\nBody\n:::\n\nText\n", projector: createMarkdownProjector({ extensions }), extensions });
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller });
    expect(target.querySelector('[data-md-directive="note"]')?.textContent).toContain("Body");
    let handled = false;
    editor.view.someProp("handleTextInput", (handler) => {
      handled = handler(editor.view, editor.view.state.doc.content.size - 1, editor.view.state.doc.content.size - 1, "->");
      return handled;
    });
    expect(handled).toBe(true);
    expect(controller.getState().markdown).toContain("→");
    editor.destroy();
  });

  it("passes canonical source offsets to visual input rules", () => {
    let observed: { readonly source: string; readonly from: number; readonly to: number } | undefined;
    const rules = {
      name: "source-position-rule",
      version: "1.0.0",
      preservation: { noEdit: "exact", edited: "semantic", unsupported: "opaque" } as const,
      inputRules: [{
        name: "position",
        match: /x/,
        replace: (_match: RegExpMatchArray, input: { readonly source: string; readonly from: number; readonly to: number }) => {
          observed = input;
          return "X";
        },
      }],
    };
    const controller = createEditor({ markdown: "# Hello\n", projector: createMarkdownProjector({ extensions: [rules] }), extensions: [rules] });
    const target = document.createElement("div");
    const editor = createDomEditor({ target, controller });
    let handled = false;
    editor.view.someProp("handleTextInput", (handler) => {
      handled = handler(editor.view, 6, 6, "x");
      return handled;
    });

    expect(handled).toBe(true);
    expect(observed).toEqual({ text: "x", source: "# Hello\n", from: 7, to: 7 });
    expect(controller.getState().markdown).toBe("# HelloX\n");
    editor.destroy();
  });

  describe("visual edits against current source spans (SFN-56)", () => {
    const mount = (markdown: string) => {
      const controller = createEditor({ markdown, projector: createMarkdownProjector() });
      const target = document.createElement("div");
      document.body.append(target);
      const editor = createDomEditor({ target, controller });
      const view = editor.view;
      const select = (from: number, to = from) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      const selectEnd = () => view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      const type = (text: string) => view.dispatch(view.state.tr.insertText(text));
      const enter = () => view.someProp("handleKeyDown", (handler) => handler(view, new KeyboardEvent("keydown", { key: "Enter" })));
      return { controller, editor, view, target, select, selectEnd, type, enter, markdown: () => controller.getState().markdown };
    };

    // What the editor wrote before spans existed: the whole edited document serialized again.
    const wholeDocument = (original: string, view: { state: { doc: Parameters<typeof proseMirrorToDocument>[0] } }): string =>
      serializeMarkdown({ document: proseMirrorToDocument(view.state.doc), originalSource: original }).markdown;

    it("keeps consecutive typing at the start of a block exact", () => {
      const m = mount("abc\n");
      m.select(1);
      m.type("x");
      m.type("y");
      expect(m.markdown()).toBe("xyabc\n");
      expect(m.view.state.doc.textContent).toBe("xyabc");
      m.editor.destroy();
    });

    it("splits a block at any position without losing text", () => {
      for (const [position, markdown, blocks] of [[1, "Text\n", 2], [3, "Te\n\nxt\n", 2], [5, "Text\n", 2]] as const) {
        const m = mount("Text\n");
        m.select(position);
        expect(m.enter()).toBe(true);
        expect(m.markdown()).toBe(markdown);
        expect(m.view.state.doc.childCount).toBe(blocks);
        m.editor.destroy();
      }
    });

    it("keeps an empty paragraph from Enter until text is typed into it", () => {
      const m = mount("# Release notes\n\nBody.\n");
      m.select(14);
      m.enter();
      expect(m.markdown()).toBe("# Release notes\n\nBody.\n");
      expect(m.view.state.doc.childCount).toBe(3);
      m.type("New line");
      expect(m.markdown()).toBe("# Release notes\n\nNew line\n\nBody.\n");
      expect(m.view.state.doc.child(1).textContent).toBe("New line");
      m.editor.destroy();
    });

    it("removes the empty paragraph again when the typed edit is undone", () => {
      const m = mount("Text\n");
      m.select(5);
      m.enter();
      m.type("More");
      expect(m.markdown()).toBe("Text\n\nMore\n");
      expect(m.editor.run("undo")).toBe(true);
      expect(m.markdown()).toBe("Text\n");
      expect(m.view.state.doc.childCount).toBe(1);
      m.editor.destroy();
    });

    it("edits the intended paragraph in a quote that has an empty visual paragraph", () => {
      const m = mount("> abc\n>\n> def\n");
      m.select(2);
      expect(m.enter()).toBe(true);
      // The empty paragraph stays in the view only; the source keeps the quote's two paragraphs.
      expect(m.view.state.doc.toString()).toBe('doc(blockquote(paragraph, paragraph("abc"), paragraph("def")))');
      expect(m.markdown()).toBe("> abc\n>\n> def\n");
      m.select(5);
      expect(m.editor.insertMarkdown("X")).toBe(true);
      expect(m.markdown()).toContain("> aXbc\n");
      expect(m.markdown()).toContain("> def\n");
      m.editor.destroy();
    });

    it("keeps the next heading a heading when the block before it, and its indentation, are deleted", () => {
      const m = mount("  # first\n\n  # second\n");
      m.select(1, m.view.state.doc.child(0).nodeSize + 1);
      m.view.dispatch(m.view.state.tr.deleteSelection());
      expect(m.markdown()).toMatch(/^ {0,3}# second\n$/);
      expect(m.view.state.doc.childCount).toBe(1);
      expect(m.view.state.doc.child(0).type.name).toBe("heading");
      m.editor.destroy();
    });

    it("joins blocks without leaving the removed block's text behind", () => {
      const m = mount("abc\n\ndef\n");
      m.view.dispatch(m.view.state.tr.join(5));
      expect(m.markdown()).toBe("abcdef\n");
      expect(m.view.state.doc.childCount).toBe(1);
      m.editor.destroy();
    });

    it("deletes whole blocks from the Markdown", () => {
      for (const [from, to, expected] of [[3, 6, "a\n\nc\n"], [0, 3, "b\n\nc\n"], [6, 9, "a\n\nb\n"]] as const) {
        const m = mount("a\n\nb\n\nc\n");
        m.view.dispatch(m.view.state.tr.delete(from, to));
        expect(m.markdown()).toBe(expected);
        m.editor.destroy();
      }
      const all = mount("a\n\nb\n");
      all.view.dispatch(all.view.state.tr.delete(0, all.view.state.doc.content.size));
      expect(all.markdown()).toBe("");
      expect(all.view.state.doc.childCount).toBe(1);
      all.editor.destroy();
    });

    it("leaves untouched sibling blocks byte-for-byte", () => {
      const m = mount("_em_ and *more*\n\ntext\n\n- a\n- b\n");
      m.select(m.view.state.doc.child(0).nodeSize + 1);
      m.type("X");
      expect(m.markdown()).toBe("_em_ and *more*\n\nXtext\n\n- a\n- b\n");
      m.selectEnd();
      m.type("c");
      expect(m.markdown()).toBe("_em_ and *more*\n\nXtext\n\n- a\n- bc\n");
      m.editor.destroy();
    });

    it("adds a list item without rewriting the list's markers", () => {
      const m = mount("- [x] a\n- [ ] b\n");
      m.selectEnd();
      expect(m.enter()).toBe(true);
      m.type("Write the docs");
      expect(m.markdown()).toBe("- [x] a\n- [ ] b\n- [ ] Write the docs\n");
      m.editor.destroy();
    });

    describe("the mdfn.dev demo document (SFN-303)", () => {
      const demo = "# Release notes\n\nSelect some text and press **Bold**, or edit the Markdown directly.\n\n- [x] Parse CommonMark and GFM\n- [ ] Ship the first version\n\n> Edit either side and the other one follows.\n";
      const quote = "Edit either side and the other one follows.";
      const endOf = (m: ReturnType<typeof mount>, text: string): number => {
        let found = -1;
        m.view.state.doc.descendants((node, pos) => {
          if (node.isTextblock && node.textContent === text) found = pos + 1 + node.content.size;
          return true;
        });
        return found;
      };

      it("keeps the new quoted paragraph after Enter at the end of a quoted paragraph", () => {
        const m = mount(demo);
        m.select(endOf(m, quote));
        expect(m.enter()).toBe(true);
        expect(m.markdown()).toBe(demo);
        expect(m.view.state.doc.lastChild!.toString()).toBe(`blockquote(paragraph("${quote}"), paragraph)`);
        m.type("More quote");
        expect(m.view.state.doc.lastChild!.toString()).toBe(`blockquote(paragraph("${quote}"), paragraph("More quote"))`);
        expect(m.markdown()).toBe(`${demo.slice(0, -1)}\n>\n> More quote\n`);
        m.editor.destroy();
      });

      it("splits a quoted paragraph in two on Enter in the middle", () => {
        const m = mount("> abcd\n");
        m.select(4);
        expect(m.enter()).toBe(true);
        expect(m.view.state.doc.toString()).toBe('doc(blockquote(paragraph("ab"), paragraph("cd")))');
        expect(m.markdown()).toBe("> ab\n>\n> cd\n");
        m.editor.destroy();
      });

      it("removes the quoted paragraph again when the typed text is undone", () => {
        const m = mount("> abc\n");
        m.select(5);
        m.enter();
        m.type("More");
        expect(m.markdown()).toBe("> abc\n>\n> More\n");
        expect(m.editor.run("undo")).toBe(true);
        expect(m.markdown()).toBe("> abc\n");
        expect(m.view.state.doc.toString()).toBe('doc(blockquote(paragraph("abc")))');
        m.editor.destroy();
      });

      it("inserts Markdown at the caret of a new quoted paragraph as a quoted paragraph", () => {
        const m = mount("> abc\n");
        m.select(5);
        m.enter();
        expect(m.editor.insertMarkdown("**bold**")).toBe(true);
        expect(m.markdown()).toBe("> abc\n>\n> **bold**\n");
        m.editor.destroy();
      });

      it("replaces a selection that starts in the new quoted paragraph when Markdown is inserted", () => {
        const m = mount("> abc\n>\n> def\n");
        m.select(5);
        m.enter();
        const doc = m.view.state.doc;
        let from = -1;
        let to = -1;
        doc.descendants((node, pos) => {
          if (node.isTextblock && node.content.size === 0) from = pos + 1;
          if (node.isTextblock && node.textContent === "def") to = pos + 3;
          return true;
        });
        m.select(from, to);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown()).toBe("> abc\n>\n> Xf\n");
        m.editor.destroy();
      });

      it("keeps the indentation of the block after an inserted paragraph, and CRLF line endings", () => {
        const indented = mount("   # a\n");
        indented.view.dispatch(indented.view.state.tr.insert(0, mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("new"))));
        expect(indented.markdown()).toBe("new\n\n   # a\n");
        indented.editor.destroy();
        const crlf = mount("# a\r\nb\r\n");
        const first = mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("first"));
        const second = mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("second"));
        crlf.view.dispatch(crlf.view.state.tr.insert(crlf.view.state.doc.child(0).nodeSize, mdfnSchema.nodes.blockquote.create(null, [first, second])));
        expect(crlf.markdown()).toBe("# a\r\n\r\n> first\r\n>\r\n> second\r\n\r\nb\r\n");
        crlf.editor.destroy();
      });

      it("inserts a paragraph above a list without touching the list", () => {
        const m = mount(demo);
        const caret = endOf(m, "Select some text and press Bold, or edit the Markdown directly.");
        m.select(caret);
        m.enter();
        m.type("New para");
        const paragraph = "Select some text and press **Bold**, or edit the Markdown directly.\n\n";
        expect(m.markdown()).toBe(demo.replace(paragraph, `${paragraph}New para\n\n`));
        m.editor.destroy();
      });

      it("keeps `-` markers when a paragraph is added and then a list item", () => {
        const m = mount(demo);
        m.select(endOf(m, "Select some text and press Bold, or edit the Markdown directly."));
        m.enter();
        m.type("New para");
        m.select(endOf(m, "Ship the first version"));
        expect(m.enter()).toBe(true);
        m.type("Third");
        expect(m.markdown()).toContain("- [x] Parse CommonMark and GFM\n- [ ] Ship the first version\n- [ ] Third\n");
        expect(m.markdown()).not.toMatch(/^\* /m);
        m.editor.destroy();
      });

      it("keeps `-` markers when a list item is added and then a paragraph", () => {
        const m = mount(demo);
        m.select(endOf(m, "Ship the first version"));
        m.enter();
        m.type("Third");
        m.select(endOf(m, "Select some text and press Bold, or edit the Markdown directly."));
        m.enter();
        m.type("New para");
        expect(m.markdown()).toContain("New para\n\n- [x] Parse CommonMark and GFM\n- [ ] Ship the first version\n- [ ] Third\n");
        m.editor.destroy();
      });
    });

    it("keeps stored marks across the controller update", () => {
      const m = mount("plain\n");
      m.select(6);
      expect(m.editor.run("bold")).toBe(true);
      m.type("x");
      expect(m.markdown()).toBe("plain**x**\n");
      m.type("y");
      expect(m.markdown()).toBe("plain**xy**\n");
      m.editor.destroy();
    });

    it("does not re-create the edited block's DOM, so composition is not interrupted", () => {
      const m = mount("one\n\ntwo\n");
      const paragraph = m.target.querySelector("p");
      m.select(4);
      m.type("1");
      m.type("2");
      expect(m.target.querySelector("p")).toBe(paragraph);
      expect(m.markdown()).toBe("one12\n\ntwo\n");
      m.editor.destroy();
    });

    it("does not duplicate content when a parsed paragraph projects to an empty block", () => {
      const m = mount("A\n\n[](https://x.example)\n\nB\n");
      m.selectEnd();
      m.type("x");
      m.type("y");
      expect(m.markdown()).toBe("A\n\n[](https://x.example)\n\nBxy\n");
      m.editor.destroy();
    });

    it("records no history entry or unsaved state for an empty paragraph from Enter", () => {
      const m = mount("A\n");
      m.select(2);
      m.enter();
      expect(m.controller.getState().dirty).toBe(false);
      expect(m.controller.canUndo()).toBe(false);
      m.controller.markSaved();
      m.type("More");
      expect(m.markdown()).toBe("A\n\nMore\n");
      m.editor.destroy();
    });

    it("inserts Markdown at the caret's source position once a view-only paragraph is committed", () => {
      const m = mount("Text\n");
      m.select(5);
      m.enter();
      expect(m.editor.insertMarkdown("More")).toBe(true);
      expect(m.markdown()).toBe("TextMore\n");
      m.editor.destroy();
    });

    it("serializes added and removed blocks like a whole-document serialization", () => {
      const para = () => mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("new"));
      const cases: [string, (m: ReturnType<typeof mount>) => void][] = [
        ["# a\nb\n", (m) => m.view.dispatch(m.view.state.tr.insert(m.view.state.doc.child(0).nodeSize, para()))],
        ["a\n# divider\nb\n", (m) => m.view.dispatch(m.view.state.tr.delete(3, 3 + m.view.state.doc.child(1).nodeSize))],
        ["a\n:::note\nbody\n:::\nb\n", (m) => m.view.dispatch(m.view.state.tr.delete(3, 3 + m.view.state.doc.child(1).nodeSize))],
      ];
      for (const [original, edit] of cases) {
        const m = mount(original);
        edit(m);
        expect(m.markdown()).toBe(wholeDocument(original, m.view));
        m.editor.destroy();
      }
    });

    it("inserts a block into a file with CRLF line endings using the file's line endings", () => {
      const m = mount("# a\r\nb\r\n");
      m.view.dispatch(m.view.state.tr.insert(m.view.state.doc.child(0).nodeSize, mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("new"))));
      expect(m.markdown()).toBe("# a\r\n\r\nnew\r\n\r\nb\r\n");
      m.editor.destroy();
    });

    it("keeps a block-type change in place and separate from its neighbours", () => {
      const retyped = mount("# a\nb\n");
      retyped.select(2);
      retyped.editor.run("paragraph");
      expect(retyped.markdown()).toBe("a\n\nb\n");
      retyped.editor.destroy();
    });

    it("does not touch the gap after an edited block of the same type", () => {
      const m = mount("# Title\nText\n");
      m.select(6);
      m.type("x");
      expect(m.markdown()).toBe("# Titlex\nText\n");
      m.editor.destroy();
      const retyped = mount("a\n# b\n");
      retyped.select(retyped.view.state.doc.child(0).nodeSize + 1);
      retyped.editor.run("paragraph");
      expect(retyped.markdown()).toBe("a\n\nb\n");
      retyped.editor.destroy();
    });

    it("keeps an untouched empty-projecting paragraph when neighbours change together", () => {
      const m = mount("A\n\n[](https://x.example)\n\nB\n");
      m.select(1);
      m.type("X");
      m.selectEnd();
      m.type("Y");
      expect(m.markdown()).toBe("XA\n\n[](https://x.example)\n\nBY\n");
      const all = mount("A\n\n[](https://x.example)\n\nB\n");
      const tr = all.view.state.tr.insertText("Q", 1);
      all.view.dispatch(tr.insertText("R", tr.mapping.map(all.view.state.doc.content.size - 1)));
      expect(all.markdown()).toBe("QA\n\n[](https://x.example)\n\nBR\n");
      m.editor.destroy();
      all.editor.destroy();
    });

    it("keeps an existing empty-projecting paragraph when Enter adds a view-only one before it", () => {
      const m = mount("A\n\n[](https://x.example)\n\nB\n");
      m.select(2);
      m.enter();
      m.type("new");
      expect(m.markdown()).toBe("A\n\nnew\n\n[](https://x.example)\n\nB\n");
      m.editor.destroy();
    });

    it("keeps an empty-label link's source through every edit around it", () => {
      const link = "[](https://x.example)";
      const typed = mount(`A\n\n${link}\n\nB\n`);
      typed.select(typed.view.state.doc.child(0).nodeSize + 1);
      typed.type("X");
      expect(typed.markdown()).toBe(`A\n\nX${link}\n\nB\n`);
      typed.editor.destroy();
      const both = mount(`A\n\n${link}\n\nB\n`);
      both.select(2);
      both.enter();
      both.type("new");
      both.selectEnd();
      both.type("!");
      expect(both.markdown()).toBe(`A\n\nnew\n\n${link}\n\nB!\n`);
      both.editor.destroy();
    });

    it("deletes the block the transaction deleted when equal blocks differ only in source syntax", () => {
      const m = mount("_same_\n\n*same*\n");
      m.view.dispatch(m.view.state.tr.delete(0, m.view.state.doc.child(0).nodeSize));
      expect(m.markdown()).toBe("*same*\n");
      m.editor.destroy();
    });

    it("keeps blocks separate in files with mixed line endings", () => {
      const m = mount("a\r# b\n");
      m.select(m.view.state.doc.child(0).nodeSize + 1);
      m.editor.run("paragraph");
      expect(m.controller.getState().document.content.length).toBe(2);
      m.editor.destroy();
    });

    it("does not carry an old heading's indentation into a retyped code block", () => {
      const m = mount("   # code\n");
      m.select(2);
      m.editor.run("code-block");
      expect(m.controller.getState().document.content[0]).toMatchObject({ type: "codeBlock", text: "code" });
      m.editor.destroy();
    });

    it("closes an unclosed code fence before inserting a block after it", () => {
      const m = mount("```js\nconst a = 1\n");
      const originalText = m.controller.getState().document.content[0].text;
      m.view.dispatch(m.view.state.tr.insert(m.view.state.doc.content.size, mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("Outside"))));
      const content = m.controller.getState().document.content;
      expect(content.map((node) => node.type)).toEqual(["codeBlock", "paragraph"]);
      expect(content[0].text).toBe(originalText);
      m.editor.destroy();
    });

    it("separates several blocks inserted at once", () => {
      const para = (text: string) => mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text(text));
      const empty = mount("");
      empty.view.dispatch(empty.view.state.tr.replaceWith(0, empty.view.state.doc.content.size, [para("One"), para("Two")]));
      expect(empty.markdown()).toBe("One\n\nTwo\n");
      empty.editor.destroy();
      const fenced = mount("```js\nconst a = 1\n");
      fenced.view.dispatch(fenced.view.state.tr.insert(fenced.view.state.doc.content.size, [para("One"), para("Two")]));
      expect(fenced.controller.getState().document.content.map((node) => node.type)).toEqual(["codeBlock", "paragraph", "paragraph"]);
      fenced.editor.destroy();
    });

    it("maps a caret next to an empty-label link atom to the link's source boundary", () => {
      const m = mount("[](https://example.test)abc\n");
      m.select(2);
      expect(m.editor.insertMarkdown("X")).toBe(true);
      expect(m.markdown()).toBe("[](https://example.test)Xabc\n");
      expect(m.view.state.doc.firstChild?.firstChild?.type.spec.leafText?.(m.view.state.doc.firstChild.firstChild)).toBe("[](https://example.test)");
      m.editor.destroy();
    });

    it("uses the transaction to pick survivors inside a changed region", () => {
      const m = mount("P\n\n_same_\n\n*same*\n\nQ\n");
      const doc = m.view.state.doc;
      const secondStart = doc.child(0).nodeSize;
      const tr = m.view.state.tr.insertText("Q2", doc.content.size - 2);
      tr.delete(tr.mapping.map(secondStart), tr.mapping.map(secondStart + doc.child(1).nodeSize));
      tr.insertText("!", 2);
      m.view.dispatch(tr);
      expect(m.markdown()).toBe("P!\n\n*same*\n\nQ2Q\n");
      m.editor.destroy();
    });

    it("closes an unclosed fence before Markdown is inserted at a view-only paragraph", () => {
      const m = mount("```js\nconst a = 1\n");
      m.selectEnd();
      m.view.someProp("handleKeyDown", (handler) => handler(m.view, new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true })));
      expect(m.editor.insertMarkdown("Outside")).toBe(true);
      expect(m.markdown()).toBe("```js\nconst a = 1Outside\n```\n");
      m.editor.destroy();
    });

    it("keeps the original of an identical block pasted before an emphasized one", () => {
      const m = mount("_same_\n");
      const pasted = mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("same", [mdfnSchema.marks.em.create()]));
      m.view.dispatch(m.view.state.tr.insert(0, pasted));
      expect(m.markdown()).toBe("_same_\n\n*same*\n");
      m.editor.destroy();
    });

    it("keeps an inserted block out of an unclosed directive when an extension owns the syntax", () => {
      const note = createDirectiveExtension({ name: "note", label: "Note" });
      const extensions = [commonmarkExtension, note];
      const controller = createEditor({ markdown: ":::note\nbody\n", projector: createMarkdownProjector({ extensions }), extensions });
      const editor = createDomEditor({ target: document.createElement("div"), controller });
      const v = editor.view;
      v.dispatch(v.state.tr.insert(v.state.doc.content.size, mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("Outside"))));
      expect(controller.getState().document.content.length).toBe(2);
      editor.destroy();
    });

    describe("cases outside the exact mapping fall back to whole-document serialization", () => {
      it("drops a link atom whose reference definition was deleted, so later inserts land at the right offset", () => {
        const m = mount("[][ref]abc\n\n[ref]: https://example.test\n");
        m.view.dispatch(m.view.state.tr.delete(m.view.state.doc.child(0).nodeSize, m.view.state.doc.content.size));
        let atoms = 0;
        m.view.state.doc.descendants((node) => { if (node.type === mdfnSchema.nodes.opaque_inline) atoms += 1; });
        expect(atoms).toBe(0);
        m.select(1 + "[][ref]".length);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown()).toBe("[][ref]Xabc\n");
        m.editor.destroy();
      });

      it("serializes a deletion that merges two lists like a whole document", () => {
        const original = "_keep_\n\n+ a\n\nx\n\n+ b\n";
        const m = mount(original);
        const doc = m.view.state.doc;
        const start = doc.child(0).nodeSize + doc.child(1).nodeSize;
        m.view.dispatch(m.view.state.tr.delete(start, start + doc.child(2).nodeSize));
        expect(m.markdown()).toBe(wholeDocument(original, m.view));
        m.editor.destroy();
      });

      it("serializes Enter plus an edit of a later block in one transaction like a whole document", () => {
        const original = "A\n\n__B__\n\nC\n";
        const m = mount(original);
        m.select(2);
        m.enter();
        const doc = m.view.state.doc;
        const tr = m.view.state.tr.insertText("Q", doc.child(0).nodeSize + 1);
        tr.insertText("!", tr.doc.content.size - 1);
        m.view.dispatch(tr);
        expect(m.markdown()).toBe(wholeDocument(original, m.view));
        expect(m.view.state.doc.textContent).toContain("Q");
        m.editor.destroy();
      });

      it("commits a view-only paragraph before inserting next to an opener-only fence", () => {
        const m = mount("```\n");
        m.selectEnd();
        m.view.someProp("handleKeyDown", (handler) => handler(m.view, new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true })));
        expect(m.editor.insertMarkdown("Outside")).toBe(true);
        expect(m.markdown()).toContain("Outside");
        expect(m.controller.getState().document.content.map((node) => node.type)).toContain("codeBlock");
        m.editor.destroy();
      });

      it("keeps a front-matter-looking snippet editable after a leading +++ line", () => {
        const m = mount("+++\n");
        m.selectEnd();
        m.enter();
        expect(m.editor.insertMarkdown("Title\n\n+++\n")).toBe(true);
        expect(m.controller.getState().document.content.map((node) => node.type)).not.toContain("opaque");
        expect(m.markdown()).toContain("Title");
        m.editor.destroy();
      });

      it("places the caret after each inserted snippet, even when it repeats a closing fence", () => {
        const m = mount("~~~\ncode\n");
        m.selectEnd();
        m.view.someProp("handleKeyDown", (handler) => handler(m.view, new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true })));
        expect(m.editor.insertMarkdown("~~")).toBe(true);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown()).toBe("```\ncode~~X\n```\n");
        m.editor.destroy();
      });

      it("closes an unclosed directive when a view-only paragraph follows it, then inserts after it", () => {
        const note = createDirectiveExtension({ name: "note", label: "Note" });
        const extensions = [commonmarkExtension, note];
        const controller = createEditor({ markdown: ":::note\nbody\n", projector: createMarkdownProjector({ extensions }), extensions });
        const editor = createDomEditor({ target: document.createElement("div"), controller });
        editor.view.dispatch(editor.view.state.tr.setSelection(Selection.atEnd(editor.view.state.doc)));
        editor.view.someProp("handleKeyDown", (handler) => handler(editor.view, new KeyboardEvent("keydown", { key: "Enter" })));
        expect(editor.view.state.doc.childCount).toBe(2);
        expect(editor.insertMarkdown("Outside")).toBe(true);
        const markdown = controller.getState().markdown;
        expect(markdown.startsWith(":::note Note\nbody\n:::\n")).toBe(true);
        expect(markdown).toContain("Outside");
        editor.destroy();
      });

      it("keeps list markers and emphasis when only the text of a block is deleted", () => {
        const m = mount("_keep_\n\n+ a\n\nx\n\n+ b\n");
        const doc = m.view.state.doc;
        const start = doc.child(0).nodeSize + doc.child(1).nodeSize;
        m.view.dispatch(m.view.state.tr.delete(start + 1, start + 2));
        expect(m.markdown()).toContain("_keep_");
        expect(m.markdown()).toContain("+ a");
        expect(m.markdown()).not.toContain("*keep*");
        m.editor.destroy();
      });

      it("drops a reference link whose definition was deleted and inserts at the right offset", () => {
        const m = mount("[go][ref]abc\n\n[ref]: https://example.test\n");
        m.view.dispatch(m.view.state.tr.delete(m.view.state.doc.child(0).nodeSize, m.view.state.doc.content.size));
        expect(m.view.state.doc.firstChild?.textContent).toBe("[go][ref]abc");
        m.select(1 + "[go][ref]".length);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown()).toBe("[go][ref]Xabc\n");
        m.editor.destroy();
      });

      it("follows a selection another subscriber sets while the selection is published", () => {
        const m = mount("ab\n\ncd\n");
        let armed = false;
        let moved = false;
        m.controller.subscribe((change) => {
          if (!armed || moved || change.source !== "visual:selection") return;
          moved = true;
          m.controller.dispatch(new Transaction().setSelection({ kind: "text", anchor: 7, head: 7 }).withSource("command:other"));
        });
        m.select(3);
        armed = true;
        m.type("x");
        m.type("y");
        expect(m.markdown()).toBe("abx\n\ncdy\n");
        m.editor.destroy();
      });

      it("drops a reference link whose definition was deleted even when another link shares its target", () => {
        const m = mount("[go][gone]abc [stay][keep]\n\n[gone]: https://same.test\n[keep]: https://same.test\n");
        const doc = m.view.state.doc;
        m.view.dispatch(m.view.state.tr.delete(doc.child(0).nodeSize, doc.child(0).nodeSize + doc.child(1).nodeSize));
        expect(m.view.state.doc.firstChild?.textContent.startsWith("[go][gone]abc")).toBe(true);
        m.select(1 + "[go][gone]".length);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown().startsWith("[go][gone]Xabc")).toBe(true);
        m.editor.destroy();
      });

      it("drops an image reference whose definition was deleted", () => {
        const m = mount("![go][ref]abc\n\n[ref]: https://example.test/a.png\n");
        m.view.dispatch(m.view.state.tr.delete(m.view.state.doc.child(0).nodeSize, m.view.state.doc.content.size));
        expect(m.view.state.doc.firstChild?.textContent).toBe("![go][ref]abc");
        m.select(1 + "![go][ref]".length);
        expect(m.editor.insertMarkdown("X")).toBe(true);
        expect(m.markdown()).toBe("![go][ref]Xabc\n");
        m.editor.destroy();
      });

      it("tells apart a link that moved to another paragraph at the same offset", () => {
        const link = mdfnSchema.marks.link.create({ href: "https://example.test" });
        const paragraph = (marked: boolean) => mdfnSchema.nodes.paragraph.create(null, mdfnSchema.text("go", marked ? [link] : []));
        const first = mdfnSchema.nodes.doc.create(null, [paragraph(true), paragraph(false)]);
        const second = mdfnSchema.nodes.doc.create(null, [paragraph(false), paragraph(true)]);
        expect(inlineSignature(first)).not.toBe(inlineSignature(second));
        expect(inlineSignature(first)).toBe(inlineSignature(mdfnSchema.nodes.doc.create(null, [paragraph(true), paragraph(false), mdfnSchema.nodes.paragraph.create()])));
      });

      it("keeps the caret a transaction sets when the view is rebuilt from the source", () => {
        const m = mount("* a\n\nx\n\n* b\n\nz\n");
        m.selectEnd();
        const doc = m.view.state.doc;
        const start = doc.child(0).nodeSize;
        const tr = m.view.state.tr.delete(start, start + doc.child(1).nodeSize);
        tr.setSelection(TextSelection.create(tr.doc, 4));
        m.view.dispatch(tr);
        m.type("Y");
        expect(m.markdown()).toContain("aY");
        expect(m.markdown()).not.toContain("zY");
        m.editor.destroy();
      });

      it("does not let inserted Markdown complete front matter with a leading thematic break", () => {
        const m = mount("---\n");
        m.selectEnd();
        m.enter();
        expect(m.editor.insertMarkdown("\n\nTitle\n\n---\n")).toBe(true);
        const types = m.controller.getState().document.content.map((node) => node.type);
        expect(types).not.toContain("opaque");
        expect(types).toContain("paragraph");
        m.editor.destroy();
      });

      it("keeps a source edit another subscriber makes while the selection is published", () => {
        const m = mount("a\n");
        let replaced = false;
        m.controller.subscribe((change) => {
          if (replaced || change.source !== "visual:selection") return;
          replaced = true;
          m.controller.dispatch(new Transaction().replaceSource(0, 1, "X").withSource("command:other"));
        });
        m.select(2);
        m.type("b");
        m.type("c");
        expect(m.markdown()).toBe("Xbc\n");
        m.editor.destroy();
      });
    });

    it("does not turn the next blocks into front matter when the first block is deleted", () => {
      const m = mount("Intro\n\n---\n\nTitle\n\n---\n");
      m.view.dispatch(m.view.state.tr.delete(0, m.view.state.doc.child(0).nodeSize));
      const types = m.controller.getState().document.content.map((node) => node.type);
      expect(types).toEqual(["thematicBreak", "paragraph", "thematicBreak"]);
      m.editor.destroy();
    });

    it("keeps a pending paragraph next to an empty-projecting link paragraph, and leaves a read-only view alone", () => {
      const m = mount("A\n\n[](https://x.example)\n\nB\n");
      m.selectEnd();
      m.enter();
      expect(m.view.state.doc.childCount).toBe(4);
      m.editor.setReadOnly(true);
      m.type("zzz");
      expect(m.markdown()).toBe("A\n\n[](https://x.example)\n\nB\n");
      m.editor.destroy();
    });

    it("writes a newly inserted opaque block verbatim, even over the whole document", () => {
      const raw = "<div>raw</div>";
      const opaque = () => mdfnSchema.nodes.opaque_block.create({ syntax: "html", raw });
      const beside = mount("a\n\nb\n");
      beside.view.dispatch(beside.view.state.tr.insert(3, opaque()));
      expect(beside.markdown()).toBe(`a\n\n${raw}\n\nb\n`);
      beside.editor.destroy();
      const whole = mount("a\n\nb\n");
      whole.view.dispatch(whole.view.state.tr.replaceWith(0, whole.view.state.doc.content.size, opaque()));
      expect(whole.markdown()).toBe(`${raw}\n`);
      whole.editor.destroy();
    });
  });
});
