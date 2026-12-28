import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_BUDGETS_PATH,
  FIXTURE_ROOT,
  budgetFor,
  buildFixture,
  evaluateFixture,
  findRootBarrelImports,
  findUnrelatedPrimitiveCode,
  listFixtures,
  parseArgs,
  parseBudgets,
  recordBudgets,
  renderedModules,
  verifyBundleSizes,
} from "./verify-uifn-bundle-size.mjs";

const script = fileURLToPath(new URL("./verify-uifn-bundle-size.mjs", import.meta.url));
const repoRoot = path.resolve(path.dirname(script), "..");
const fixtureIds = listFixtures().map((fixture) => fixture.id);

function tempDir(t, prefix, parent = tmpdir()) {
  const directory = mkdtempSync(path.join(parent, prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function requireBuiltAdapters() {
  for (const adapter of ["react", "svelte", "solid"]) {
    assert.ok(existsSync(path.join(repoRoot, "uifn", adapter, "dist")), `build @uifn/${adapter} and its dependencies first`);
  }
}

test("every adapter has a Tabs and a Menu fixture, each with a stored budget", () => {
  assert.deepEqual(fixtureIds, ["react/tabs", "react/menu", "svelte/tabs", "svelte/menu", "svelte/button", "svelte/input", "svelte/textarea", "svelte/badge", "svelte/label", "solid/tabs", "solid/menu", "core/multi-primitive"]);
  const { budgets, errors } = parseBudgets(JSON.parse(readFileSync(DEFAULT_BUDGETS_PATH, "utf8")), fixtureIds);
  assert.deepEqual(errors, []);
  assert.equal(budgets.size, fixtureIds.length);
});

test("the multi-primitive fixture requires exactly one copy of the core error table", () => {
  const id = "core/multi-primitive";
  const tableMarker = "An overlay requiring an accessible name has none.";
  for (const count of [0, 1, 2]) {
    const failures = evaluateFixture({ id, source: tableMarker.repeat(count), gzipBytes: 1, budget: 2 });
    assert.deepEqual(failures, count === 1 ? [] : [{ code: "UIFN_BUNDLE_CORE_RUNTIME_COUNT", fixture: id, count }]);
  }
});

test("a stored budget is the measured size plus 10%, rounded up, and 5% for the simple Svelte parts", () => {
  const document = JSON.parse(readFileSync(DEFAULT_BUDGETS_PATH, "utf8"));
  for (const id of fixtureIds) {
    const entry = document.fixtures[id];
    assert.equal(entry.budgetGzipBytes, budgetFor(entry.measuredGzipBytes, id.startsWith("svelte/") && !["svelte/tabs", "svelte/menu"].includes(id) ? 0.05 : undefined), id);
  }
  assert.equal(budgetFor(1000), 1100);
  assert.equal(budgetFor(1001), 1102);
  assert.deepEqual(recordBudgets([{ fixture: "react/tabs", gzipBytes: 1000 }]).fixtures, { "react/tabs": { measuredGzipBytes: 1000, budgetGzipBytes: 1100 } });
});

test("a fixture over its budget fails; one at or under it passes", () => {
  const base = { id: "react/tabs", primitive: "tabs", source: "export{}" };
  assert.deepEqual(evaluateFixture({ ...base, gzipBytes: 1100, budget: 1100 }), []);
  assert.deepEqual(evaluateFixture({ ...base, gzipBytes: 1099, budget: 1100 }), []);
  assert.deepEqual(evaluateFixture({ ...base, gzipBytes: 1101, budget: 1100 }), [
    { code: "UIFN_BUNDLE_BUDGET_EXCEEDED", fixture: "react/tabs", gzipBytes: 1101, budgetGzipBytes: 1100 },
  ]);
  assert.deepEqual(evaluateFixture({ ...base, gzipBytes: 10 }), [{ code: "UIFN_BUNDLE_BUDGET_MISSING", fixture: "react/tabs", gzipBytes: 10 }]);
});

test("QR-code and color-picker markers fail a fixture that does not own them", () => {
  const source = 'const a="--uifn-channel-position";throw new Error("bad maskPattern:"+m)';
  assert.deepEqual(findUnrelatedPrimitiveCode(source, "tabs"), [
    { primitive: "qr-code", markers: ["bad maskPattern:"] },
    { primitive: "color-picker", markers: ["--uifn-channel-position"] },
  ]);
  assert.deepEqual(findUnrelatedPrimitiveCode(source, "qr-code"), [{ primitive: "color-picker", markers: ["--uifn-channel-position"] }]);
  assert.deepEqual(findUnrelatedPrimitiveCode("export const tabs = 1;", "tabs"), []);
  assert.deepEqual(evaluateFixture({ id: "svelte/menu", primitive: "menu", gzipBytes: 1, budget: 2, source: "xMidYMid meet" }), [
    { code: "UIFN_BUNDLE_UNRELATED_PRIMITIVE", fixture: "svelte/menu", primitive: "qr-code", markers: ["xMidYMid meet"] },
  ]);
});

test("the budgets file must cover exactly the fixtures with positive integer budgets", () => {
  const fixtures = Object.fromEntries(fixtureIds.map((id) => [id, { budgetGzipBytes: 100 }]));
  assert.deepEqual(parseBudgets({ schemaVersion: 1, fixtures }, fixtureIds).errors, []);
  assert.deepEqual(parseBudgets({ schemaVersion: 2, fixtures }, fixtureIds).errors, ["budgets file must have schemaVersion 1 and a fixtures object"]);
  const { "solid/menu": _removed, ...missing } = fixtures;
  assert.deepEqual(parseBudgets({ schemaVersion: 1, fixtures: missing }, fixtureIds).errors, ["solid/menu: budgetGzipBytes must be a positive integer"]);
  assert.deepEqual(parseBudgets({ schemaVersion: 1, fixtures: { ...fixtures, "react/tabs": { budgetGzipBytes: 1.5 } } }, fixtureIds).errors, ["react/tabs: budgetGzipBytes must be a positive integer"]);
  assert.deepEqual(parseBudgets({ schemaVersion: 1, fixtures: { ...fixtures, "react/dialog": { budgetGzipBytes: 9 } } }, fixtureIds).errors, ["react/dialog: budget has no fixture"]);
});

test("adapter sources may not import the @uifn/core root barrel, even for types", (t) => {
  const root = tempDir(t, "uifn-root-barrel-");
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write("uifn/solid/src/internal/compound.tsx", "import {\n  type UIFnController,\n} from '@uifn/core';\nimport { mergePartProps } from '@uifn/core/parts';\n");
  write("uifn/react/src/hooks/use-controller.ts", 'import type { UIFnController } from "@uifn/core";\n');
  write("uifn/svelte/lib/internal/Root.svelte", "<script lang=\"ts\">\n  const core = await import('@uifn/core');\n</script>\n");
  write("uifn/react/src/generated/tabs.tsx", "import { createTabsController } from '@uifn/core/primitives/tabs';\n");
  write("uifn/react/src/__tests__/core.test.tsx", "import { createTabsController } from '@uifn/core';\n");
  write("uifn/react/src/test/setup.ts", "import '@uifn/core';\n");
  write("uifn/solid/src/toggle.test.tsx", "import { createToggleController } from '@uifn/core';\n");
  // The specifier on the line after `from`, or after `import(`, is still a root-barrel import.
  write("uifn/react/src/split-from.ts", "import { type UIFnController } from\n  '@uifn/core';\n");
  write("uifn/solid/src/split-dynamic.ts", "export const load = () => import(\n  '@uifn/core'\n);\n");
  write("uifn/svelte/lib/split.ts", "export * from\n\"@uifn/core\";\nexport type Core = typeof import(\n'@uifn/core');\nimport core = require(\n'@uifn/core');\n");
  write("uifn/svelte/lib/internal/Part.svelte", "<div></div>\n<script lang=\"ts\">\n  import type { UIFnController } from\n    '@uifn/core';\n</script>\n");
  // Template expressions load modules too, and a `generics` attribute may contain `>`.
  write("uifn/svelte/lib/internal/Lazy.svelte", "<script lang=\"ts\" generics=\"T extends Map<string, number>\">\n  let { value }: { value: T } = $props();\n</script>\n<button onclick={async () => console.log(await import('@uifn/core'))}>Load</button>\n{#await import(\n  \"@uifn/core\"\n) then core}{core}{/await}\n");
  // A backtick specifier, a comment before it and a module script are imports; comments, text and styles are not.
  write("uifn/svelte/lib/internal/Markup.svelte", "<script module lang=\"ts\">\n  export type Core = typeof import('@uifn/core');\n</script>\n<!-- {import('@uifn/core')} -->\n<p>import('@uifn/core')</p>\n<button onclick={() => import(/* lazy */ `@uifn/core`)}>Load</button>\n<style>\n  p::after { content: \"import('@uifn/core')\"; }\n</style>\n");
  // Strings and comments that mention the root barrel load nothing, and subpaths are allowed.
  write("uifn/react/src/text.ts", "// import x from '@uifn/core';\nexport const note = \"from '@uifn/core'\";\nimport { a } from '@uifn/core/parts';\n");
  assert.deepEqual(findRootBarrelImports(root).sort(), [
    "uifn/react/src/hooks/use-controller.ts:1",
    "uifn/react/src/split-from.ts:2",
    "uifn/solid/src/internal/compound.tsx:3",
    "uifn/solid/src/split-dynamic.ts:2",
    "uifn/svelte/lib/internal/Lazy.svelte:4",
    "uifn/svelte/lib/internal/Lazy.svelte:6",
    "uifn/svelte/lib/internal/Markup.svelte:2",
    "uifn/svelte/lib/internal/Markup.svelte:6",
    "uifn/svelte/lib/internal/Part.svelte:4",
    "uifn/svelte/lib/internal/Root.svelte:2",
    "uifn/svelte/lib/split.ts:2",
    "uifn/svelte/lib/split.ts:4",
    "uifn/svelte/lib/split.ts:6",
  ]);
});

test("the current adapter sources import @uifn/core only through subpaths", () => {
  assert.deepEqual(findRootBarrelImports(), []);
});

test("an unknown or missing --fixture fails instead of passing with nothing measured", async () => {
  let builds = 0;
  const build = async () => { builds += 1; return { files: [], source: "export{}" }; };
  const unknown = await verifyBundleSizes({ only: ["react/nope"], build });
  assert.equal(unknown.ok, false);
  assert.equal(builds, 0);
  assert.deepEqual(unknown.measurements, []);
  assert.deepEqual(unknown.failures.map((failure) => failure.code), ["UIFN_BUNDLE_FIXTURE_UNKNOWN", "UIFN_BUNDLE_NO_FIXTURES"]);

  const mixed = await verifyBundleSizes({ only: ["react/tabs", "react/nope"], build });
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.failures.map((failure) => failure.code), ["UIFN_BUNDLE_FIXTURE_UNKNOWN"]);

  assert.throws(() => parseArgs(["--fixture"]), /--fixture needs a value/);
  assert.throws(() => parseArgs(["--fixture", "--json"]), /--fixture needs a value/);
  assert.throws(() => parseArgs(["--budgets"]), /--budgets needs a value/);
  for (const args of [["--fixture", "react/nope"], ["--fixture"]]) {
    const run = spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(run.status, 1, `${args.join(" ")}: ${run.stdout}`);
    assert.doesNotMatch(run.stdout, /ok: every fixture/);
  }
});

test("the markers find QR-code and color-picker code in a real minified Vite build", async (t) => {
  requireBuiltAdapters();
  const directory = tempDir(t, ".marker-check-", path.join(FIXTURE_ROOT, "react"));
  const entry = path.join(directory, "entry.tsx");
  writeFileSync(entry, [
    "import { QRCode } from '@uifn/react/qr-code';",
    "import { ColorPicker } from '@uifn/react/color-picker';",
    "console.log(QRCode, ColorPicker);",
    "",
  ].join("\n"));
  const { source } = await buildFixture({ id: "react/marker-check", framework: "react", primitive: "tabs", entry });
  const hits = Object.fromEntries(findUnrelatedPrimitiveCode(source, "tabs").map((hit) => [hit.primitive, hit.markers.length]));
  assert.ok(hits["qr-code"] >= 3, `expected QR-code markers, found ${JSON.stringify(hits)}`);
  assert.ok(hits["color-picker"] >= 2, `expected color-picker markers, found ${JSON.stringify(hits)}`);
});

test("the check exits non-zero when a real fixture build exceeds a lowered budget", (t) => {
  requireBuiltAdapters();
  const document = JSON.parse(readFileSync(DEFAULT_BUDGETS_PATH, "utf8"));
  document.fixtures["react/tabs"].budgetGzipBytes = 1000;
  const budgetsPath = path.join(tempDir(t, "uifn-size-budgets-"), "budgets.json");
  writeFileSync(budgetsPath, JSON.stringify(document));
  const lowered = spawnSync(process.execPath, [script, "--budgets", budgetsPath, "--fixture", "react/tabs"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(lowered.status, 1, lowered.stderr);
  assert.match(lowered.stderr, /error: react\/tabs is \d+ B gzip, over its 1000 B budget/);

  const stored = spawnSync(process.execPath, [script, "--fixture", "react/tabs"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(stored.status, 0, stored.stderr);
  assert.match(stored.stdout, /ok: every fixture is within budget and free of unrelated primitives/);
});

test("the DOM-binding markers find Dialog, Select, Slider and Menu wiring in a real minified build of every adapter", async (t) => {
  requireBuiltAdapters();
  for (const framework of ["react", "svelte", "solid"]) {
    const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, framework));
    const entry = path.join(directory, framework === "svelte" ? "entry.ts" : "entry.tsx");
    writeFileSync(entry, [
      `import { Dialog } from '@uifn/${framework}/dialog';`,
      `import { Select } from '@uifn/${framework}/select';`,
      `import { Slider } from '@uifn/${framework}/slider';`,
      `import { Menu } from '@uifn/${framework}/menu';`,
      "console.log(Dialog, Select, Slider, Menu);",
      "",
    ].join("\n"));
    const { source } = await buildFixture({ id: `${framework}/binding-marker-check`, framework, primitive: "tabs", entry });
    const hits = Object.fromEntries(findUnrelatedPrimitiveCode(source, "tabs").map((hit) => [hit.primitive, hit.markers]));
    for (const primitive of ["dialog", "select", "slider", "menu"]) {
      assert.ok(hits[primitive]?.length >= 1, `${framework}: expected ${primitive} markers, found ${JSON.stringify(hits)}`);
    }
  }
});

test("the descriptor markers find other primitives' roving, gesture and popup wiring in a real build of every adapter", async (t) => {
  requireBuiltAdapters();
  const imports = {
    tabs: "Tabs", "pin-input": "PinInput", editable: "Editable", pagination: "Pagination", "tree-view": "TreeView",
    "segment-group": "SegmentGroup", "image-cropper": "ImageCropper", splitter: "Splitter", "date-picker": "DatePicker",
  };
  for (const framework of ["react", "svelte", "solid"]) {
    const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, framework));
    const entry = path.join(directory, framework === "svelte" ? "entry.ts" : "entry.tsx");
    writeFileSync(entry, [
      ...Object.entries(imports).map(([id, name]) => `import { ${name} } from '@uifn/${framework}/${id}';`),
      `console.log(${Object.values(imports).join(", ")});`,
      "",
    ].join("\n"));
    const { source } = await buildFixture({ id: `${framework}/descriptor-marker-check`, framework, primitive: "menu", entry });
    const hits = Object.fromEntries(findUnrelatedPrimitiveCode(source, "menu").map((hit) => [hit.primitive, hit.markers]));
    for (const primitive of Object.keys(imports)) {
      assert.ok(hits[primitive]?.length >= 1, `${framework}: expected ${primitive} markers, found ${JSON.stringify(hits)}`);
    }
  }
});

test("a one-primitive gesture app bundles only that primitive's gesture driver", async (t) => {
  requireBuiltAdapters();
  // Pointer actions only another range-gesture primitive's driver calls (Splitter, Carousel, ScrollArea,
  // ColorPicker, ImageCropper); a driver chosen by primitive name at runtime bundles all of them.
  const foreign = ["resizeCancel", "dragCancel", "dragHorizontalThumb", "setChannel", "startResize"];
  for (const framework of ["react", "svelte", "solid"]) {
    const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, framework));
    const entry = path.join(directory, framework === "svelte" ? "entry.ts" : "entry.tsx");
    writeFileSync(entry, `import { Slider } from '@uifn/${framework}/slider';\nconsole.log(Slider);\n`);
    const { source } = await buildFixture({ id: `${framework}/slider-gesture-check`, framework, primitive: "tabs", entry });
    assert.ok(source.includes("pointerCancel"), `${framework}: the Slider build lost its own gesture driver`);
    assert.deepEqual(foreign.filter((marker) => source.includes(marker)), [], `${framework}: Slider bundles another driver`);
  }
});

