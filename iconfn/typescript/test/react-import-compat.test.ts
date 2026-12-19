import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, expectTypeOf, it } from "vitest";
import schema from "../schema/iconfn.config.schema.json";
import type { IconFnConfig } from "../src/index.js";
import { generate } from "../src/generate/core.js";
import { linkFixturePackage, writeFrameworkFixture } from "./fixtures/icon-set.js";

const require = createRequire(import.meta.url);
let project: string;
let configFile: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-react-imports-"));
  configFile = writeFrameworkFixture(project, "react");
});

afterEach(() => rmSync(project, { recursive: true, force: true }));

it("resolves the React barrel and interaction helper in bundler and Node ESM projects", async () => {
  writeFileSync(configFile, JSON.stringify({
    icons: ["plain:mark", { name: "Shape", default: "base", variants: { base: "fixture:shape", hover: "fixture:turned" } }],
    targets: [
      { framework: "react", outDir: "bundler", extensionlessImports: true },
      { framework: "react", outDir: "node" },
    ],
  }));
  await generate(configFile);
  expect(await generate(configFile, { check: true })).toEqual([]);

  const barrel = readFileSync(join(project, "bundler/index.ts"), "utf8");
  expect(barrel).toContain('export { PlainMark } from "./PlainMark";');
  expect(barrel).toContain('export { Shape } from "./Shape";');
  const family = readFileSync(join(project, "bundler/Shape.tsx"), "utf8");
  expect(family).toContain('from "./iconfn-interaction";');
  expect(family).toContain('from "./types";');

  const bundled = await build({
    absWorkingDir: project,
    stdin: { contents: 'export { PlainMark, Shape } from "./bundler/index";', resolveDir: project },
    bundle: true,
    format: "esm",
    packages: "external",
    metafile: true,
    write: false,
  });
  expect(Object.keys(bundled.metafile.inputs)).toEqual(expect.arrayContaining([
    "bundler/PlainMark.tsx", "bundler/Shape.tsx", "bundler/iconfn-interaction.ts",
  ]));

  linkFixturePackage(project, "react");
  linkFixturePackage(project, "@types/react");
  writeFileSync(join(project, "package.json"), '{"type":"module"}');
  execFileSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--strict", "--skipLibCheck", "--target", "es2022",
    "--module", "nodenext", "--jsx", "react-jsx", "--outDir", "compiled", "node/index.ts",
  ], { cwd: project, timeout: 20_000 });
  execFileSync(process.execPath, ["--input-type=module", "--eval", [
    'import { PlainMark, Shape } from "./compiled/index.js";',
    'if (!PlainMark.render || !Shape.render) throw new Error("Missing React components");',
  ].join("\n")], { cwd: project, timeout: 10_000 });
}, 40_000);

it("rejects the React-only option on a Svelte target", async () => {
  writeFileSync(configFile, JSON.stringify({
    icons: ["plain:mark"],
    targets: [{ framework: "svelte", outDir: "generated", extensionlessImports: true }],
  }));
  await expect(generate(configFile)).rejects.toThrow("$/targets/0/framework");
});

it("keeps existing Svelte targets valid when consumers apply schema defaults", () => {
  const target = { framework: "svelte", outDir: "generated" };
  const validate = new Ajv({ useDefaults: true }).compile(schema);
  expect(validate({ icons: ["plain:mark"], targets: [target] })).toBe(true);
  expect(target).not.toHaveProperty("extensionlessImports");
});

it("keeps SDK targets extendable and assignable to records", () => {
  type Target = IconFnConfig["targets"][number];
  interface LabeledTarget extends Target {
    label: string;
  }
  expectTypeOf<Target>().toExtend<Record<string, unknown>>();
  expectTypeOf<LabeledTarget>().toExtend<Target>();
});
