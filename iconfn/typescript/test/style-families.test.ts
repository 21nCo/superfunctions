import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "svelte/compiler";
import ts from "typescript";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { IconFnConfig, IconStyleFamily } from "../src/config.js";
import { listIcons } from "../src/catalog.js";
import { generate } from "../src/generate/core.js";
import { fixtureSet, linkFixturePackage } from "./fixtures/icon-set.js";

const require = createRequire(import.meta.url);
const bookmark: IconStyleFamily = {
  name: "Bookmark",
  default: "outline",
  variants: { outline: "ph:bookmark", solid: "ph:bookmark-fill", duotone: "ph:bookmark-duotone" },
};
const heart: IconStyleFamily = { name: "Heart", default: "solid", variants: { solid: "ph:heart-fill" } };
const targets: IconFnConfig["targets"] = [
  { framework: "react", outDir: "react" },
  { framework: "svelte", outDir: "svelte" },
  { framework: "sprite", outDir: "sprite" },
  { framework: "svg", outDir: "svg" },
];
let project: string;
let config: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-style-families-"));
  config = join(project, "iconfn.config.json");
  fixtureSet(project, "ph", "MIT", {
    icons: {
      bookmark: { body: '<path d="M0 0h8" stroke="currentColor" stroke-width="2"/>' },
      "bookmark-fill": { body: "<circle/>", width: 22, height: 25 },
      "bookmark-duotone": { body: '<defs><path id="shape"/></defs><use href="#shape"/>' },
      "heart-fill": { body: "<ellipse/>" },
      heart: { body: "<rect/>" },
    },
  }, "1.2.2");
});

afterEach(() => rmSync(project, { recursive: true, force: true }));

function writeConfig(icons: IconFnConfig["icons"] = [bookmark, heart, "ph:heart"]) {
  writeFileSync(config, JSON.stringify({ icons, targets, spriteUrl: "/assets/sprite.svg" }));
}

function read(file: string): string {
  return readFileSync(join(project, file), "utf8");
}

function childOptions() {
  return { cwd: project, encoding: "utf8" as const, stdio: "pipe" as const, timeout: 20_000 };
}

it("pins all artwork, keeps legacy exports and produces the same sheet regardless of variant order", async () => {
  writeConfig();
  await generate(config);
  const sprite = read("sprite/sprite.svg");
  expect(sprite).toContain('<symbol id="bookmark" viewBox="0 0 16 24"');
  expect(sprite).toContain('<symbol id="bookmark--solid" viewBox="0 0 22 25"');
  expect(sprite).toContain('<symbol id="bookmark--duotone" viewBox="0 0 16 24"');
  expect(sprite).toContain('<symbol id="heart" viewBox="0 0 16 24"');
  expect(sprite).toContain('<symbol id="ph-heart" viewBox="0 0 16 24"');
  expect(sprite).not.toContain('id="bookmark--outline"');
  expect(read("svg/Bookmark.svg")).toContain('<path d="M0 0h8"');
  const refs = ["ph:bookmark", "ph:bookmark-duotone", "ph:bookmark-fill", "ph:heart", "ph:heart-fill"];
  expect(JSON.parse(read("sprite/iconfn-licenses.json")).icons.map((entry: { icon: string }) => entry.icon)).toEqual(refs);
  const lock = read("iconfn.lock.json");
  const snapshot = JSON.parse(lock).configs["iconfn.config.json"];
  expect(Object.keys(snapshot.icons)).toEqual(refs);
  expect(listIcons(config, () => {}).configuredIcons.filter(({ componentName }) => componentName === "Bookmark"))
    .toEqual(Object.values(bookmark.variants).map((icon) => ({ icon, componentName: "Bookmark" })));
  writeConfig([{ ...bookmark, variants: Object.fromEntries(Object.entries(bookmark.variants).reverse()) }, heart, "ph:heart"]);
  await generate(config, { check: true });
  expect(read("iconfn.lock.json")).toBe(lock);
});

it.each([
  [[{ ...bookmark, default: "toString" }], /\$\/icons\/0\/default/],
  [[{ ...bookmark, default: "missing" }], /must be defined in variants/],
  [[{ ...bookmark, variants: { outline: "ph:missing" } }], /icons\/0\/variants\/outline: Unknown icon "ph:missing"/],
  [[bookmark, { ...heart, name: "BookMark" }], /duplicate component name "BookMark"/],
] satisfies Array<[IconFnConfig["icons"], RegExp]>)("rejects invalid family configuration %#", async (icons, error) => {
  writeConfig(icons);
  await expect(generate(config)).rejects.toThrow(error);
});

it("types per-icon React variants and renders omitted, explicit and legacy variants", async () => {
  const legacyNames = Array.from({ length: 30 }, (_, index) => ({ name: `Legacy${index}`, icon: "ph:heart" }));
  writeConfig([bookmark, heart, "ph:heart", ...legacyNames]);
  await generate(config);
  for (const dependency of ["react", "react-dom", "@types/react"]) linkFixturePackage(project, dependency);
  writeFileSync(join(project, "App.tsx"), [
    'import { Bookmark, Heart, PhHeart } from "./react/index.js";',
    'import { Icon } from "./sprite/Icon.js";',
    'import type { IconName } from "./sprite/index.js";',
    'export const dynamicIcon = (name: IconName) => <Icon name={name} />;',
    'export const examples = [<Bookmark />, <Bookmark variant="solid" />, <PhHeart />,',
    '  <Icon name="bookmark" />, <Icon name="bookmark" variant="solid" />, <Icon name="ph-heart" />,',
    '  <Bookmark hoverVariant="solid" activeVariant="duotone" />,',
    '  <Icon name="bookmark" hoverVariant="solid" activeVariant="duotone" />];',
    '// @ts-expect-error The heart only has a solid style.',
    'void <Heart variant="duotone" />;',
    '// @ts-expect-error The selected name controls valid sprite styles.',
    'void <Icon name="heart" variant="outline" />;',
  ].join("\n"));
  execFileSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--strict", "--noImplicitReturns", "--noUncheckedIndexedAccess", "--skipLibCheck", "--target", "es2022",
    "--module", "node16", "--jsx", "react-jsx", "--outDir", "compiled", "App.tsx",
  ], childOptions());
  const output = execFileSync(process.execPath, ["-e", [
    'const { renderToStaticMarkup } = require("react-dom/server");',
    'const { examples } = require("./compiled/App.js");',
    "console.log(JSON.stringify(examples.map((icon) => renderToStaticMarkup(icon))));",
  ].join("\n")], childOptions());
  expectRendered(JSON.parse(output));
}, 45_000);

