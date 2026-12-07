import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/command.js";
import { fixtureSet } from "./fixtures/icon-set.js";

const require = createRequire(import.meta.url);
const react19 = createRequire(require.resolve("@iconfn/react-19-test/package.json"));
let project: string;
let configFile: string;
const io = { log: () => {}, error: vi.fn() };

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-react-"));
  configFile = join(project, "iconfn.config.json");
  fixtureSet(project, "fixture", "CC-BY-4.0", {
    icons: {
      shape: { body: '<defs><path id="shape"/></defs><use href="#shape" fill="url(#shape)"/>' },
      arrow: { body: '<path d="M0 0"/>' },
    },
    aliases: { turned: { parent: "arrow", rotate: 1 } },
  });
  fixtureSet(project, "plain", "MIT", { icons: { mark: { body: "<circle/>" } } });
  writeFileSync(configFile, JSON.stringify({
    icons: ["plain:mark", "fixture:turned", "fixture:shape"],
    targets: [{ framework: "react", outDir: "generated" }],
  }));
});

afterEach(() => {
  io.error.mockClear();
  rmSync(project, { recursive: true, force: true });
});

function generate(...flags: string[]) {
  return runCli(["generate", "--config", configFile, ...flags], io);
}

function linkPackage(name: string, resolver: NodeJS.Require): void {
  const link = join(project, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(dirname(resolver.resolve(`${name}/package.json`)), link, "junction");
}

describe("React target", () => {
  it("generates stable typed components and reports stale output", () => {
    expect(generate()).toBe(0);
    const output = join(project, "generated");
    const files = readdirSync(output).sort();
    expect(files).toEqual([
      "FixtureShape.tsx", "FixtureTurned.tsx", "ICON-NOTICES.txt", "PlainMark.tsx", "iconfn-licenses.json", "index.ts", "types.ts",
    ]);
    const sources = Object.fromEntries(files.filter((file) => /\.tsx?$/.test(file))
      .map((file) => [file, readFileSync(join(output, file), "utf8")]));
    expect(sources).toMatchSnapshot();
    expect(generate("--check")).toBe(0);
    const edit = join(output, "PlainMark.tsx");
    writeFileSync(edit, sources["PlainMark.tsx"] + "// change\n");
    expect(generate("--check")).toBe(1);
    expect(readFileSync(edit, "utf8")).toBe(sources["PlainMark.tsx"] + "// change\n");
    expect(generate()).toBe(0);
    expect(generate("--check")).toBe(0);
  });

  it.each(["Index", "Types"])("rejects %s before it can clash with a shared module", (name) => {
    writeFileSync(configFile, JSON.stringify({
      icons: [{ icon: "plain:mark", name }],
      targets: [{ framework: "react", outDir: "generated" }],
    }));
    expect(generate()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(`React target reserves the component name "${name}"`));
    expect(readdirSync(project)).not.toContain("generated");
  });

  it.each([
    ["18", require],
    ["19", react19],
  ])("typechecks and renders components with React %s", (major, resolver) => {
    expect(generate()).toBe(0);
    expect(resolver("@types/react/package.json").version.split(".")[0]).toBe(major);
    for (const name of ["react", "react-dom", "@types/react"]) linkPackage(name, resolver);
    linkPackage("jsdom", require);
    writeFileSync(join(project, "example.tsx"), [
      'import { createRef } from "react";',
      'import { PlainMark, type IconName } from "./generated";',
      'import type { IconProps } from "./generated/types.js";',
      'const name: IconName = "PlainMark";',
      'const props: IconProps = { size: 24, title: "Example" };',
      'export const element = <PlainMark {...props} data-icon={name} ref={createRef<SVGSVGElement>()} />;',
      'const withChildren = { ...props, children: <span /> };',
      '// @ts-expect-error An icon owns its SVG body.',
      'export const invalid = <PlainMark {...withChildren} />;',
    ].join("\n"));
    execFileSync(process.execPath, [
      require.resolve("typescript/bin/tsc"),
      "--strict", "--skipLibCheck", "--noUnusedLocals", "--noUnusedParameters", "--target", "es2022", "--module", "node16", "--jsx", "react-jsx",
      "--outDir", "compiled", "example.tsx",
    ], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
    cpSync(new URL("./fixtures/render-react.cjs", import.meta.url), join(project, "render.cjs"));
    execFileSync(process.execPath, ["render.cjs", major], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
  }, 45_000);
});
