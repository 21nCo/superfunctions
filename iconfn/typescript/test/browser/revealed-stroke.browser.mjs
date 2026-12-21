import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { PNG } from "pngjs";
import { compile } from "svelte/compiler";
import { fixtureSet } from "../fixtures/icon-set.ts";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const display = 'class="reveal-from-host" display="none"';
const displayInDefinition = 'class="reveal-in-definition" display="none"';
const soft = expect.configure({ soft: true });

function nestedWidths(hidden) {
  return '<defs><g id="source" stroke-width="calc(1px + 2px)">'
    + '<path d="M8 12H56"/><path d="M8 32H56" stroke-width="2"/>'
    + '</g><g id="relay"><use href="#source"/></g></defs>'
    + `<use href="#relay" ${hidden ? display : ""} stroke="currentColor" fill="none"/>`;
}

function animatedUse(target) {
  const otherUse = target === "other" ? '<use id="other" href="#shape" x="0" y="20" display="none"/>' : "";
  return '<defs><path id="shape" d="M8 20H56" stroke="currentColor" fill="none"/></defs>'
    + '<rect id="trigger" class="trigger" x="1" y="1" width="5" height="5"/>'
    + `<use id="self" class="animated" href="#shape" display="none">`
    + `<set ${target ? `href="#${target}" ` : ""}attributeName="display" to="inline" begin="trigger.click" fill="freeze"/>`
    + `</use>${otherUse}`;
}

function mixedVisibility(width = "") {
  return `<defs><path id="line" class="scoped-line" d="M8 12H56" ${width}/>`
    + `<g id="copies"><use href="#line"/><use href="#line" y="20" ${displayInDefinition}/></g></defs>`
    + '<use class="mixed-width" href="#copies" stroke="currentColor" fill="none"/>';
}

const artwork = {
  NestedHidden: nestedWidths(true),
  NestedVisible: nestedWidths(false),
  MixedNested: '<defs><path id="line" d="M8 12H56" stroke-width="2" fill="none"/>'
    + '<g id="copies"><use href="#line" stroke="currentColor"/>'
    + '<use href="#line" y="20" stroke="red"/></g></defs>'
    + `<use href="#copies" ${display}/>`,
  HiddenDefinition: '<defs><g id="source">'
    + `<path ${displayInDefinition} d="M8 12H56" stroke-width="2"/>`
    + '</g></defs><use href="#source" stroke="currentColor" fill="none"/>',
  MixedVisibility: mixedVisibility('stroke-width="2"'),
  InheritedVisibility: mixedVisibility(),
  InheritedPaint: '<defs><g id="copies"><path d="M8 12H56"/><path stroke="red" d="M8 32H56"/></g></defs>'
    + '<use href="#copies" stroke="currentColor" fill="none"/>',
  HiddenPaint: `<g><path ${display} d="M8 12H56" stroke="currentColor"/><path d="M8 32H56" stroke="red"/></g>`,
  InheritedWidths: '<defs><g id="shape"><path d="M8 28H56"/><path d="M8 48H56" stroke-width="2"/></g></defs>'
    + '<g class="group-width" stroke="currentColor" fill="none"><path d="M8 8H56"/></g>'
    + '<g class="group-width" stroke="currentColor" fill="none"><use class="use-width" href="#shape"/></g>',
  GradientFill: '<defs><linearGradient id="paint"><stop stop-color="red"/></linearGradient>'
    + '<g id="shape"><path d="M8 12H56" stroke-width="2"/></g></defs>'
    + '<use href="#shape" stroke="currentColor" fill="none"/>'
    + '<path fill="url(#paint)" stroke="currentColor" stroke-width="2" d="M8 32H56"/>'
    + '<path style="fill:url(#paint)" stroke="currentColor" stroke-width="2" d="M8 52H56"/>',
  DirectAndCloned: '<defs><g id="source" stroke="currentColor" fill="none">'
    + '<path id="line" d="M8 12H56" stroke-width="2"/>'
    + '<use href="#line" y="20" stroke="red"/></g></defs>'
    + `<use href="#source" ${display}/>`,
  OutsideDefinitions: '<g display="none"><path id="source" d="M8 12H56" stroke-width="2"/></g>'
    + '<defs><g id="nested"><path d="M8 32H56" stroke-width="2"/></g></defs>'
    + '<use href="#source" stroke="currentColor" fill="none"/>'
    + '<use href="#nested" stroke="currentColor" fill="none"/>',
  SharedMask: '<defs><g id="shared"><path d="M8 12H56" stroke-width="2" fill="none"/></g>'
    + '<g id="relay"><use href="#shared"/></g>'
    + '<mask id="stroked-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">'
    + '<use href="#shared" stroke="white"/></mask></defs>'
    + '<rect width="64" height="24" fill="blue" mask="url(#stroked-mask)"/>'
    + '<use href="#relay" y="20" stroke="red"/>'
    + `<use href="#relay" y="40" stroke="currentColor" ${display}/>`,
  ImplicitAnimation: animatedUse(),
  SelfAnimation: animatedUse("self"),
  OtherAnimation: animatedUse("other"),
  WidthSelectors: '<path class="literal" display="none" d="M8 12H56" stroke="currentColor" stroke-width="2"/>'
    + '<path class="inherited" display="none" d="M8 32H56" stroke="currentColor"/>',
};

