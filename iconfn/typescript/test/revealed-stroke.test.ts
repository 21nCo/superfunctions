import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "svelte/compiler";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/command.js";
import { fixtureSet, linkFixturePackage } from "./fixtures/icon-set.js";

const io = { log: () => {}, error: vi.fn() };
const scopedPath = '<path display="none" stroke="currentColor" data-iconfn-stroke="revealed"/>';
const originalPath = '<path display="none" stroke="currentColor"/>';
let project: string;

beforeEach(async () => {
  project = mkdtempSync(join(tmpdir(), "iconfn-revealed-stroke-"));
  fixtureSet(project, "plain", "MIT", {
    icons: {
      mark: { body: originalPath + '<path stroke="red" stroke-width="6"/>' },
      both: { body: '<path stroke="currentColor"/><path stroke="red" stroke-width="6"/>' + originalPath },
    },
  });
  const config = join(project, "iconfn.config.json");
  writeFileSync(config, JSON.stringify({
    icons: ["plain:mark", "plain:both"],
    targets: [{ framework: "react", outDir: "react" }, { framework: "svelte", outDir: "svelte" }],
  }));
  expect(await runCli(["generate", "--config", config], io)).toBe(0);
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

function svgStart(markup: string): string {
  return markup.slice(markup.indexOf("<svg"), markup.indexOf(">", markup.indexOf("<svg")) + 1);
}

function expectScoped(markup: string) {
  expect(markup).toContain(scopedPath);
  expect(markup).toContain('stroke-width:var(--iconfn-inherited-stroke-width, revert-layer)');
  expect(markup).toContain('<path stroke="red" stroke-width="6"/>');
  expect(svgStart(markup)).toMatch(/--iconfn-inherited-stroke-width: ?var\(--uifn-icon-stroke-strong, 2\.25\)/);
  expect(svgStart(markup)).not.toMatch(/stroke-width=/);
}

function expectSameArtwork(markup: string, scoped: string) {
  expect(markup.slice(markup.indexOf(svgStart(markup)) + svgStart(markup).length))
    .toBe(scoped.slice(scoped.indexOf(svgStart(scoped)) + svgStart(scoped).length));
  const root = svgStart(markup);
  expect(root).not.toContain("--iconfn-inherited-stroke-width");
  expect(root).not.toContain("--iconfn-stroke-width");
  expect(root).not.toMatch(/stroke-width=/);
}

describe("revealed stroke tokens", () => {
  it("keep the original artwork when visible geometry already uses the token", () => {
    for (const [file, root] of [
      ["react/PlainBoth.tsx", "strokeWidth={props.strokeWidth ?? strokeToken}"],
      ["svelte/PlainBoth.svelte", 'stroke-width={rest["stroke-width"] ?? strokeToken}'],
    ]) {
      const source = readFileSync(join(project, file), "utf8");
      expect(source).toContain(root);
      expect(source).toContain("var(--iconfn-stroke-width, 6)");
      expect(source).not.toContain("--iconfn-inherited-stroke-width");
    }
  });

  it("toggles React tokens while keeping the same artwork", () => {
    for (const name of ["react", "react-dom"]) linkFixturePackage(project, name);
    const source = readFileSync(join(project, "react", "PlainMark.tsx"), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    writeFileSync(join(project, "react", "PlainMark.cjs"), outputText);
    const rendered = execFileSync(process.execPath, ["-e", [
      'const React = require("react");',
      'const { renderToStaticMarkup } = require("react-dom/server");',
      'const { PlainMark } = require("./react/PlainMark.cjs");',
      "const render = (props) => renderToStaticMarkup(React.createElement(PlainMark, props));",
      'console.log(JSON.stringify([render({ stroke: "strong" }), render({ stroke: "strong", style: { color: "red" } }), render({})]));',
    ].join("\n")], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
    const [scoped, styled, plain] = JSON.parse(rendered) as string[];
    expectScoped(scoped);
    expectSameArtwork(styled, scoped);
    expect(svgStart(styled)).toContain('style="color:red"');
    expectSameArtwork(plain, scoped);
    expect(svgStart(plain)).not.toContain("style=");
  });

  it("toggles Svelte tokens while keeping the same artwork", () => {
    linkFixturePackage(project, "svelte");
    writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }));
    const filename = join(project, "svelte", "PlainMark.svelte");
    const { js, warnings } = compile(readFileSync(filename, "utf8"), { filename, generate: "server" });
    expect(warnings).toEqual([]);
    mkdirSync(join(project, "compiled"));
    writeFileSync(join(project, "compiled", "PlainMark.js"), js.code);
    const rendered = execFileSync(process.execPath, ["--input-type=module", "-e", [
      'import PlainMark from "./compiled/PlainMark.js";',
      'import { render } from "svelte/server";',
      "const view = (props) => render(PlainMark, { props }).body;",
      'console.log(JSON.stringify([view({ stroke: "strong" }), view({ stroke: "strong", style: "color: red" }), view({})]));',
    ].join("\n")], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
    const [scoped, styled, plain] = JSON.parse(rendered) as string[];
    expectScoped(scoped);
    expectSameArtwork(styled, scoped);
    expect(svgStart(styled)).toContain('style="color: red"');
    expectSameArtwork(plain, scoped);
    expect(svgStart(plain)).not.toContain("style=");
  });
});
