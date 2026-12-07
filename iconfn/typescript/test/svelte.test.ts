import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "svelte/compiler";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/command.js";
import { writeFrameworkFixture } from "./fixtures/icon-set.js";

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

function linkPackage(name: string): void {
  const link = join(project, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(dirname(require.resolve(`${name}/package.json`)), link, "junction");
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
    expect(await generate()).toBe(0);
    linkPackage("svelte");
    writeFileSync(join(project, "App.svelte"), [
      '<script lang="ts">',
      '  import { FixtureShape, PlainMark, type IconName } from "./generated/index";',
      '  const name: IconName = "PlainMark";',
      "</script>",
      '<PlainMark size={24} title="Plain marker" data-icon={name} />',
      '<FixtureShape class="outline" idNamespace="example" />',
    ].join("\n"));
    const config = join(project, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true,
      },
      include: ["App.svelte", "generated/**/*.svelte", "generated/index.ts"],
    }));
    const checker = join(dirname(require.resolve("svelte-check/package.json")), "bin", "svelte-check");
    const diagnostics = execFileSync(process.execPath, [checker, "--workspace", project, "--tsconfig", config], {
      cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000,
    });
    expect(diagnostics).toContain("found 0 errors and 0 warnings");
  }, 30_000);

  it("renders and hydrates matching SVG IDs and references across instances and roots", async () => {
    expect(await generate()).toBe(0);
    for (const name of ["svelte", "jsdom"]) linkPackage(name);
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
        "  let { size, title, className, idNamespace } = $props();",
        "</script>",
        '<PlainMark {size} {title} {className} data-example="passed" />',
        '<PlainMark tabindex={0} class="native" className="alias" />',
        "<FixtureShape {idNamespace} />",
        "<FixtureShape {idNamespace} />",
      ].join("\n");
      const { js, warnings } = compile(app, { filename: "App.svelte", generate: target, dev: true });
      expect(warnings).toEqual([]);
      writeFileSync(join(directory, "App.mjs"), js.code);
    }
    cpSync(new URL("./fixtures/render-svelte.mjs", import.meta.url), join(project, "render.mjs"));
    execFileSync(process.execPath, ["--conditions=browser", "--conditions=development", "render.mjs"], {
      cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000,
    });
  }, 30_000);
});