test("a Svelte Menubar build carries the Menubar marker that the Tabs and Menu fixtures must not", async (t) => {
  requireBuiltAdapters();
  const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, "svelte"));
  const entry = path.join(directory, "entry.ts");
  writeFileSync(entry, "import { Menubar } from '@uifn/svelte/menubar';\nconsole.log(Menubar);\n");
  const { source } = await buildFixture({ id: "svelte/menubar-marker-check", framework: "svelte", primitive: "tabs", entry });
  assert.ok(findUnrelatedPrimitiveCode(source, "tabs").some((hit) => hit.primitive === "menubar"));
});

test("an AngleSlider build carries the AngleSlider marker that the Tabs and Menu fixtures must not", async (t) => {
  requireBuiltAdapters();
  // AngleSlider's extra root input lives in its own generated definition, so only an AngleSlider app ships the name.
  for (const framework of ["react", "svelte", "solid"]) {
    const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, framework));
    const entry = path.join(directory, framework === "svelte" ? "entry.ts" : "entry.tsx");
    writeFileSync(entry, `import { AngleSlider } from '@uifn/${framework}/angle-slider';\nconsole.log(AngleSlider);\n`);
    const { source } = await buildFixture({ id: `${framework}/angle-slider-marker-check`, framework, primitive: "tabs", entry });
    assert.ok(findUnrelatedPrimitiveCode(source, "tabs").some((hit) => hit.primitive === "angle-slider"), framework);
  }
});

