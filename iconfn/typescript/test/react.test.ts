import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/command.js";
import { linkFixturePackage, writeFrameworkFixture } from "./fixtures/icon-set.js";
import { addStrokeArtwork } from "./fixtures/stroke-precedence.js";

const require = createRequire(import.meta.url);
const react19 = createRequire(require.resolve("@iconfn/react-19-test/package.json"));
let project: string;
let configFile: string;
const io = { log: () => {}, error: vi.fn() };

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-react-"));
  configFile = writeFrameworkFixture(project, "react");
});

afterEach(() => {
  io.error.mockClear();
  rmSync(project, { recursive: true, force: true });
});

function generate(...flags: string[]) {
  return runCli(["generate", "--config", configFile, ...flags], io);
}

describe("React target", () => {
  it("generates stable typed components and reports stale output", async () => {
    expect(await generate()).toBe(0);
    const output = join(project, "generated");
    const files = readdirSync(output).sort();
    expect(files).toEqual([
      "FixtureShape.tsx", "FixtureTurned.tsx", "ICON-NOTICES.txt", "PlainMark.tsx", "iconfn-licenses.json", "index.ts", "types.ts",
    ]);
    const sources = Object.fromEntries(files.filter((file) => /\.tsx?$/.test(file))
      .map((file) => [file, readFileSync(join(output, file), "utf8")]));
    expect(sources).toMatchSnapshot();
    expect(await generate("--check")).toBe(0);
    const edit = join(output, "PlainMark.tsx");
    writeFileSync(edit, sources["PlainMark.tsx"] + "// change\n");
    expect(await generate("--check")).toBe(1);
    expect(readFileSync(edit, "utf8")).toBe(sources["PlainMark.tsx"] + "// change\n");
    expect(await generate()).toBe(0);
    expect(await generate("--check")).toBe(0);
  });

  it.each(["Index", "Types"])("rejects %s before it can clash with a shared module", async (name) => {
    writeFileSync(configFile, JSON.stringify({
      icons: [{ icon: "plain:mark", name }],
      targets: [{ framework: "react", outDir: "generated" }],
    }));
    expect(await generate()).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(`React target reserves the component name "${name}"`));
    expect(readdirSync(project)).not.toContain("generated");
  });

  it.each([
    ["18", require],
    ["19", react19],
  ])("typechecks and renders components with React %s", async (major, resolver) => {
    configFile = writeFrameworkFixture(project, "react", true);
    expect(await generate()).toBe(0);
    expect(resolver("@types/react/package.json").version.split(".")[0]).toBe(major);
    for (const name of ["react", "react-dom", "@types/react"]) linkFixturePackage(project, name, resolver);
    linkFixturePackage(project, "jsdom", require);
    writeFileSync(join(project, "example.tsx"), [
      'import { createRef } from "react";',
      'import { PlainMark, type IconName } from "./generated";',
      'import type { IconProps } from "./generated/types.js";',
      'import { Icon as SpriteIcon } from "./sprite/Icon.js";',
      'import type { IconName as SpriteName } from "./sprite/index.js";',
      'const spriteName: SpriteName = "fixture-shape";',
      'export const spriteElement = <SpriteIcon name={spriteName} title="Sprite" ref={createRef<SVGSVGElement>()} />;',
      '// @ts-expect-error The sprite only accepts generated names.',
      'export const unknownSprite = <SpriteIcon name="unknown" />;',
      'const name: IconName = "PlainMark";',
      'const props: IconProps = { size: 24, title: "Example" };',
      'export const element = <PlainMark {...props} data-icon={name} ref={createRef<SVGSVGElement>()} />;',
      'const withChildren = { ...props, children: <span /> };',
      '// @ts-expect-error An icon owns its SVG body.',
      'export const invalid = <PlainMark {...withChildren} />;',
    ].join("\n"));
    execFileSync(process.execPath, [
      require.resolve("typescript/bin/tsc"),
      "--strict", "--skipLibCheck", "--noImplicitReturns", "--noUnusedLocals", "--noUnusedParameters", "--target", "es2022", "--module", "node16", "--jsx", "react-jsx",
      "--outDir", "compiled", "example.tsx",
    ], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
    await addStrokeArtwork(project, "react");
    cpSync(new URL("./fixtures/render-react.cjs", import.meta.url), join(project, "render.cjs"));
    execFileSync(process.execPath, ["render.cjs", major], { cwd: project, encoding: "utf8", stdio: "pipe", timeout: 20_000 });
  }, 45_000);
});
