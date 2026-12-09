import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cliSchema from "../schema/cli-output.schema.json";
import { runCli } from "../src/command.js";
import type { CheckResult } from "../src/check.js";
import type { IconFnConfig } from "../src/config.js";
import { linkFixturePackage } from "./fixtures/icon-set.js";

let project: string;
let configPath: string;
const io = { log: vi.fn(), error: vi.fn() };
const definitions = {
  icons: ["test:house", "test:arrow", { icon: "test:star", name: "StarMark" }, "test:unused"],
  targets: [
    { framework: "react", outDir: "src/icons", importPath: "$lib/icons" },
    { framework: "sprite", outDir: "src/sprite", importPath: "$lib/sprite" },
  ],
  check: { stringProps: ["icon"] },
} satisfies IconFnConfig;

function configure(config: Partial<IconFnConfig> = {}): void {
  writeFileSync(configPath, JSON.stringify({ ...definitions, ...config }));
}

function file(path: string, contents: string): void {
  const full = join(project, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

const run = (...args: string[]) => runCli(["check", "--config", configPath, ...args], io);
const output = (): CheckResult => JSON.parse(io.log.mock.lastCall![0]);

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-check-"));
  configPath = join(project, "iconfn.config.json");
  configure();
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
});

describe("iconfn check", () => {
  it("credits both families when they share artwork used by a string prop", async () => {
    file("src/app.tsx", "export const app = <Tile icon=\"test:shared\" />;");
    const icons = ["Home", "Star"].map((name) => ({
      name, default: "outline", variants: { outline: `test:${name.toLowerCase()}`, solid: "test:shared" },
    }));
    for (const entries of [icons, [...icons].reverse()]) {
      configure({ icons: entries });
      expect(await run("--json", "--unused-fail")).toBe(0);
      expect(output()).toEqual({ missing: [], unused: [], unknown: [] });
    }
  });

  it("checks family usage by logical name even when defaults are shared", async () => {
    const path = "src/app.js";
    configure({ icons: ["Bookmark", "Heart"].map((name) => ({
      name, default: "outline", variants: { outline: "test:shared", solid: `test:${name.toLowerCase()}` },
    })) });
    file(path, "import { Bookmark } from '$lib/icons';\nimport { IconVariant } from '$lib/sprite';");
    expect(await run("--json", "--unused-fail")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 2, kind: "import", name: "IconVariant" }],
      unused: ["Heart"],
      unknown: [],
    });
    expect(new Ajv().validate(cliSchema, output())).toBe(true);
  });

  it.each(["ts", "tsx", "js", "jsx", "svelte"])("matches named index imports in %s", async (extension) => {
    const path = `src/app.${extension}`;
    const imports = [
      "import { TestHouse as Home, MissingIcon } from '$lib/icons';",
      "import { UnrelatedIcon } from '$lib/icons/other';",
      "import { iconSizes } from '$lib/sprite';",
      "// import { ExampleComment } from '$lib/icons';",
      'const text = "import { ExampleString } from \'$lib/icons\'";',
    ].join("\n");
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, `<script>\n${imports}\n</script>`);
    } else {
      file(path, imports);
    }
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: extension === "svelte" ? 2 : 1, kind: "import", name: "MissingIcon" }],
      unused: ["test:arrow", "test:star", "test:unused"],
      unknown: [],
    });
    expect(new Ajv().validate(cliSchema, output())).toBe(true);
  });

  it.each(["tsx", "js", "jsx", "svelte"])("checks sprite names and configured string props in %s", async (extension) => {
    const path = `src/card.${extension}`;
    const elements = [
      '<Icon name="test-arrow"/>',
      "<Icon name={'star-mark'}/>",
      '<Icon name="missing-symbol"/>',
      '<Tile icon="test:house"/>',
      '<Tile icon="test:missing"/>',
      '<Tile unrelated="test:irrelevant"/>',
    ].join("\n");
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, `${elements}\n<!-- <Icon name="commented"/> -->\n<div>&lt;Icon name="as-text"/&gt;</div>`);
    } else {
      file(path, `export const card = <>\n${elements}\n{/* <Icon name="commented"/> */}\n{"<Icon name='as-string'/>"}\n</>;`);
    }
    expect(await run("--json")).toBe(1);
    const firstLine = extension === "svelte" ? 1 : 2;
    expect(output()).toEqual({
      missing: [
        { file: path, line: firstLine + 2, kind: "sprite", name: "missing-symbol" },
        { file: path, line: firstLine + 4, kind: "prop", name: "test:missing" },
      ],
      unused: ["test:unused"],
      unknown: [],
    });
  });

  it.each(["tsx", "svelte"])("distinguishes the generated sprite alias from another Icon in %s", async (extension) => {
    const path = `src/bindings.${extension}`;
    const external = "import Icon from 'test-design-system';";
    const elements = '<Icon name="design-system-settings"/><SpriteMark name="test-arrow"/><SpriteMark name="missing-symbol"/>';
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, `<script>${external}
import SpriteMark from '$lib/sprite/Icon.svelte';</script>
${elements}`);
    } else {
      file(path, `${external}
import { Icon as SpriteMark } from '$lib/sprite/Icon';
const card = <>${elements}</>;`);
    }
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }],
      unused: ["test:house", "test:star", "test:unused"],
      unknown: [],
    });
  });

  it.each(["tsx", "svelte"])("keeps native tags and shadowed wrapper aliases separate in %s", async (extension) => {
    const path = `src/shadow.${extension}`;
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, [
        "<script>import { default as input } from '$lib/sprite/Icon.svelte';",
        "import Mark from '$lib/sprite/Icon.svelte';</script>",
        '<input name="email"/>',
        '{#snippet preview(Mark)}<Mark name="label"/>{/snippet}',
      ].join("\n"));
    } else {
      file(path, [
        "import { Icon as input, Icon as Mark } from '$lib/sprite/Icon';",
        'const form = <input name="email"/>;',
        'function preview(Mark) { return <Mark name="label"/>; }',
      ].join("\n"));
    }
    expect(await run("--json", "--unused-fail")).toBe(0);
    expect(output()).toEqual({
      missing: [],
      unused: [],
      unknown: [{ file: path, line: extension === "svelte" ? 4 : 3, kind: "sprite" }],
    });
  });

  it.each([
    ["$lib/sprite/index", "$lib/sprite/index/Icon.svelte"],
    ["$lib/sprite/index", "$lib/sprite/Icon.svelte"],
    ["$lib/sprite/index.js", "$lib/sprite/Icon.svelte"],
  ])("recognises Svelte default-as imports with the index alias %s", async (importPath, wrapper) => {
    linkFixturePackage(project, "svelte");
    configure({ targets: [{ framework: "sprite", outDir: "src/sprite", importPath }] });
    file("src/output.svelte", `<script>import { default as Mark } from '${wrapper}';</script>
<Mark name="missing-symbol"/>`);
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: "src/output.svelte", line: 2, kind: "sprite", name: "missing-symbol" }]);
  });

  it.each(["tsx", "svelte"])("recognises a missing sprite outside unrelated shadowing in %s", async (extension) => {
    const path = `src/unshadowed.${extension}`;
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, [
        "<script>import Mark from '$lib/sprite/Icon.svelte';</script>",
        '{#snippet preview(Mark)}<Mark name="label"/>{/snippet}',
        '<Mark name="missing-symbol"/>',
      ].join("\n"));
    } else {
      file(path, [
        "import { Icon as Mark } from '$lib/sprite/Icon';",
        'function label(Mark: string): string;',
        'function label(value: string) { return value; }',
        'function preview(Mark) { return <Mark name="label"/>; }',
        'const view = <Mark name="missing-symbol"/>;',
      ].join("\n"));
    }
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([
      { file: path, line: extension === "svelte" ? 3 : 5, kind: "sprite", name: "missing-symbol" },
    ]);
    expect(output().unknown).toEqual([
      { file: path, line: extension === "svelte" ? 2 : 4, kind: "sprite" },
    ]);
  });

  it("ignores a locally defined component named Icon", async () => {
    file("src/local.tsx", [
      "function Icon({ name }) { return <span>{name}</span>; }",
      'const view = <Icon name="settings"/>;',
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({
      missing: [],
      unused: ["test:arrow", "test:house", "test:star", "test:unused"],
      unknown: [],
    });
  });

  it("does not expand a relative index alias into a project-wide wrapper path", async () => {
    configure({ targets: [{ framework: "sprite", outDir: "src/sprite", importPath: "./index.js" }] });
    file("src/settings/card.tsx", "import { Icon } from './Icon'; const card = <Icon name='settings'/>;");
    file("src/sprite/preview.tsx", "import { Icon } from './Icon'; const card = <Icon name='test-house'/>;");
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it.each([
    "function preview(view = <Mark name='missing-symbol'/>) { var Mark = Other; return view; }",
    "switch (kindOf(<Mark name='missing-symbol'/>)) { case 'test': const Mark = Other; break; }",
    "class Preview { static { var Mark = Other; } } const view = <Mark name='missing-symbol'/>;",
    "class Preview { static { const Mark = Other; } } const view = <Mark name='missing-symbol'/>;",
  ])("keeps an imported sprite visible across a nested JavaScript scope: %s", async (source) => {
    const path = "src/source.tsx";
    file(path, `import { Icon as Mark } from '$lib/sprite/Icon';
${source}`);
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: path, line: 2, kind: "sprite", name: "missing-symbol" }]);
    expect(output().unknown).toEqual([]);
  });

  it.each([
    "{#if test}{@const Mark = Other}<Mark name='local'/>{/if}",
    "{#if test}{#snippet Mark()}<div/>{/snippet}{/if}",
  ])("keeps a Svelte branch binding out of the template's enclosing scope: %s", async (source) => {
    const path = "src/source.svelte";
    linkFixturePackage(project, "svelte");
    file(path, `<script>import Mark from '$lib/sprite/Icon.svelte';</script>
${source}
<Mark name="missing-symbol"/>`);
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }]);
  });

  it("recognises a relative sprite wrapper when no index alias is configured", async () => {
    configure({ targets: [{ framework: "sprite", outDir: "src/sprite" }] });
    file("src/pages/app.tsx", [
      "import { Icon as Sprite } from '../sprite/Icon.js';",
      'const card = <Sprite name="test-house"/>;',
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it("normalizes only relative sprite wrapper specifiers", async () => {
    file("src/app.tsx", [
      "import { Icon as Mark } from './sprite/./Icon';",
      "import { Icon as Unrelated } from './other/./Icon';",
      "import { Icon as Alias } from '$lib/sprite/./Icon';",
      "const view = <><Mark name='test-house'/><Unrelated name='unknown'/><Alias name='unknown'/></>;",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it("keeps TypeScript namespace bindings inside the namespace", async () => {
    const path = "src/namespace.tsx";
    file(path, [
      "import { Icon as Mark } from '$lib/sprite/Icon';",
      "namespace Preview { export const Mark = Other; const inside = <Mark name='local'/>; }",
      "const outside = <Mark name='missing-symbol'/>;",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }],
      unused: [],
      unknown: [{ file: path, line: 2, kind: "sprite" }],
    });
  });

  it("preserves Unicode wrapper aliases and limits dotted namespace bindings to their namespace", async () => {
    const path = "src/dotted.tsx";
    file(path, [
      "import { Icon as Píctogram } from '$lib/sprite/Icon';",
      "namespace Preview.Píctogram { export const demo = 1; }",
      "const outside = <Píctogram name='missing-symbol'/>;",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }],
      unused: ["test:arrow", "test:house", "test:star", "test:unused"], unknown: [],
    });
  });

  it("shares exported namespace bindings without leaking private bindings between blocks", async () => {
    const path = "src/merged.tsx";
    file(path, [
      "import { Icon as Mark, Icon as OtherMark } from '$lib/sprite/Icon';",
      "namespace Preview { export const Mark = Card; const OtherMark = Card; }",
      "namespace Preview { export const view = <><Mark name='local'/><OtherMark name='missing-symbol'/></>; }",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }],
      unused: [], unknown: [{ file: path, line: 3, kind: "sprite" }],
    });
  });

  it("preserves private enclosing bindings in an exported child namespace", async () => {
    const path = "src/enclosed.tsx";
    file(path, [
      "import { Icon as Mark } from '$lib/sprite/Icon';",
      "namespace Preview { const Mark = Card; export namespace Child { export const inside = <Mark name='local'/>; } }",
      "const outside = <Mark name='missing-symbol'/>;",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "sprite", name: "missing-symbol" }],
      unused: [], unknown: [{ file: path, line: 2, kind: "sprite" }],
    });
  });

  it("learns icon props across blocks that share one exported component", async () => {
    const path = "src/merged-props.tsx";
    file(path, [
      "namespace Preview { export const Tile = Card; const a = <Tile icon='test:house'/>; }",
      "namespace Preview { const b = <Tile {...props}/>; }",
      "namespace Another { const Tile = Card; const c = <Tile {...props}/>; }",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: [], unknown: [{ file: path, line: 2, kind: "prop" }] });
  });

  it("ignores a require function introduced by an import-equals alias", async () => {
    const path = "src/require.ts";
    file(path, ["import require = Preview.load;", "const card = require('$lib/icons').Missing;"].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:house", "test:star", "test:unused"], unknown: [] });
  });

  it("shares an exported import-equals alias across namespace blocks", async () => {
    const path = "src/namespace-require.ts";
    file(path, [
      "namespace Preview { export import require = Loader.load; }",
      "namespace Preview { export const card = require('$lib/icons').Missing; }",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:house", "test:star", "test:unused"], unknown: [] });
  });

  it.each([["tsx", "Tile"], ["svelte", "Tile"], ["tsx", "UI.Tile"], ["svelte", "UI.Tile"]])(
    "reports only spreads on known icon components in %s using %s", async (extension, component) => {
    const path = `src/spread.${extension}`;
    const jsx = extension === "tsx";
    if (!jsx) linkFixturePackage(project, "svelte");
    const view = (content: string) => jsx ? `const view = <>\n${content}\n</>;` : content;
    const explicit = `<${component} icon="test:house"/>`;
    const unrelated = '<Other {...props}/>';
    file(path, view(`${explicit}\n${unrelated}`));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
    file(path, view(`<${component} {...props}/>\n${explicit}\n${unrelated}`));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: [], unknown: [{ file: path, line: jsx ? 2 : 1, kind: "prop" }] });
  });

  it("does not infer a spread's props from a shadowed component with the same name", async () => {
    file("src/app.tsx", [
      "import Tile from 'test-design-system';",
      "const outer = <Tile icon='test:house'/>;",
      "function preview(Tile) { return <Tile {...props}/>; }",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it("recognizes named CommonJS members, destructuring and re-exports of configured icons", async () => {
    const path = "src/modules.ts";
    file(path, [
      "const { TestHouse: Home } = require('$lib/icons');",
      "let Arrow; ({ TestArrow: Arrow } = require('$lib/icons'));",
      "export { StarMark as Star, Missing, type TypeOnly } from '$lib/icons';",
      "const Unrelated = require('$lib/other').Missing;",
      "function method(require) { return require('$lib/icons').Missing; }",
      "export { Outside } from '$lib/other';",
      "const House = require('$lib/icons')['TestHouse'];",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "import", name: "Missing" }], unused: ["test:unused"], unknown: [],
    });
  });

  it("ignores ambient import-equals aliases while reporting genuinely unused icons", async () => {
    file("src/icons.d.ts", "declare module 'icon-extension' { import icons = require('$lib/icons'); import * as related from '$lib/icons'; export type Names = keyof typeof icons | keyof typeof related; }");
    file("src/app.tsx", "import { TestHouse } from '$lib/icons';");
    expect(await run("--json", "--unused-fail")).toBe(1);
    expect(output()).toEqual({ missing: [], unknown: [], unused: ["test:arrow", "test:star", "test:unused"] });
  });

  it("recognizes static CommonJS specifiers and ignores the same calls under a shadow", async () => {
    const path = "src/static-specifiers.ts";
    file(path, [
      "require('$lib/' + 'icons').TestHouse;",
      "require(`$lib/icons`).TestArrow;",
      "require('$lib/' + 'icons').Missing;",
      "require('$lib/' + 'other').Unrelated;",
      "function preview(require) { return require('$lib/' + 'icons').Shadowed; }",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 3, kind: "import", name: "Missing" }],
      unknown: [],
      unused: ["test:star", "test:unused"],
    });
  });

  it("reports both TypeScript import-equals CommonJS namespace forms as unknown", async () => {
    const path = "src/import-equals.cts";
    configure({ check: { ...definitions.check, include: ["src/*.cts"] } });
    file(path, [
      "import icons = require('$lib/icons');",
      "export import exported = require('$lib/icons');",
      "import unrelated = require('$lib/other');",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({
      missing: [], unused: [], unknown: [1, 2].map((line) => ({ file: path, line, kind: "import" })),
    });
  });

  it.each([
    "[require('$lib/icons').Missing](require)",
    "decorated(@(require('$lib/icons').Missing) require: unknown)",
  ])("evaluates method keys and parameter decorators outside the parameter scope: %s", async (signature) => {
    const path = "src/computed.ts";
    file(path, `class Preview { ${signature} { return require('$lib/icons').Inner; } }`);
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 1, kind: "import", name: "Missing" }],
      unknown: [], unused: ["test:arrow", "test:house", "test:star", "test:unused"],
    });
  });

  it("uses the each binding within a Svelte key and isolates module scope", async () => {
    const path = "src/scopes.svelte";
    linkFixturePackage(project, "svelte");
    file(path, [
      "<script module>const external = require('$lib/icons').Missing;</script>",
      "{#each loaders as require (require('$lib/icons').Skipped)}<span/>{/each}",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 1, kind: "import", name: "Missing" }],
      unknown: [], unused: ["test:arrow", "test:house", "test:star", "test:unused"],
    });
    file(path, [
      "<script module>const external = require('$lib/icons').Missing;</script>",
      "<script>var require = lookup; const ignored = require('$lib/icons').Inner;</script>",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: path, line: 1, kind: "import", name: "Missing" }]);
  });

  it("does not infer props across unresolved this receivers", async () => {
    file("src/receivers.tsx", [
      "class First { render() { return <this.Tile icon='test:house'/>; } }",
      "class Second { render() { return <this.Tile {...props}/>; } }",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it.each([
    "export type Slot = string;",
    "import Slot = Types.Slot; export interface Props { slot: Slot }",
  ])("keeps the outer component when a nested namespace is erased: %s", async (declaration) => {
    const path = "src/erased.tsx";
    file(path, [
      "namespace Types { export type Slot = string; }",
      "declare function Tile(props: { icon: string }): unknown;",
      "const usage = <Tile icon='test:house'/>;",
      "namespace Preview {",
      `  namespace Tile { ${declaration} }`,
      "  const props = { icon: 'test:arrow' };",
      "  export const view = <Tile {...props}/>;",
      "}",
    ].join("\n"));
    expect(await run("--json", "--unused-fail")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: [], unknown: [{ file: path, line: 7, kind: "prop" }] });
  });

  it.each([
    ["export const enum Flags { A }", true],
    ["export enum Flags { A }", false],
    ["export const enum Flags { A };", false],
    ["export const enum Flags { A } export declare const runtime: string;", false],
    ["export const enum Flags { A } declare const runtime: string;", false],
    ["export const enum Flags { A } export declare namespace Types { export interface Marker {} }", true],
  ])("accounts for optional TypeScript namespace emission with %s", async (declaration, ambiguous) => {
    const path = "src/namespace-const-enum.tsx";
    file(path, [
      "const Tile = renderTile;",
      "const summary = <Tile icon='test:house'/>;",
      "namespace Preview {",
      "  namespace Tile { " + declaration + " }",
      "  const props = { icon: 'test:arrow' };",
      "  export const view = <Tile {...props}/>;",
      "}",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({
      missing: [],
      unknown: ambiguous ? [{ file: path, line: 6, kind: "prop" }] : [],
      unused: ambiguous ? [] : ["test:arrow", "test:star", "test:unused"],
    });
  });

  it("learns props from an optional namespace when checking a spread on the outer component", async () => {
    const path = "src/outer-spread.tsx";
    file(path, [
      "const Tile = renderTile;",
      "const summary = <Tile {...props}/>;",
      "namespace Preview {",
      "  namespace Tile { export const enum Flags { A } }",
      "  export const view = <Tile icon='test:house'/>;",
      "}",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: [], unknown: [{ file: path, line: 2, kind: "prop" }] });
  });

  it("accounts for conditional shadowing and type-only CommonJS wrappers", async () => {
    const path = "src/commonjs-wrappers.ts";
    file(path, [
      "namespace Consumer {",
      "  namespace require { export const enum Flags { A } }",
      "  const { iconSizes } = require('$lib/' + 'sprite'); if (typeof require === 'function') require('$lib/' + 'icons').Possible;",
      "}",
      "(require('$lib/' + 'icons') as any).Missing;",
      "require(('$lib/' + 'icons') as string).TestHouse;",
      "(require as typeof require)('$lib/' + 'icons').AlsoMissing;",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [
        { file: path, line: 5, kind: "import", name: "Missing" },
        { file: path, line: 7, kind: "import", name: "AlsoMissing" },
      ],
      unused: ["test:arrow", "test:star", "test:unused"],
      unknown: [],
    });
  });

  it.each([
    "let TestHouse; (({ TestHouse } = require('$lib/' + 'icons')) as unknown);",
    "let TestHouse; void (0, ({ TestHouse } = require('$lib/' + 'icons')));",
    "let TestHouse; const last = (({ TestHouse } = require('$lib/' + 'icons')), 0);",
    "let TestHouse; void ({ TestHouse } = require('$lib/' + 'icons'));",
    "let TestHouse; void (enabled ? ({ TestHouse } = require('$lib/' + 'icons')) : null);",
    "let TestHouse; false ?? ({ TestHouse } = require('$lib/' + 'icons'));",
    "let TestHouse; for (({ TestHouse } = require('$lib/' + 'icons')); false;) {}",
    "function render({ TestHouse } = require('$lib/' + 'icons')) { return TestHouse; }",
  ])("keeps unused results for a named destructure in %s", async (source) => {
    file("src/destructure.ts", source);
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unknown: [], unused: ["test:arrow", "test:star", "test:unused"] });
  });

  it("checks optional calls inside Svelte without treating reactive require as global", async () => {
    const path = "src/svelte-optional.svelte";
    linkFixturePackage(project, "svelte");
    file(path, [
      "<script module>",
      "const { TestHouse } = require?.('$lib/' + 'icons');",
      "</script>",
      "<script>",
      "$: require = lookup;",
      "const unrelated = require('$lib/' + 'icons').Missing;",
      "</script>",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unknown: [], unused: ["test:arrow", "test:star", "test:unused"] });
  });

  it("recognizes optional CommonJS loads of the configured specifier", async () => {
    const path = "src/optional.cts";
    configure({ check: { ...definitions.check, include: ["src/*.cts"] } });
    file(path, "const card = require?.('$lib/icons').Missing;");
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: path, line: 1, kind: "import", name: "Missing" }]);
  });

  it("recognizes static computed CommonJS members and keeps a consumed assignment unknown", async () => {
    const path = "src/computed.ts";
    file(path, [
      'const Missing = require("$lib/icons")[`Missing`];',
      "const { ['Test' + 'Arrow']: Arrow } = require('$lib/icons');",
      "let TestHouse; const selected = ({ TestHouse } = require('$lib/icons'))[selection];",
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: path, line: 1, kind: "import", name: "Missing" }],
      unknown: [{ file: path, line: 3, kind: "import" }], unused: [],
    });
  });

  it("reports unresolved module access to a configured target only", async () => {
    const path = "src/modules.ts";
    file(path, [
      "const selection = require('$lib/icons')[choose()];",
      "const result = import('$lib/' + 'icons');",
      'const template = import(`$lib/${"icons"}`);',
      "const other = import('$lib/' + 'other');",
      "const unknown = import(variable);",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({
      missing: [], unused: [], unknown: [1, 2, 3].map((line) => ({ file: path, line, kind: "import" })),
    });
  });

  it.each(["tsx", "svelte"])("reports dynamic names conservatively in %s", async (extension) => {
    const path = `src/dynamic.${extension}`;
    const uses = '<Icon name={chosen}/><Tile icon={ref}/><Icon name="unknown-after-spread" {...rest}/>';
    if (extension === "svelte") {
      linkFixturePackage(project, "svelte");
      file(path, `<script>import * as available from '$lib/icons';</script>\n${uses}`);
    } else {
      file(path, `import * as available from '$lib/icons';\nconst app = <>${uses}</>;`);
    }
    expect(await run("--json", "--unused-fail")).toBe(0);
    expect(output()).toEqual({
      missing: [],
      unused: [],
      unknown: [
        { file: path, line: 1, kind: "import" },
        { file: path, line: 2, kind: "sprite" },
        { file: path, line: 2, kind: "prop" },
        { file: path, line: 2, kind: "sprite" },
      ],
    });
  });

  it("checks the union of exports for targets sharing one specifier", async () => {
    configure({
      targets: definitions.targets.map((target) => ({ ...target, importPath: "./icons" })),
    });
    file("src/app.ts", 'import { TestHouse, IconName, spriteUrl, iconSizes, IconProps } from "./icons";');
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([
      { file: "src/app.ts", line: 1, kind: "import", name: "IconProps" },
    ]);
    expect(output().unused).toEqual(["test:arrow", "test:star", "test:unused"]);
  });

  it("reports a dynamic prop override even when its earlier literal was unrelated", async () => {
    file("src/app.tsx", "const view = <Tile icon='placeholder' {...props}/>;");
    expect(await run("--json", "--unused-fail")).toBe(0);
    expect(output()).toEqual({
      missing: [],
      unused: [],
      unknown: [{ file: "src/app.tsx", line: 1, kind: "prop" }],
    });
  });

  it("checks Svelte slot props and keeps line numbers after a BOM", async () => {
    linkFixturePackage(project, "svelte");
    file("src/bom.svelte", [
      "\uFEFF<script>",
      "import {",
      "MissingImport",
      "} from '$lib/icons'",
      "</script>",
      '<slot icon="test:missing"/>',
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([
      { file: "src/bom.svelte", line: 3, kind: "import", name: "MissingImport" },
      { file: "src/bom.svelte", line: 6, kind: "prop", name: "test:missing" },
    ]);
  });

  it.each([
    "export @sealed class Standard { accessor width = 24; }",
    "@injectable class Legacy { constructor(@inject value: string) {} }",
    "import defer * as library from 'test-module';",
  ])("still checks TypeScript imports alongside %s", async (syntax) => {
    file("src/decorated.ts", `import { MissingIcon } from '$lib/icons';\n${syntax}`);
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([
      { file: "src/decorated.ts", line: 1, kind: "import", name: "MissingIcon" },
    ]);
  });

  it("warns on unused icons by default and fails with --unused-fail", async () => {
    file("src/app.ts", "import { TestHouse } from '$lib/icons';");
    expect(await run()).toBe(0);
    expect(io.error).toHaveBeenLastCalledWith("Unused icons: test:arrow, test:star, test:unused.");
    expect(await run("--unused-fail")).toBe(1);
    expect(await run("--json", "--unused-fail")).toBe(1);
    expect(output().unused).toEqual(["test:arrow", "test:star", "test:unused"]);
  });

  it("uses configured globs, ignores generated source, and preserves handwritten files in an output folder", async () => {
    configure({ check: { include: ["{client,src}/**/*.ts", "!client/ignored.ts"] } });
    file("unscanned/server.ts", "import { MissingServerIcon } from '$lib/icons';");
    file("client/ignored.ts", "import { IgnoredIcon } from '$lib/icons';");
    file("src/icons/index.ts", "// generated by iconfn; do not edit\nimport { GeneratedIcon } from '$lib/icons';");
    file("src/icons/helpers.ts", "import { MissingHelperIcon } from '$lib/icons';");
    file("client/page.ts", "import { TestHouse } from '$lib/icons';");
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([
      { file: "src/icons/helpers.ts", line: 1, kind: "import", name: "MissingHelperIcon" },
    ]);
    expect(output().unused).toEqual(["test:arrow", "test:star", "test:unused"]);
  });

  it("ignores stale generated wrappers even after their target is removed", async () => {
    configure({ targets: [{ framework: "react", outDir: "src/icons", importPath: "./index.js" }] });
    file("src/legacy/Icon.svelte", [
      "<!-- generated by iconfn; do not edit\n-->",
      "<script>import { iconSizes, spriteUrl } from './index.js';</script>",
    ].join("\n"));
    file("src/app.ts", "import { TestHouse } from './index.js';");
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:arrow", "test:star", "test:unused"], unknown: [] });
  });

  it.each([
    ["src/commonjs.cts", "export = TestHouse;"],
    ["src/legacy.js", 'import data from "./config.json" assert { type: "json" };'],
    ["src/current.js", 'import data from "./config.json" with { type: "json" };'],
  ])("checks icons alongside module syntax in %s", async (path, syntax) => {
    configure({ check: { include: [path] } });
    file(path, `import { TestHouse, MissingIcon } from '$lib/icons';\n${syntax}`);
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: path, line: 1, kind: "import", name: "MissingIcon" }]);
  });

  it("scans CommonJS .js files with a top-level guard", async () => {
    file("src/config.js", "if (!process.env.ENABLED) return; module.exports = {};");
    file("src/consumer.ts", "import { TestHouse, MissingIcon } from '$lib/icons';");
    expect(await run("--json")).toBe(1);
    expect(output().missing).toEqual([{ file: "src/consumer.ts", line: 1, kind: "import", name: "MissingIcon" }]);
  });

  it("rejects a top-level return in a file with static ES imports", async () => {
    file("src/invalid.js", "import { TestHouse } from '$lib/icons'; return;");
    expect(await run("--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining('Cannot scan "src/invalid.js"'));
    expect(io.log).not.toHaveBeenCalled();
  });

  it("honours a configured name prop without confusing it with a sprite symbol", async () => {
    configure({ check: { stringProps: ["name"] } });
    file("src/consumer.tsx", [
      'const references = <><Icon name="test:house"/><Icon name="test:missing"/><Icon name="star-mark"/></>;',
      'const unknown = <Icon name="example:unresolved" {...props}/>;',
    ].join("\n"));
    expect(await run("--json")).toBe(1);
    expect(output()).toEqual({
      missing: [{ file: "src/consumer.tsx", line: 1, kind: "prop", name: "test:missing" }],
      unused: [],
      unknown: [{ file: "src/consumer.tsx", line: 2, kind: "sprite" }],
    });
  });

  it("ignores type-only imports and matches real code after regexes, quoted text and comments", async () => {
    file("src/app.tsx", [
      "import type { ExampleType } from '$lib/icons';",
      "import { type AnotherType, TestHouse } from '$lib/icons';",
      'const mock = /<Icon name="fake">/;',
      "const source = `import { TemplateIcon } from '$lib/icons';`;",
      "/* import { BlockComment } from '$lib/icons'; */",
      "const view = <Icon /* normal JSX comment */ name=\"test-arrow\" />;",
    ].join("\n"));
    expect(await run("--json")).toBe(0);
    expect(output()).toEqual({ missing: [], unused: ["test:star", "test:unused"], unknown: [] });
  });

  it.each(["../outside/**/*.ts", "/var/example/*.ts", "C:/example/*.ts", "src/{ok,../outside}/**/*.ts"])(
    "rejects an include glob that can leave the project: %s",
    async (include) => {
      configure({ check: { include: [include] } });
      expect(await run("--json")).toBe(2);
      expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("$/check/include"));
      expect(io.log).not.toHaveBeenCalled();
    },
  );

  it("names a source file it cannot parse", async () => {
    file("src/broken.ts", "import {");
    expect(await run("--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining('Cannot scan "src/broken.ts"'));
  });

  it("scans a one-megabyte tree with bounded work and finds usages at the end", async () => {
    const padding = 'void "lookalike \'<Icon name=not-an-icon/>\'"; // no icon use\n';
    const repeated = padding.repeat(Math.ceil(256 * 1024 / padding.length));
    for (let index = 0; index < 4; index++) file(`src/page-${index}.tsx`, repeated);
    file("src/page-3.tsx", `${repeated}import { TestHouse } from '$lib/icons';\nconst view = <Icon name="test-arrow"/>;`);
    const start = performance.now();
    expect(await run("--json")).toBe(0);
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(output()).toEqual({ missing: [], unused: ["test:star", "test:unused"], unknown: [] });
  }, 15_000);
});