test("a Tabs fixture that bundles another primitive's descriptor fails the check", () => {
  const source = 'const d={name:"Tabs"};const r={parts:["resizeHandle"]};const n="Splitter";';
  assert.deepEqual(evaluateFixture({ id: "solid/tabs", primitive: "tabs", gzipBytes: 1, budget: 2, source }), [
    { code: "UIFN_BUNDLE_UNRELATED_PRIMITIVE", fixture: "solid/tabs", primitive: "splitter", markers: ['"Splitter"', '"resizeHandle"'] },
  ]);
  assert.deepEqual(evaluateFixture({ id: "solid/menu", primitive: "menu", gzipBytes: 1, budget: 2, source: 'x={name:"Tabs"}' }), [
    { code: "UIFN_BUNDLE_UNRELATED_PRIMITIVE", fixture: "solid/menu", primitive: "tabs", markers: ['"Tabs"'] },
  ]);
});

test("one public @uifn/svelte/dom-bindings installer bundles only its own kind of binding", async (t) => {
  requireBuiltAdapters();
  const directory = tempDir(t, ".binding-marker-check-", path.join(FIXTURE_ROOT, "svelte"));
  const entry = path.join(directory, "entry.ts");
  writeFileSync(entry, "import { menuDomBinding } from '@uifn/svelte/dom-bindings';\nconsole.log(menuDomBinding);\n");
  const { source } = await buildFixture({ id: "svelte/public-menu-installer", framework: "svelte", primitive: "menu", entry });
  const hits = Object.fromEntries(findUnrelatedPrimitiveCode(source, "menu").map((hit) => [hit.primitive, hit.markers]));
  assert.deepEqual(hits, {});
  assert.ok(source.includes("create menu DOM binding"), "the menu installer itself is bundled");
});

