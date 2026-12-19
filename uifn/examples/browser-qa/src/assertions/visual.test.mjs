import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import path from "node:path";
import { PNG } from "pngjs";
import { createPixelMask, inspectVisualDom, matchesShapePixels, readChromeMask, shapeReferencePath } from "./visual.mjs";

// A small stand-in for a full-viewport overlay capture: a topbar strip and a
// sidebar column of workbench chrome, plus a popover surface with a border,
// a background and rounded corners in the main area.
const width = 320;
const height = 200;
const topbar = { x: 0, y: 0, right: width, bottom: 40 };
const sidebar = { x: 0, y: 40, right: 60, bottom: height };
const popover = { x: 140, y: 80, right: 260, bottom: 160 };
// Text in the topbar, drawn as one-pixel glyph stems.
const searchHint = { x: 200, y: 10, right: 240, bottom: 17 };

function image(paint) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      data.set([...paint(x, y), 255], offset);
    }
  }
  return { width, height, data };
}

function inside(rect, x, y, inset = 0) {
  return x >= rect.x + inset && x < rect.right - inset && y >= rect.y + inset && y < rect.bottom - inset;
}

function popoverPixel(x, y, { border = [200, 200, 210], background = [255, 255, 255], radius = 8 } = {}) {
  const cornerX = x < popover.x + radius ? popover.x + radius : x >= popover.right - radius ? popover.right - radius - 1 : x;
  const cornerY = y < popover.y + radius ? popover.y + radius : y >= popover.bottom - radius ? popover.bottom - radius - 1 : y;
  if ((x - cornerX) ** 2 + (y - cornerY) ** 2 > radius ** 2) return undefined;
  if (!inside(popover, x, y, 1)) return border;
  return background;
}

function capture(options = {}) {
  return image((x, y) => {
    if (inside(popover, x, y)) {
      const pixel = popoverPixel(x, y, options);
      if (pixel) return pixel;
    }
    if (inside(searchHint, x, y) && x % 3 === 0) return [60, 60, 70];
    if (inside(topbar, x, y) || inside(sidebar, x, y)) return [246, 246, 248];
    return [250, 250, 250];
  });
}

const chromeMask = { regions: [topbar, sidebar], exclusions: [] };

function withChromeTextNoise(source, count) {
  // Glyph anti-aliasing flips: pixels on and around the topbar search hint
  // stems, with channel deltas well above the four-value limit.
  const data = Buffer.from(source.data);
  for (let index = 0; index < count; index += 1) {
    const x = searchHint.x + (index % 40);
    const y = searchHint.y - 1 + Math.floor(index / 40);
    const offset = (y * width + x) * 4;
    const delta = 20 + (index * 7) % 162;
    for (let channel = 0; channel < 3; channel += 1) {
      data[offset + channel] = data[offset + channel] > 128 ? data[offset + channel] - delta : data[offset + channel] + delta;
    }
  }
  return { width, height, data };
}

test("anti-aliased chrome text noise fails without the chrome mask", () => {
  const reference = capture();
  assert.equal(matchesShapePixels(withChromeTextNoise(reference, 250), reference, false), false);
});

test("anti-aliased chrome text noise of about 250 pixels passes with the chrome mask", () => {
  const reference = capture();
  const mask = createPixelMask(width, height, chromeMask);
  assert.equal(matchesShapePixels(withChromeTextNoise(reference, 250), reference, false, mask), true);
});

test("an identical capture matches", () => {
  const mask = createPixelMask(width, height, chromeMask);
  assert.equal(matchesShapePixels(capture(), capture(), false, mask), true);
});

for (const [name, options] of [
  ["border", { border: [120, 120, 140] }],
  ["background", { background: [240, 244, 255] }],
  ["radius", { radius: 2 }],
]) {
  test(`a changed popover ${name} still fails with the chrome mask`, () => {
    const mask = createPixelMask(width, height, chromeMask);
    assert.equal(matchesShapePixels(capture(options), capture(), false, mask), false);
  });
}

test("a surface over the chrome still counts inside its exclusion", () => {
  // The same popover moved up so it covers part of the topbar.
  const shifted = { x: 140, y: 10, right: 260, bottom: 90 };
  const draw = (border) => image((x, y) => {
    if (inside(shifted, x, y)) return inside(shifted, x, y, 1) ? [255, 255, 255] : border;
    if (inside(topbar, x, y) || inside(sidebar, x, y)) return [246, 246, 248];
    return [250, 250, 250];
  });
  const reference = draw([200, 200, 210]);
  const actual = draw([120, 120, 140]);
  const unexcluded = createPixelMask(width, height, chromeMask);
  // Without the exclusion only the border below the topbar would count.
  assert.equal(matchesShapePixels(actual, reference, false, unexcluded), false);
  const excluded = createPixelMask(width, height, { ...chromeMask, exclusions: [shifted] });
  const topOnly = image((x, y) => (y < topbar.bottom ? [...actual.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)] : [...reference.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)]));
  // The border change inside the topbar: masked without the exclusion, counted with it.
  assert.equal(matchesShapePixels(topOnly, reference, false, unexcluded), true);
  assert.equal(matchesShapePixels(topOnly, reference, false, excluded), false);
});