function entry(project, framework) {
  if (framework === "react") return `
    import * as React from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import * as icons from "./react/index.ts";
    const root = createRoot(document.querySelector("main"));
    window.renderIcon = (name, stroke, styled) => {
      const Icon = icons[name];
      flushSync(() => root.render(<Icon size={64} stroke={stroke} style={styled ? { color: "black" } : undefined}/>));
    };
  `;
  writeFileSync(join(project, "App.svelte"), `
    <script>
      import * as icons from "./svelte/index.ts";
      let name = $state();
      let stroke = $state();
      let style = $state();
      const Icon = $derived(icons[name]);
      export function renderIcon(nextName, nextStroke, styled) {
        name = nextName;
        stroke = nextStroke;
        style = styled ? "color: black" : undefined;
      }
    </script>
    {#if Icon}<Icon size={64} {stroke} {style}/>{/if}
  `);
  return `
    import { flushSync, mount } from "svelte";
    import App from "./App.svelte";
    const app = mount(App, { target: document.querySelector("main") });
    window.renderIcon = (...props) => flushSync(() => app.renderIcon(...props));
  `;
}

async function makeBundle(framework) {
  const project = mkdtempSync(join(tmpdir(), "iconfn-browser-"));
  try {
    const refs = Object.keys(artwork).map((name) => [name, name.replace(/[A-Z]/g, (char, index) => `${index ? "-" : ""}${char.toLowerCase()}`)]);
    fixtureSet(project, "fixture", "MIT", { width: 64, height: 64, icons: Object.fromEntries(
      refs.map(([name, ref]) => [ref, { body: artwork[name] }]),
    ) });
    const config = join(project, "iconfn.config.json");
    writeFileSync(config, JSON.stringify({
      icons: refs.map(([name, ref]) => ({ name, icon: `fixture:${ref}` })),
      targets: ["react", "svelte"].map((target) => ({ framework: target, outDir: target })),
    }));
    // Load IconFn with the workspace's TypeScript loader so its JSON schema
    // imports resolve the same way as they do outside Playwright.
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import { generate } from "./iconfn/typescript/src/generate/core.ts"; await generate(process.argv[1]);', config,
    ], { cwd: repo, timeout: 15_000 });
    const { outputFiles } = await build({
      stdin: { contents: entry(project, framework), loader: "tsx", resolveDir: project },
      bundle: true,
      write: false,
      nodePaths: [join(repo, "node_modules")],
      plugins: [{
        name: "compile-svelte",
        setup(bundler) {
          bundler.onLoad({ filter: /\.svelte$/ }, ({ path }) => ({
            contents: compile(readFileSync(path, "utf8"), { filename: path, generate: "client" }).js.code,
            resolveDir: dirname(path),
          }));
        },
      }],
    });
    return outputFiles[0].text;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function render(page, name, stroke = "strong", styled = false) {
  return page.evaluate((args) => window.renderIcon(...args), [name, stroke || undefined, styled]);
}