test("each styled Svelte fixture gets 5% headroom and rejects rendered DOM code in any chunk", () => {
  const ids = ["svelte/button", "svelte/input", "svelte/textarea", "svelte/badge", "svelte/label"];
  const recorded = recordBudgets(ids.map((fixture) => ({ fixture, gzipBytes: 1001 })));
  const main = {
    fileName: "main.js",
    modules: { "/app/button.ts": { renderedLength: 40 }, "/uifn/dom/dist/index.mjs": { renderedLength: 0 } },
  };
  for (const id of ids) {
    assert.ok(fixtureIds.includes(id));
    assert.deepEqual(recorded.fixtures[id], { headroom: 0.05, measuredGzipBytes: 1001, budgetGzipBytes: 1052 });
    const check = (modules) => evaluateFixture({ id, gzipBytes: 1, budget: 2, source: "export{}", modules });
    assert.deepEqual(check(renderedModules([main])), []);
    assert.equal(check([])[0].code, "UIFN_BUNDLE_MODULES_MISSING");
    for (const name of [
      ...["focus-scope", "focusable", "layers", "modal", "positioning", "popup"].map((part) => `/uifn/dom/src/${part}.ts`),
      "/node_modules/@uifn/dom/dist/index.mjs", "/uifn/dom/dist/index.mjs?import",
      "C:\\node_modules\\tabbable\\dist\\index.esm.js", "/node_modules/@floating-ui/dom/dist/floating-ui.dom.mjs",
    ]) {
      const lazy = { fileName: "lazy.js", modules: { [name]: { renderedLength: 12 } } };
      assert.deepEqual(check(renderedModules([main, lazy])), [
        { code: "UIFN_BUNDLE_STATIC_DOM", fixture: id, id: name, chunk: "lazy.js", renderedLength: 12 },
      ]);
    }
  }
});

test("a real styled Button bundle excludes the DOM modules retained by Menu", async () => {
  requireBuiltAdapters();
  const fixtures = listFixtures();
  const button = fixtures.find(({ id }) => id === "svelte/button");
  const menu = fixtures.find(({ id }) => id === "svelte/menu");
  const check = (modules) => evaluateFixture({ ...button, modules, source: "", gzipBytes: 1, budget: 2 });
  const { modules } = await buildFixture(button);
  assert.ok(modules.some(({ id }) => id.includes("ButtonRoot.svelte")), "the styled wrapper must be present");
  assert.deepEqual(check(modules), []);
  const failures = check((await buildFixture(menu)).modules);
  assert.ok(failures.some(({ code }) => code === "UIFN_BUNDLE_STATIC_DOM"), "the check must detect the Menu platform");
});
