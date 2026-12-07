import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { render } from "svelte/server";
import ServerApp from "./server/App.mjs";

const title = 'Example </title> & "details"';
const props = { title, size: 24, className: "icon" };
// A prior request must not affect the IDs that the next request hydrates.
const firstBody = render(ServerApp, { props }).body;
const output = render(ServerApp, { props });
assert.equal(output.body, firstBody);
const { window } = new JSDOM('<div id="app"></div>');
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Text", "Comment"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? window : window[key] });
}
const app = document.querySelector("#app");
app.innerHTML = output.body;

const [titled, plain] = app.querySelectorAll("svg");
assert.equal(titled.getAttribute("width"), "24");
assert.equal(titled.getAttribute("height"), "24");
assert.equal(titled.getAttribute("role"), "img");
assert.equal(titled.getAttribute("class"), "icon");
assert.equal(titled.getAttribute("data-example"), "passed");
assert.equal(titled.getAttribute("aria-hidden"), null);
assert.equal(titled.querySelector("title").textContent, title);
assert.equal(titled.querySelector("title").firstElementChild, null);
assert.equal(plain.getAttribute("width"), "1em");
assert.equal(plain.getAttribute("height"), "1em");
assert.equal(plain.getAttribute("aria-hidden"), "true");
assert.equal(plain.getAttribute("focusable"), "false");
assert.equal(plain.getAttribute("tabindex"), null);

function readReferences() {
  return Array.from(app.querySelectorAll("svg:has(defs)"), (icon) => {
    const id = icon.querySelector("defs path").id;
    const use = icon.querySelector("use");
    const href = use.getAttribute("href");
    const fill = use.getAttribute("fill");
    assert.ok(id);
    assert.equal(href, `#${id}`);
    assert.equal(fill, `url(#${id})`);
    return { id, href, fill };
  });
}
const before = readReferences();
assert.equal(before.length, 2);
assert.notEqual(before[0].id, before[1].id);

const { flushSync, hydrate, unmount } = await import("svelte");
const { default: ClientApp } = await import("./client/App.mjs");
const warnings = [];
const originalWarn = console.warn;
let client;
try {
  console.warn = (...args) => warnings.push(args.join(" "));
  client = hydrate(ClientApp, { target: app, props, recover: false });
  flushSync();
  assert.deepEqual(readReferences(), before);
  assert.equal(app.querySelector("svg"), titled);
  assert.deepEqual(warnings, []);
} finally {
  console.warn = originalWarn;
  if (client) await unmount(client);
  window.close();
}