function reveal(page) {
  return page.locator("main").evaluate((main) => main.classList.add("revealed"));
}

async function widths(page, ...rows) {
  // <use> shadow geometry is inaccessible from page JavaScript. Measure the
  // painted stroke at the midpoint, counting partially covered edge pixels.
  const svg = page.locator("main > svg");
  const image = PNG.sync.read(await svg.screenshot({ scale: "css", animations: "allow" }));
  return rows.map((row) => {
    let covered = 0;
    for (let y = row - 5; y < row + 5; y++) {
      const pixel = 4 * (y * image.width + 32);
      covered += 1 - Math.min(...image.data.subarray(pixel, pixel + 3)) / 255;
    }
    return Math.round(covered);
  });
}

for (const framework of ["react", "svelte"]) {
  test.describe(framework, () => {
    let bundle;
    test.beforeAll(async () => { bundle = await makeBundle(framework); });
    test.beforeEach(async ({ page }) => {
      await page.setContent(`<style>
        main { --uifn-icon-stroke-strong: 8; --uifn-icon-stroke-regular: 4; background: white; }
        main > svg { display: block; }
        .revealed :is(.reveal-from-host, path.literal[stroke-width="2"], path.inherited:not([stroke-width])) { display: inline; }
        .host-width path.literal { stroke-width: 5px; }
      </style><main></main>`);
      await page.addScriptTag({ content: bundle });
    });

    test("keeps the inherited expression and tokenizes the independent literal across nested uses", async ({ page }) => {
      await render(page, "NestedHidden");
      await expect.poll(() => widths(page, 12, 32)).toEqual([0, 0]);
      await reveal(page);
      await soft.poll(() => widths(page, 12, 32)).toEqual([3, 8]);
      await render(page, "NestedVisible");
      await expect.poll(() => widths(page, 12, 32)).toEqual([3, 8]);
      await render(page, "NestedVisible", "strong", true);
      await expect.poll(() => widths(page, 12, 32)).toEqual([3, 8]);
      await render(page, "NestedVisible", "regular", true);
      await expect.poll(() => widths(page, 12, 32)).toEqual([3, 4]);
      await render(page, "NestedVisible", "", true);
      await expect.poll(() => widths(page, 12, 32)).toEqual([3, 2]);
    });

    test("tokenizes geometry revealed inside a visible use", async ({ page }) => {
      await render(page, "HiddenDefinition");
      await expect.poll(() => widths(page, 12)).toEqual([0]);
      await page.addStyleTag({ content: ".reveal-in-definition { display: inline; }" });
      await expect.poll(() => widths(page, 12)).toEqual([8]);
    });

    test("applies caller style only to the reveal token for mixed copies", async ({ page }) => {
      await render(page, "MixedVisibility");
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 0]);
      await page.addStyleTag({ content: ".reveal-in-definition { display: inline; }" });
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 8]);
      await render(page, "MixedVisibility", "strong", true);
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 2]);
      await page.addStyleTag({ content: "@layer utilities { .scoped-line { stroke-width: 5px; } }" });
      await expect.poll(() => widths(page, 12, 32)).toEqual([5, 5]);
    });

    test("inherits host widths through groups and uses unless the leaf sets a width", async ({ page }) => {
      await render(page, "InheritedWidths");
      await expect(page.locator("main > svg")).not.toHaveAttribute("stroke-width");
      await expect.poll(() => widths(page, 8, 28, 48)).toEqual([8, 8, 8]);
      await page.addStyleTag({ content: ".group-width { stroke-width: 3px; }" });
      await expect.poll(() => widths(page, 8, 28, 48)).toEqual([3, 3, 8]);
      await page.addStyleTag({ content: ".use-width { stroke-width: 5px; }" });
      await expect.poll(() => widths(page, 8, 28, 48)).toEqual([3, 5, 8]);
    });

    test("keeps the visible stroke token on gradient-filled paths in scoped mode", async ({ page }) => {
      await render(page, "GradientFill");
      await expect.poll(() => widths(page, 12, 32, 52)).toEqual([8, 8, 8]);
    });

    test("keeps the original width cascade when currentColor and fixed paint share a width", async ({ page }) => {
      await render(page, "InheritedPaint");
      await expect(page.locator("main > svg")).toHaveAttribute("stroke-width", /--uifn-icon-stroke-strong/);
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 8]);
    });

    test("keeps the original width cascade when visible and hidden copies share a width and caller style", async ({ page }) => {
      await render(page, "InheritedVisibility", "strong", true);
      await expect(page.locator("main > svg")).toHaveAttribute("stroke-width", /--uifn-icon-stroke-strong/);
      await page.addStyleTag({ content: ".reveal-in-definition { display: inline; }" });
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 8]);
      await page.addStyleTag({ content: ".mixed-width { stroke-width: 5px; }" });
      await expect.poll(() => widths(page, 12, 32)).toEqual([5, 5]);
    });

    test("preserves the original reveal behavior when only hidden paint is eligible", async ({ page }) => {
      await render(page, "HiddenPaint");
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 1]);
      await render(page, "HiddenPaint", "strong", true);
      await expect.poll(() => widths(page, 12, 32)).toEqual([1, 1]);
    });

    test("scopes nested copies of one path by their own stroke paint", async ({ page }) => {
      await render(page, "MixedNested");
      await expect.poll(() => widths(page, 12, 32)).toEqual([0, 0]);
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 2]);
    });

    test("isolates a fixed clone from the same directly rendered source", async ({ page }) => {
      await render(page, "DirectAndCloned");
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 2]);
    });

    test("retains a visible reference to a path outside definitions", async ({ page }) => {
      await render(page, "OutsideDefinitions");
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 8]);
    });

    test("isolates the shared mask and fixed paint before and after revealing the body", async ({ page }) => {
      await render(page, "SharedMask");
      await expect.poll(() => widths(page, 12, 32, 52)).toEqual([2, 2, 0]);
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32, 52)).toEqual([2, 2, 8]);
    });

    for (const name of ["ImplicitAnimation", "SelfAnimation"]) {
      test(`${name} stays revealed across token and caller style changes`, async ({ page }) => {
        await render(page, name);
        await expect.poll(() => widths(page, 20)).toEqual([0]);
        await page.locator(".trigger").click();
        await soft.poll(() => widths(page, 20)).toEqual([8]);
        await render(page, name, "");
        await soft.poll(() => widths(page, 20)).toEqual([1]);
        await render(page, name, "strong", true);
        await soft.poll(() => widths(page, 20)).toEqual([1]);
        await render(page, name);
        await expect.poll(() => widths(page, 20)).toEqual([8]);
      });
    }

    test("keeps a display animation targeting another use outside scoped mode", async ({ page }) => {
      await render(page, "OtherAnimation");
      await expect.poll(() => widths(page, 20, 40)).toEqual([0, 0]);
      await page.locator(".trigger").click();
      await expect.poll(() => widths(page, 20, 40)).toEqual([0, 1]);
    });

    test("preserves host selectors that test authored stroke-width attributes", async ({ page }) => {
      await render(page, "WidthSelectors", "");
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32)).toEqual([2, 1]);
      await render(page, "WidthSelectors");
      await expect(page.locator("path.literal")).toHaveAttribute("stroke-width", "2");
      await expect(page.locator("path.inherited")).not.toHaveAttribute("stroke-width");
      await expect.poll(() => widths(page, 12, 32)).toEqual([8, 8]);
    });

    test("keeps the host width rule when the token is toggled", async ({ page }) => {
      await render(page, "WidthSelectors", "");
      await page.locator("main").evaluate((main) => main.classList.add("host-width"));
      await reveal(page);
      await expect.poll(() => widths(page, 12, 32)).toEqual([5, 1]);
      await render(page, "WidthSelectors");
      await expect.poll(() => widths(page, 12, 32)).toEqual([5, 8]);
    });
  });
}
