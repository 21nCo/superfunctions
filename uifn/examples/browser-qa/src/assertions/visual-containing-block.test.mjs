import assert from "node:assert/strict";
import { test } from "node:test";
import { escapesClip, inspectVisualDom } from "./visual.mjs";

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
  ["a fixed child escapes the clip", [relative, relative, { position: "fixed" }], 1, true],
]) {
  test(name, () => {
    const nodes = chain(...styles);
    assert.equal(escapesClip(nodes.at(-1), nodes[clipIndex], readStyle), expected);
  });
}

test("the page script judges a box escaping past a box-less wrapper on its whole box", async (t) => {
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const clipsWith = async (wrapper) => {
    const [, scroller, , child] = chain(relative, { overflowX: "auto" }, wrapper, absolute).map((node, index) => {
      const right = index === 3 ? 400 : 300;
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
});
