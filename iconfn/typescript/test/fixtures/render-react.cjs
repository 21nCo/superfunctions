const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { FixtureShape, PlainMark } = require("./compiled/generated/index.js");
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
