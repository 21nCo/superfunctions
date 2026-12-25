import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit } from "@playwright/test";
import { PNG } from "pngjs";
import { generateStrokeArtwork, renderStrokeArtwork } from "../test/fixtures/stroke-precedence.ts";

const expected = { inherited: 8, literal: 8, fixed: 6 };
const styles = `
  body { margin: 0; background: white; --uifn-icon-stroke-strong: 8; }
  svg { display: block; }
  svg [display="none"] { display: inline; }
`;

/** Read the computed width and the row that each rendered element paints. */
function readElements() {
  return Array.from(document.querySelectorAll("svg [class]"), (element) => {
    const source = element.localName === "use" ? document.querySelector(element.getAttribute("href")) : element;
    return {
      kind: element.getAttribute("class"),
      reference: element !== source,
      row: Number(/^M10 (\d+)/.exec(source.getAttribute("d"))[1]) + Number(element.getAttribute("y") ?? 0),
      computed: getComputedStyle(element).strokeWidth,
    };
  });
}

/** Page scripts cannot read a use element's copy, so measure its painted stroke. */
function paintedWidth(image, row) {
  let covered = 0;
  for (let y = row - 8; y < row + 8; y++) {
    const pixel = 4 * (y * image.width + 60);
    covered += 1 - Math.min(...image.data.subarray(pixel, pixel + 3)) / 255;
  }
  return Math.round(covered);
}

const project = mkdtempSync(join(tmpdir(), "iconfn-stroke-browser-"));
try {
  await generateStrokeArtwork(project);
  const renderings = ["react", "svelte"].flatMap((framework) =>
    renderStrokeArtwork(project, framework).map((rendering) => ({ framework, ...rendering })));
  await Promise.all([chromium, webkit].map(async (type) => {
    const browser = await type.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 120, height: 120 } });
      let checks = 0;
      for (const { framework, name, width, markup } of renderings) {
        await page.setContent(`<!doctype html><style>${styles}</style>${markup}`);
        const elements = await page.evaluate(readElements);
        assert.ok(elements.length > 1);
        const image = PNG.sync.read(await page.screenshot({ scale: "css" }));
        for (const { kind, reference, row, computed } of elements) {
          const value = kind === "inherited" && width !== undefined ? 3 : expected[kind];
          const label = `${type.name()} ${framework} ${name} ${kind} at row ${row}, caller width ${width}`;
          if (!reference) assert.equal(Number.parseFloat(computed), value, `${label}: computed width`);
          assert.equal(paintedWidth(image, row), value, `${label}: painted width`);
          checks++;
        }
      }
      console.log(`${type.name()} ${browser.version()}: ${checks} stroke widths passed in ${renderings.length} renderings`);
    } finally {
      await browser.close();
    }
  }));
} finally {
  rmSync(project, { recursive: true, force: true });
}
