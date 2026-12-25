const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { FixtureShape, FixtureTurned, PlainMark } = require("./compiled/generated/index.js");
const { Icon: SpriteIcon } = require("./compiled/sprite/Icon.js");

const { window } = new JSDOM();
global.window = window;
global.document = window.document;
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
global.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = require("react-dom/client");

assert.equal(React.version.split(".")[0], process.argv[2]);

function render(element, options) {
  const template = document.createElement("template");
  template.innerHTML = renderToStaticMarkup(element, options);
  return template.content;
}

const plain = render(React.createElement(PlainMark, { tabIndex: 0, children: "ignored content" })).querySelector("svg");
assert.equal(plain.getAttribute("width"), "1em");
assert.equal(plain.getAttribute("height"), "1em");
assert.equal(plain.getAttribute("aria-hidden"), "true");
assert.equal(plain.getAttribute("focusable"), "false");
assert.equal(plain.getAttribute("tabindex"), null);
assert.equal(plain.textContent, "");
assert.equal(plain.querySelector("title"), null);

const title = 'Example </title> & "details"';
const titled = render(React.createElement(PlainMark, {
  size: 24,
  title,
  tabIndex: 0,
  className: "icon",
  "data-example": "passed",
})).querySelector("svg");
assert.equal(titled.getAttribute("width"), "24");
assert.equal(titled.getAttribute("height"), "24");
assert.equal(titled.getAttribute("role"), "img");
assert.equal(titled.getAttribute("aria-hidden"), null);
assert.equal(titled.getAttribute("focusable"), null);
assert.equal(titled.getAttribute("tabindex"), "0");
assert.equal(titled.getAttribute("class"), "icon");
assert.equal(titled.getAttribute("data-example"), "passed");
assert.equal(titled.querySelector("title").textContent, title);
assert.equal(titled.querySelector("title").firstElementChild, null);

const sprite = render(React.createElement(SpriteIcon, {
  name: "fixture-shape", size: 32, title, tabIndex: 0, className: "icon", viewBox: "0 0 48 48",
})).querySelector("svg");
assert.equal(sprite.getAttribute("width"), "32");
assert.equal(sprite.getAttribute("viewBox"), "0 0 48 48");
assert.equal(sprite.getAttribute("class"), "icon");
assert.equal(sprite.getAttribute("role"), "img");
assert.equal(sprite.getAttribute("aria-hidden"), null);
assert.equal(sprite.getAttribute("tabindex"), "0");
assert.equal(sprite.querySelector("title").textContent, title);
assert.equal(sprite.querySelector("use").getAttribute("href"), "/assets/icons.svg?v=2#fixture-shape");
assert.equal(sprite.querySelector("use").getAttribute("width"), "16");
assert.equal(sprite.querySelector("use").getAttribute("height"), "24");

const spriteDecorative = render(React.createElement(SpriteIcon, {
  name: "plain-mark", tabIndex: 0, children: "ignored", dangerouslySetInnerHTML: { __html: "ignored" },
})).querySelector("svg");
assert.equal(spriteDecorative.getAttribute("viewBox"), "0 0 16 24");
assert.equal(spriteDecorative.getAttribute("aria-hidden"), "true");
assert.equal(spriteDecorative.getAttribute("focusable"), "false");
assert.equal(spriteDecorative.getAttribute("tabindex"), null);
assert.equal(spriteDecorative.querySelector("title"), null);
assert.equal(spriteDecorative.textContent, "");

const [stroked, sized, strokeSymbol, filledSymbol] = render(React.createElement(
  React.Fragment,
  null,
  React.createElement(FixtureTurned, { size: "sm", stroke: "strong", width: 10, style: { opacity: 0.5 } }),
  React.createElement(PlainMark, { size: "2rem", stroke: "regular" }),
  React.createElement(SpriteIcon, { name: "fixture-turned", size: "md", stroke: "regular" }),
  React.createElement(SpriteIcon, { name: "plain-mark", size: "lg", stroke: "strong", height: "2rem" }),
)).querySelectorAll("svg");
assert.equal(stroked.getAttribute("width"), "10");
assert.equal(stroked.getAttribute("height"), "var(--uifn-icon-size-sm, 0.875rem)");
assert.equal(stroked.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-strong, 2.25)");
assert.equal(stroked.style.opacity, "0.5");
assert.equal(stroked.querySelector("path").getAttribute("stroke-width"), "var(--iconfn-stroke-width, 2)");
for (const strokeWidth of [3, "calc(1px + 2px)"]) {
  const callerWidth = render(React.createElement(FixtureTurned, { stroke: "strong", strokeWidth })).querySelector("svg");
  assert.equal(callerWidth.getAttribute("stroke-width"), String(strokeWidth));
  assert.equal(callerWidth.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-strong, 2.25)");
}
assert.equal(stroked.getAttribute("stroke-width"), "var(--uifn-icon-stroke-strong, 2.25)");
const { assertStrokeWidths } = require("./strokes/stroke-widths.cjs");
for (const { name, width } of require("./strokes/cases.json")) {
  const { [name]: StrokeIcon } = require(`./strokes/compiled-react/${name}.cjs`);
  assertStrokeWidths(render(React.createElement(StrokeIcon, { stroke: "strong", strokeWidth: width })).querySelector("svg"), width, name);
}
assert.equal(sized.getAttribute("width"), "2rem");
assert.equal(sized.getAttribute("stroke"), null);
assert.equal(sized.getAttribute("style"), null);
assert.equal(strokeSymbol.getAttribute("width"), "var(--uifn-icon-size-md, 1rem)");
assert.equal(strokeSymbol.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-regular, 1.75)");
assert.equal(filledSymbol.getAttribute("width"), "var(--uifn-icon-size-lg, 1.25rem)");
assert.equal(filledSymbol.getAttribute("height"), "2rem");
assert.equal(filledSymbol.getAttribute("stroke-width"), null);

const pair = render(React.createElement(
  React.Fragment,
  null,
  React.createElement(FixtureShape),
  React.createElement(FixtureShape),
)).querySelectorAll("svg");
assert.equal(pair.length, 2);
const ids = Array.from(pair, (svg) => {
  const id = svg.querySelector("defs path").id;
  assert.ok(id);
  assert.equal(svg.querySelector("use").getAttribute("href"), `#${id}`);
  assert.equal(svg.querySelector("use").getAttribute("fill"), `url(#${id})`);
  return id;
});
assert.notEqual(ids[0], ids[1]);

const rootIds = ["first application", "second application"].map((identifierPrefix) =>
  render(React.createElement(FixtureShape), { identifierPrefix }).querySelector("defs path").id);
assert.notEqual(rootIds[0], rootIds[1]);

const ref = React.createRef();
const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
try {
  React.act(() => root.render(React.createElement(PlainMark, { ref })));
  assert.ok(ref.current instanceof window.SVGSVGElement);
  assert.equal(ref.current, container.firstElementChild);
} finally {
  React.act(() => root.unmount());
  window.close();
}