test("a clipped scrim strip over the chrome still fails with the chrome mask", () => {
  // A modal scrim that leaves a two-pixel gap: a flat band across the topbar.
  const reference = capture();
  const data = Buffer.from(reference.data);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) data[offset + channel] -= 131;
    }
  }
  const mask = createPixelMask(width, height, chromeMask);
  assert.equal(matchesShapePixels({ width, height, data }, reference, false, mask), false);
});

test("a short flat change in the chrome passes within the halo allowance", () => {
  const reference = capture();
  const data = Buffer.from(reference.data);
  for (let x = 20; x < 40; x += 1) data[(25 * width + x) * 4] -= 60;
  const mask = createPixelMask(width, height, chromeMask);
  assert.equal(matchesShapePixels({ width, height, data }, reference, false, mask), true);
});

test("a low-amplitude flat strip over the chrome still fails with the chrome mask", () => {
  // A one-pixel scrim edge with a delta of three: below the edge rule's threshold,
  // so it takes the ordinary 64-pixel budget.
  const reference = capture();
  const data = Buffer.from(reference.data);
  for (let x = 0; x < width; x += 1) data[(30 * width + x) * 4] -= 3;
  const mask = createPixelMask(width, height, chromeMask);
  assert.equal(matchesShapePixels({ width, height, data }, reference, false, mask), false);
});

test("edge-adjacent chrome changes are bounded at 1,024 pixels", () => {
  // A topbar full of glyph stems, so every changed pixel sits next to an edge.
  const reference = image((x, y) => (inside(topbar, x, y) && x % 3 === 0 ? [60, 60, 70] : [246, 246, 248]));
  const changed = (count) => {
    const data = Buffer.from(reference.data);
    for (let index = 0; index < count; index += 1) {
      const offset = (Math.floor(index / width) * width + (index % width)) * 4;
      data[offset + 1] = data[offset + 1] > 128 ? data[offset + 1] - 90 : data[offset + 1] + 90;
    }
    return { width, height, data };
  };
  const mask = createPixelMask(width, height, { regions: [topbar], exclusions: [] });
  assert.equal(matchesShapePixels(changed(1024), reference, false, mask), true);
  assert.equal(matchesShapePixels(changed(1025), reference, false, mask), false);
});

test("no mask regions leaves the comparison unchanged", () => {
  assert.equal(createPixelMask(width, height, undefined), undefined);
  assert.equal(createPixelMask(width, height, { regions: [], exclusions: [] }), undefined);
});

test("mask rectangles are clamped to the image", () => {
  const mask = createPixelMask(width, height, {
    regions: [{ x: -20, y: -20, right: width + 20, bottom: 10 }],
    exclusions: [{ x: -100, y: -100, right: 10, bottom: 5 }],
  });
  assert.equal(mask.length, width * height);
  assert.equal(mask[0], 0);
  assert.equal(mask[4 * width + 9], 0);
  assert.equal(mask[4 * width + 10], 1);
  assert.equal(mask[9 * width + width - 1], 1);
  assert.equal(mask[10 * width], 0);
});

test("chrome regions are read in the element capture's coordinates", async () => {
  const box = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
  const nodes = {
    "[data-uifn-workbench] [data-catalog-topbar]": [box(0, 0, 390, 58.4)],
    "[data-uifn-workbench] [data-catalog-sidebar]": [box(0, 0, 0, 0)],
    "[data-uifn-workbench] .catalog-page-header": [],
    ".fixture-grid": [box(16, 10.5, 374, 682)],
  };
  const element = (rect) => ({ getBoundingClientRect: () => rect });
  globalThis.document = {
    querySelectorAll: (selector) => (nodes[selector] ?? []).map(element),
    querySelector: (selector) => nodes[selector]?.map(element)[0] ?? null,
  };
  try {
    const page = { evaluate: async (fn, args) => fn(args) };
    assert.deepEqual(await readChromeMask(page, undefined, ".fixture-grid"), {
      regions: [{ x: -16, y: -11, right: 374, bottom: 48 }],
      exclusions: [],
    });
    // Full-page overlay captures keep viewport coordinates.
    const overlay = await readChromeMask(page, ".fixture-grid");
    assert.deepEqual(overlay.regions, [{ x: 0, y: 0, right: 390, bottom: 59 }]);
    assert.deepEqual(overlay.exclusions, [{ x: -32, y: -38, right: 422, bottom: 730 }]);
  } finally {
    delete globalThis.document;
  }
});

