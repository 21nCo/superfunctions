import assert from "node:assert/strict";
import { test } from "node:test";
import { clipsPaint, escapesClip, inspectVisualDom } from "./visual.mjs";

const readStyle = (node) => ({ display: "block", position: "static", ...node.style });

// Links a chain of styles from the outermost ancestor to the innermost element, and returns the nodes in that order.
function chain(...styles) {
  const nodes = [];
  for (const style of styles) nodes.push({ style, parentElement: nodes.at(-1) ?? null });
  return nodes;
}

const relative = { position: "relative" };
const absolute = { position: "absolute" };
const boxless = { display: "contents", position: "relative" };

for (const [name, styles, clipIndex, expected] of [
  ["an absolute child anchored outside the clip escapes past a box-less wrapper", [relative, {}, boxless, absolute], 1, true],
  ["an absolute child of a box-less wrapper stays in a positioned clip", [relative, relative, boxless, absolute], 1, false],
  ["a positioned wrapper with a box still anchors its absolute child inside the clip", [relative, {}, relative, absolute], 1, false],
  ["a positioned ancestor beyond a box-less wrapper still anchors the child inside the clip", [relative, {}, relative, boxless, absolute], 1, false],
  ["a box-less fixed or absolute wrapper does not take its in-flow child out of the clip", [relative, {}, { display: "contents", position: "fixed" }, { display: "contents", position: "absolute" }, {}], 1, false],
  ["a transformed clip anchors the absolute child of a box-less wrapper", [relative, { transform: "matrix(1, 0, 0, 1, 0, 0)" }, boxless, absolute], 1, false],
  ["a transformed box inside the clip anchors the absolute child of a box-less wrapper", [relative, {}, { transform: "matrix(1, 0, 0, 1, 0, 0)" }, boxless, absolute], 1, false],
  ["a transform on a box-less wrapper does not anchor its absolute child", [relative, {}, { ...boxless, transform: "matrix(1, 0, 0, 1, 0, 0)" }, absolute], 1, true],
  ["a transform on an inline wrapper does not anchor its absolute child", [relative, {}, { display: "inline", transform: "matrix(1, 0, 0, 1, 0, 0)" }, absolute], 1, true],
  ["a filter on an inline wrapper anchors its absolute child inside the clip", [relative, {}, { display: "inline", filter: "blur(1px)" }, absolute], 1, false],
  ["layout containment on the clip anchors the absolute child", [relative, { contain: "layout" }, boxless, absolute], 1, false],
  ["size containment on the clip does not anchor the absolute child", [relative, { contain: "size" }, boxless, absolute], 1, true],
  ["a will-change transform on the clip anchors the absolute child", [relative, { willChange: "opacity, transform" }, boxless, absolute], 1, false],
  ["layout containment on a table row does not anchor its absolute child", [relative, {}, { display: "table-row", contain: "layout" }, { display: "table-cell" }, absolute], 1, true],
  ["paint containment on a table row group does not anchor its absolute child", [relative, {}, { display: "table-row-group", contain: "paint" }, { display: "table-row" }, { display: "table-cell" }, absolute], 1, true],
  ["layout containment on a table cell anchors its absolute child inside the clip", [relative, {}, { display: "table-row" }, { display: "table-cell", contain: "layout" }, absolute], 1, false],
  ["a transform on a table row anchors its absolute child inside the clip", [relative, {}, { display: "table-row", transform: "matrix(1, 0, 0, 1, 0, 0)" }, { display: "table-cell" }, absolute], 1, false],
  ["a transform on a ruby box does not anchor its absolute child", [relative, {}, { display: "ruby", transform: "matrix(1, 0, 0, 1, 0, 0)" }, absolute], 1, true],
  ["a fixed child escapes the clip", [relative, relative, { position: "fixed" }], 1, true],
]) {
  test(name, () => {
    const nodes = chain(...styles);
    assert.equal(escapesClip(nodes.at(-1), nodes[clipIndex], readStyle), expected);
  });
}

for (const [style, expected] of [
  [{ contain: "paint" }, true],
  [{ contain: "content" }, true],
  [{ contain: "strict" }, true],
  [{ contentVisibility: "auto" }, true],
  [{ display: "table-cell", contain: "paint" }, true],
  [{ contain: "layout" }, false],
  [{ contain: "none", contentVisibility: "visible" }, false],
  [{ display: "table-row", contain: "paint" }, false],
  [{ display: "inline", contain: "paint" }, false],
  [{ display: "contents", contain: "paint" }, false],
]) {
  test(`paint containment ${expected ? "clips" : "does not clip"} with ${JSON.stringify(style)}`, () => {
    assert.equal(clipsPaint(readStyle({ style })), expected);
  });
}

test("the page script judges a box escaping past a box-less wrapper on its whole box", async (t) => {
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const clipsWith = async (wrapper, clipStyle = {}, outer = {}, outerWidth = 300) => {
    const [, scroller, , child] = chain({ ...relative, ...outer }, { overflowX: "auto", ...clipStyle }, wrapper, absolute).map((node, index) => {
      const right = [outerWidth, 300, 300, 400][index];
      return Object.assign(node, {
        getBoundingClientRect: () => ({ left: 0, x: 0, right, width: right, top: 0, y: 0, bottom: 50, height: 50 }),
        offsetWidth: right, offsetHeight: 50, clientLeft: 0, clientTop: 0, clientWidth: right, clientHeight: 50,
        scrollWidth: 400, scrollHeight: 50, scrollLeft: 0, scrollTop: 0, childNodes: [], tagName: "DIV", getAttribute: () => null,
      });
    });
    for (const node of [scroller.parentElement, scroller, child.parentElement, child]) node.closest = () => (node.parentElement ? scroller : null);
    globalThis.window = {
      innerWidth: 300,
      innerHeight: 600,
      getComputedStyle: (node) => ({ overflowX: "visible", overflowY: "visible", direction: "ltr", getPropertyValue: () => "", ...readStyle(node) }),
    };
    globalThis.document = {
      documentElement: { scrollHeight: 600 },
      body: { scrollHeight: 600 },
      querySelectorAll: (selector) => (selector.startsWith("[data-uifn-component]") ? [child] : []),
    };
    // Playwright sends the page function as source with JSON-like arguments, so nothing from the module's scope reaches it.
    const evaluate = async (fn, args) => new Function(`return (${fn});`)()(structuredClone(args));
    return !(await inspectVisualDom({ evaluate })).clipping.ok;
  };
  assert.equal(await clipsWith(boxless), true);
  assert.equal(await clipsWith(relative), false);
  assert.equal(await clipsWith(boxless, { transform: "matrix(1, 0, 0, 1, 0, 0)" }), false);
  assert.equal(await clipsWith({ display: "table-row", contain: "layout" }), true);
  // An anchor that also clips paint cuts the box before the scroller can reveal it, and so does one around the scroller.
  assert.equal(await clipsWith({ contain: "layout" }), false);
  assert.equal(await clipsWith({ contain: "paint" }), true);
  assert.equal(await clipsWith(relative, {}, {}, 200), false);
  assert.equal(await clipsWith(relative, {}, { contain: "paint" }, 200), true);
});
