import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { render } from "svelte/server";
import ServerApp from "./server/App.mjs";

const title = 'Example </title> & "details"';
const props = { title, size: 24, className: "icon" };
// A prior request must not affect the IDs that the next request hydrates.
const firstBody = render(ServerApp, { props }).body;
const output = render(ServerApp, { props });
assert.equal(output.body, firstBody);
const sidebarProps = { ...props, idNamespace: "sidebar root" };
const sidebarOutput = render(ServerApp, { props: sidebarProps });
const { window } = new JSDOM('<div id="app"></div><div id="sidebar"></div>');
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Text", "Comment", "customElements"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? window : window[key] });
}
const app = document.querySelector("#app");
const sidebar = document.querySelector("#sidebar");
app.innerHTML = output.body;
sidebar.innerHTML = sidebarOutput.body;

const [titled, plain] = app.querySelectorAll("svg");
assert.equal(titled.getAttribute("width"), "24");
assert.equal(titled.getAttribute("height"), "24");
assert.equal(titled.getAttribute("role"), "img");
assert.equal(titled.getAttribute("class"), "icon");
assert.equal(titled.hasAttribute("classname"), false);
assert.equal(titled.getAttribute("data-example"), "passed");
assert.equal(titled.getAttribute("aria-hidden"), null);
assert.equal(titled.querySelector("title").textContent, title);
assert.equal(titled.querySelector("title").firstElementChild, null);
assert.equal(plain.getAttribute("width"), "1em");
assert.equal(plain.getAttribute("height"), "1em");
assert.equal(plain.getAttribute("aria-hidden"), "true");
assert.equal(plain.getAttribute("focusable"), "false");
assert.equal(plain.getAttribute("tabindex"), null);
assert.equal(plain.getAttribute("class"), "native");
assert.equal(plain.hasAttribute("classname"), false);

function renderStrong(component, strokeWidth) {
  const template = document.createElement("template");
  template.innerHTML = render(component, { props: { stroke: "strong", "stroke-width": strokeWidth } }).body;
  return template.content.querySelector("svg");
}
const { default: ServerIcon } = await import("./server/FixtureTurned.mjs");
for (const strokeWidth of [3, "calc(1px + 2px)"]) {
  const callerWidth = renderStrong(ServerIcon, strokeWidth);
  assert.equal(callerWidth.getAttribute("stroke-width"), String(strokeWidth));
  assert.equal(callerWidth.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-strong, 2.25)");
}

const { default: { assertStrokeWidths } } = await import("./strokes/stroke-widths.cjs");
for (const { name, width } of JSON.parse(readFileSync(new URL("./strokes/cases.json", import.meta.url), "utf8"))) {
  const { default: StrokeIcon } = await import(`./strokes/compiled-svelte/${name}.mjs`);
  assertStrokeWidths(renderStrong(StrokeIcon, width), width, name);
}

const [stroked, defaultStroke, filled] = Array.from(app.querySelectorAll("svg")).slice(-3);
assert.equal(stroked.getAttribute("width"), "2rem");
assert.equal(stroked.getAttribute("height"), "var(--uifn-icon-size-sm, 0.875rem)");
assert.equal(stroked.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-regular, 1.75)");
assert.equal(stroked.style.getPropertyValue("--uifn-icon-stroke-regular"), "3");
assert.match(stroked.getAttribute("style"), /color: red \/\* keep \*\//);
assert.equal(stroked.querySelector("path").getAttribute("stroke-width"), "var(--iconfn-stroke-width, 2)");
assert.equal(defaultStroke.getAttribute("style"), "stroke-dasharray: 2 /* gap */ 3");
assert.equal(filled.getAttribute("width"), "2rem");
assert.equal(filled.getAttribute("stroke"), null);
assert.equal(filled.getAttribute("style"), null);

function readReferences() {
  return Array.from(document.querySelectorAll("svg:has(defs)"), (icon) => {
    const id = icon.querySelector("defs path").id;
    const use = icon.querySelector("use");
    const href = use.getAttribute("href");
    const fill = use.getAttribute("fill");
    assert.match(id, /^[a-zA-Z0-9_-]+$/);
    assert.equal(document.getElementById(id), icon.querySelector("defs path"));
    assert.equal(href, `#${id}`);
    assert.equal(fill, `url(#${id})`);
    return { id, href, fill };
  });
}
const before = readReferences();
assert.equal(before.length, 4);
assert.equal(new Set(before.map(({ id }) => id)).size, 4);

const { flushSync, hydrate, unmount } = await import("svelte");
const { default: ClientApp } = await import("./client/App.mjs");
const warnings = [];
const originalWarn = console.warn;
const clients = [];
try {
  console.warn = (...args) => warnings.push(args.join(" "));
  clients.push(hydrate(ClientApp, { target: app, props, recover: false }));
  clients.push(hydrate(ClientApp, { target: sidebar, props: sidebarProps, recover: false }));
  flushSync();
  assert.deepEqual(readReferences(), before);
  assert.equal(app.querySelector("svg"), titled);
  assert.equal(stroked.style.getPropertyValue("--iconfn-stroke-width"), "var(--uifn-icon-stroke-regular, 1.75)");
  assert.equal(stroked.style.getPropertyValue("--uifn-icon-stroke-regular"), "3");
  assert.deepEqual(warnings, []);
} finally {
  console.warn = originalWarn;
  for (const client of clients) await unmount(client);
  window.close();
}