it("types per-icon Svelte variants and renders the same viewBoxes and sprite IDs", async () => {
  const legacyNames = Array.from({ length: 30 }, (_, index) => ({ name: `Legacy${index}`, icon: "ph:heart" }));
  writeConfig([bookmark, heart, "ph:heart", ...legacyNames]);
  await generate(config);
  linkFixturePackage(project, "svelte");
  const imports = [
    '<script lang="ts">',
    '  import { Bookmark, Heart, PhHeart } from "./svelte/index.js";',
    '  import Icon from "./sprite/Icon.svelte";',
    '  import type { IconName } from "./sprite/index.js";',
    '  let { iconName }: { iconName: IconName } = $props();',
    "</script>",
  ];
  const markup = [
    "<Bookmark />", '<Bookmark variant="solid" />', "<PhHeart />",
    '<Icon name="bookmark" />', '<Icon name="bookmark" variant="solid" />', '<Icon name="ph-heart" />', '<Icon name={iconName} />',
  ];
  const app = join(project, "App.svelte");
  writeFileSync(app, [...imports, ...markup].join("\n"));
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, noImplicitReturns: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    include: ["**/*"], exclude: ["react", "sprite/Icon.tsx"],
  }));
  const checker = join(dirname(require.resolve("svelte-check/package.json")), "bin", "svelte-check");
  const args = [checker, "--workspace", project, "--tsconfig", "tsconfig.json"];
  const checked = spawnSync(process.execPath, args, childOptions());
  expect(checked.stdout).toContain("found 0 errors and 0 warnings");
  expect(checked.status).toBe(0);
  writeFileSync(app, [...imports, '<Heart variant="duotone" />', '<Icon name="heart" variant="outline" />'].join("\n"));
  const rejected = spawnSync(process.execPath, args, childOptions());
  expect(rejected.status).toBe(1);
  expect(rejected.stdout).toContain("found 2 errors and 0 warnings");

  writeFileSync(join(project, "package.json"), '{"type":"module"}');
  for (const file of ["svelte/Bookmark", "svelte/PhHeart", "sprite/Icon"]) {
    const filename = `${file}.svelte`;
    const { js, warnings } = compile(read(filename), { filename, generate: "server" });
    expect(warnings).toEqual([]);
    writeFileSync(join(project, `${file}.js`), js.code);
  }
  for (const module of ["index", "variants", "iconfn-interaction"]) {
    const index = ts.transpileModule(read("sprite/" + module + ".ts"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(project, "sprite", module + ".js"), index.outputText);
    if (module === "iconfn-interaction") writeFileSync(join(project, "svelte", module + ".js"), index.outputText);
  }
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", [
    'import { render } from "svelte/server";',
    'import Bookmark from "./svelte/Bookmark.js";',
    'import PhHeart from "./svelte/PhHeart.js";',
    'import Icon from "./sprite/Icon.js";',
    'const examples = [[Bookmark, {}], [Bookmark, {variant: "solid"}], [PhHeart, {}],',
    '  [Icon, {name: "bookmark"}], [Icon, {name: "bookmark", variant: "solid"}], [Icon, {name: "ph-heart"}],',
    '  [Bookmark, {hoverVariant: "solid", activeVariant: "duotone"}],',
    '  [Icon, {name: "bookmark", hoverVariant: "solid", activeVariant: "duotone"}]];',
    'console.log(JSON.stringify(examples.map(([Component, props]) => render(Component, {props}).body)));',
  ].join("\n")], childOptions());
  expectRendered(JSON.parse(output));
}, 45_000);

function expectRendered([
  outline, solid, legacy, spriteOutline, spriteSolid, spriteLegacy, interactive, interactiveSprite,
]: string[]) {
  expect(outline).toContain('<path d="M0 0h8"');
  expect(solid).toContain("<circle");
  expect(solid).toContain('viewBox="0 0 22 25"');
  expect(solid).not.toContain('variant="solid"');
  expect(legacy).toContain("<rect");
  expect(spriteOutline).toContain('href="/assets/sprite.svg#bookmark"');
  expect(spriteOutline).toContain('viewBox="0 0 16 24"');
  expect(spriteSolid).toContain('href="/assets/sprite.svg#bookmark--solid"');
  expect(spriteSolid).toContain('viewBox="0 0 22 25"');
  expect(spriteLegacy).toContain('href="/assets/sprite.svg#ph-heart"');
  expect(interactive).toMatch(/data-iconfn-state="hover"[^>]*><circle/);
  expect(interactive).toMatch(/data-iconfn-state="active"[^>]*><defs/);
  expect(interactiveSprite).toMatch(/data-iconfn-state="hover"[^>]*><use href="\/assets\/sprite\.svg#bookmark--solid"/);
  expect(interactiveSprite).toMatch(/data-iconfn-state="active"[^>]*><use href="\/assets\/sprite\.svg#bookmark--duotone"/);
}