// Pixels on the popover's one-pixel border (a reference edge) and inside its flat fill.
function stepPixels(source, points, delta = 1) {
  const data = Buffer.from(source.data);
  for (const [x, y] of points) {
    const offset = (y * width + x) * 4;
    data[offset] = Math.max(0, data[offset] - delta);
  }
  return { width, height, data };
}
const borderPoints = (count) => Array.from({ length: count }, (_, index) => [popover.x + 10 + (index % 100), index < 100 ? popover.y : popover.bottom - 1]);
const fillPoints = (count) => Array.from({ length: count }, (_, index) => [popover.x + 12 + (index % 90), popover.y + 12 + Math.floor(index / 90)]);

test("fixture captures absorb bounded one-step differences on reference edges", () => {
  const reference = capture();
  assert.equal(matchesShapePixels(stepPixels(reference, borderPoints(150)), reference, true), true);
  // Without the edge allowance the same noise exceeds the 64-pixel budget.
  assert.equal(matchesShapePixels(stepPixels(reference, borderPoints(150)), reference, false), false);
});

test("fixture captures still count one-step differences on flat pixels and larger edge changes", () => {
  const reference = capture();
  assert.equal(matchesShapePixels(stepPixels(reference, fillPoints(65)), reference, true), false);
  assert.equal(matchesShapePixels(stepPixels(reference, borderPoints(6), 2), reference, true), true);
  assert.equal(matchesShapePixels(stepPixels(reference, borderPoints(65), 2), reference, true), false);
});

function readSwitchEdge(name) {
  return PNG.sync.read(readFileSync(new URL(`../../baselines/comparator-fixtures/switch-edge-${name}.png`, import.meta.url)));
}

test("fixture captures accept the six edge coverage changes from the dark desktop switch rerender", () => {
  // Both PNGs crop x=29, y=117 from the reference and GitHub Actions run 49218005218, attempt 2.
  const reference = readSwitchEdge("reference");
  const rerendered = readSwitchEdge("rerendered");
  assert.equal(matchesShapePixels(rerendered, reference, true), true);
  assert.equal(matchesShapePixels(rerendered, reference, false), false);
});

test("fixture captures reject a change to the switch's bottom edge color at the same amplitude", () => {
  const reference = readSwitchEdge("reference");
  const recolored = readSwitchEdge("reference");
  const darkerBorder = [64, 156, 241];
  for (let x = 12; x < 32; x += 1) recolored.data.set(darkerBorder, (8 * recolored.width + x) * 4);
  assert.equal(matchesShapePixels(recolored, reference, true), false);
});

test("clipping counts overflow before the scroll origin, which scrolling can't reveal", async () => {
  const node = (left, right, extra) => ({ getBoundingClientRect: () => ({ left, right, x: left, top: 0, y: 0, bottom: 50, width: right - left, height: 50 }), offsetWidth: right - left, offsetHeight: 50, clientLeft: 0, clientTop: 0, clientWidth: right - left, clientHeight: 50, scrollWidth: right - left, scrollHeight: 50, scrollLeft: 0, scrollTop: 0, childNodes: [], tagName: "DIV", getAttribute: () => null, closest: () => null, ...extra });
  const root = node(0, 300, { scrollWidth: 400, overflowX: "auto", closest: () => root });
  globalThis.window = { innerWidth: 300, innerHeight: 600, getComputedStyle: (el) => ({ overflowX: el.overflowX ?? "visible", overflowY: "visible", position: "static", direction: "ltr", getPropertyValue: () => "" }) };
  const shown = async (child) => {
    globalThis.document = { documentElement: { scrollHeight: 600 }, body: { scrollHeight: 600 }, querySelectorAll: (selector) => (selector.startsWith("[data-uifn-component]") ? [root, child] : []) };
    return (await inspectVisualDom({ evaluate: async (fn, args) => fn(args) })).clipping.ok;
  };
  assert.deepEqual([await shown(node(0, 400, { parentElement: root })), await shown(node(-100, 400, { parentElement: root }))], [true, false]);
  delete globalThis.window;
  delete globalThis.document;
});

test("the app shell page keeps a reference per theme, size and square or soft shape", () => {
  const key = { framework: "svelte", family: "shell", slug: "app-shell", route: "/shell", state: "default", theme: "dark", viewport: { width: 390, height: 844 }, shape: "square" };
  assert.equal(path.basename(shapeReferencePath(key)), "app-shell-dark-390x844-square.png");
  assert.equal(path.basename(shapeReferencePath({ ...key, theme: "light", viewport: { width: 1280, height: 900 }, shape: "soft" })), "app-shell-light-1280x900-soft.png");
  assert.equal(shapeReferencePath({ ...key, shape: "round" }), undefined);
  assert.equal(shapeReferencePath({ ...key, viewport: { width: 768, height: 1024 } }), undefined);
  assert.equal(shapeReferencePath({ ...key, framework: "react" }), undefined);
  assert.equal(shapeReferencePath({ ...key, captureSelector: ".fixture-grid" }), undefined);
  assert.equal(path.basename(shapeReferencePath({ ...key, variant: "palette-open" })), "app-shell-palette-open-dark-390x844-square.png");
  assert.equal(shapeReferencePath({ ...key, variant: "popup-open" }), undefined);
});
