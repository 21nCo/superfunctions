import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "svelte/compiler";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/command.js";
import { linkFixturePackage, writeFrameworkFixture } from "./fixtures/icon-set.js";
import { addStrokeArtwork } from "./fixtures/stroke-precedence.js";

const require = createRequire(import.meta.url);
const components = ["FixtureShape", "FixtureTurned", "PlainMark"];
let project: string;
let configFile: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-svelte-"));
  configFile = writeFrameworkFixture(project, "svelte");
});

afterEach(() => rmSync(project, { recursive: true, force: true }));

function generate(...flags: string[]) {
  return runCli(["generate", "--config", configFile, ...flags], { log: () => {}, error: () => {} });
}

function output(name: string): string {
  return readFileSync(join(project, "generated", name), "utf8");
}

describe("Svelte target", () => {
  it("generates stable Svelte components and checks their output", async () => {
    expect(await generate()).toBe(0);
    const directory = join(project, "generated");
    const files = readdirSync(directory).sort();
    expect(files).toEqual([
      "FixtureShape.svelte", "FixtureTurned.svelte", "ICON-NOTICES.txt", "PlainMark.svelte", "iconfn-licenses.json", "index.ts",
    ]);
    const sources = Object.fromEntries(files.filter((file) => /\.(svelte|ts)$/.test(file))
      .map((file) => [file, output(file)]));
    expect(sources).toMatchSnapshot();
    expect(await generate("--check")).toBe(0);
    const edit = sources["PlainMark.svelte"] + "<!-- changed -->\n";
    writeFileSync(join(directory, "PlainMark.svelte"), edit);
    expect(await generate("--check")).toBe(1);
    expect(output("PlainMark.svelte")).toBe(edit);
    expect(await generate()).toBe(0);
    expect(await generate("--check")).toBe(0);
  });

  it("type-checks a Svelte consumer using named imports from the generated index", async () => {
    configFile = writeFrameworkFixture(project, "svelte", true);
    expect(await generate()).toBe(0);
    linkFixturePackage(project, "svelte");
    writeFileSync(join(project, "App.svelte"), [
      '<script lang="ts">',
      '  import { FixtureShape, PlainMark, type IconName } from "./generated/index";',
      '  import SpriteIcon from "./sprite/Icon.svelte";',
      '  import type { IconName as SpriteName } from "./sprite/index.js";',
      '  const name: IconName = "PlainMark";',
      '  const spriteName: SpriteName = "fixture-shape";',
      "</script>",
      '<PlainMark size={24} title="Plain marker" data-icon={name} />',
      '<FixtureShape class="outline" idNamespace="example" />',
      '<SpriteIcon name={spriteName} size={24} title="Sprite" />',
    ].join("\n"));
    const config = join(project, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        strict: true, noImplicitReturns: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true,
      },
      include: ["**/*"],
      exclude: ["sprite/Icon.tsx"],
    }));
    const checker = join(dirname(require.resolve("svelte-check/package.json")), "bin", "svelte-check");
    const diagnostics = execFileSync(process.execPath, [checker, "--workspace", project, "--tsconfig", config], {
      cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000,
    });
    expect(diagnostics).toContain("found 0 errors and 0 warnings");
  }, 30_000);

  it("renders titled and decorative sprite icons", async () => {
    configFile = writeFrameworkFixture(project, "svelte", true);
    expect(await generate()).toBe(0);
    linkFixturePackage(project, "svelte");
    writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }));
    const directory = join(project, "sprite");
    const filename = join(directory, "Icon.svelte");
    const { js, warnings } = compile(readFileSync(filename, "utf8"), { filename, generate: "server" });
    expect(warnings).toEqual([]);
    writeFileSync(join(directory, "Icon.js"), js.code);
    const index = ts.transpileModule(readFileSync(join(directory, "index.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(directory, "index.js"), index.outputText);
    const view = execFileSync(process.execPath, ["--input-type=module", "-e", [
      'import Icon from "./sprite/Icon.js";',
      'import { render } from "svelte/server";',
      'const titled = render(Icon, { props: {name: "fixture-shape", title: "An <icon>", size: 32, tabindex: 0, className: "alias", class: "example", viewBox: "0 0 48 48"} });',
      'const decorative = render(Icon, { props: {name: "plain-mark", tabindex: 0, style: "stroke-dasharray: 2 /* gap */ 3"} });',
      'const stroked = render(Icon, { props: {name: "fixture-turned", size: "md", stroke: "strong", width: 10, style: "--iconfn-stroke-width: 8 !important; stroke-dasharray: 2 /* gap */ 3"} });',
      'const filled = render(Icon, { props: {name: "plain-mark", size: "lg", stroke: "regular", height: "2rem"} });',
      'console.log(JSON.stringify([titled.body, decorative.body, stroked.body, filled.body]));',
    ].join("\n")], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
    const [titled, decorative, stroked, filled] = JSON.parse(view);
    expect(titled).toContain('href="/assets/icons.svg?v=2#fixture-shape"');
    expect(titled).toContain('viewBox="0 0 48 48"');
    expect(titled).toMatch(/<use[^>]* width="16"[^>]* height="24"/);
    expect(titled).toContain('width="32"');
    expect(titled).toContain('class="example"');
    expect(titled).toContain('tabindex="0"');
    expect(titled).toContain('role="img"');
    expect(titled).toMatch(/<title>An &lt;icon(?:>|&gt;)<\/title>/);
    expect(decorative).toContain('href="/assets/icons.svg?v=2#plain-mark"');
    expect(decorative).toContain('viewBox="0 0 16 24"');
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).toContain('focusable="false"');
    expect(decorative).not.toContain('tabindex=');
    expect(decorative).not.toContain('<title>');
    expect(decorative).toContain('style="stroke-dasharray: 2 /* gap */ 3"');
    expect(stroked).toMatch(/<svg[^>]*width="10"[^>]*height="var\(--uifn-icon-size-md, 1rem\)"/);
    expect(stroked).toContain('style="--iconfn-stroke-width: 8 !important; stroke-dasharray: 2 /* gap */ 3; '
      + '--iconfn-stroke-width: var(--uifn-icon-stroke-strong, 2.25) !important;"');
    expect(filled).toContain('width="var(--uifn-icon-size-lg, 1.25rem)"');
    expect(filled).toContain('height="2rem"');
    expect(filled).not.toMatch(/stroke="regular"|stroke-width/);
  });

  it("renders and hydrates matching SVG IDs and references across instances and roots", async () => {
    expect(await generate()).toBe(0);
    for (const name of ["svelte", "jsdom"]) linkFixturePackage(project, name);
    for (const target of ["server", "client"] as const) {
      const directory = join(project, target);
      mkdirSync(directory);
      for (const name of components) {
        const filename = `${name}.svelte`;
        const { js, warnings } = compile(output(filename), { filename, generate: target, dev: true });
        expect(warnings.map(({ code, message }) => ({ code, message }))).toEqual([]);
        writeFileSync(join(directory, `${name}.mjs`), js.code);
      }
      const app = [
        "<script>",
        '  import PlainMark from "./PlainMark.mjs";',
        '  import FixtureShape from "./FixtureShape.mjs";',
        '  import FixtureTurned from "./FixtureTurned.mjs";',
        "  let { size, title, className, idNamespace } = $props();",
        "</script>",
        '<PlainMark {size} {title} {className} data-example="passed" />',
        '<PlainMark tabindex={0} class="native" className="alias" />',
        "<FixtureShape {idNamespace} />",
        "<FixtureShape {idNamespace} />",
        '<FixtureTurned size="sm" width="2rem" stroke="regular" style="--iconfn-stroke-width: 8 !important; --uifn-icon-stroke-regular: 3; color: red /* keep */" />',
        '<FixtureTurned style="stroke-dasharray: 2 /* gap */ 3" />',
        '<PlainMark size="2rem" stroke="strong" />',
      ].join("\n");
      const { js, warnings } = compile(app, { filename: "App.svelte", generate: target, dev: true });
      expect(warnings).toEqual([]);
      writeFileSync(join(directory, "App.mjs"), js.code);
    }
    await addStrokeArtwork(project, "svelte");
    cpSync(new URL("./fixtures/render-svelte.mjs", import.meta.url), join(project, "render.mjs"));
    execFileSync(process.execPath, ["--conditions=browser", "--conditions=development", "render.mjs"], {
      cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000,
    });
  }, 30_000);
});
