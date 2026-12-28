import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, expectTypeOf, it } from "vitest";
import schema from "../schema/iconfn.config.schema.json";
import { defineIconTarget, type IconFnConfig } from "../src/index.js";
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

it("enforces React-only target options through the opt-in SDK types and constructor", () => {
  const reactTarget = { framework: "react" as const, outDir: "icons", extensionlessImports: true };
  const svelteTarget = { framework: "svelte" as const, outDir: "icons" };
  expect(defineIconTarget(reactTarget)).toBe(reactTarget);
  expect(defineIconTarget(svelteTarget)).toBe(svelteTarget);

  linkFixturePackage(project, "@types/node");
  const fixture = readFileSync(new URL("./fixtures/strict-target-consumer.mts", import.meta.url), "utf8");
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  writeFileSync(join(project, "strict-target-consumer.mts"), fixture);

  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      resolveJsonModule: true,
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      types: ["node"],
      noEmit: true,
      paths: { "@iconfn/core": [entry] },
    },
    files: ["strict-target-consumer.mts"],
  }));

  execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.json"], {
    cwd: project,
    timeout: 20_000,
  });
}, 40_000);

it("diagnoses both boolean values of extensionlessImports on every non-React framework", async () => {
  for (const framework of ["svelte", "svg", "sprite"] as const) {
    for (const extensionlessImports of [true, false]) {
      writeFileSync(configFile, JSON.stringify({
        icons: ["plain:mark"],
        targets: [{ framework, outDir: "generated", extensionlessImports }],
      }));
      await expect(generate(configFile)).rejects.toThrow("$/targets/0/framework");
    }
  }
  const validate = new Ajv().compile(schema);
  for (const target of [
    { framework: "react", outDir: "generated", extensionlessImports: true },
    { framework: "react", outDir: "generated", extensionlessImports: false },
    { framework: "svelte", outDir: "generated" },
    { framework: "svg", outDir: "generated" },
    { framework: "sprite", outDir: "generated" },
  ]) {
    expect(validate({ icons: ["plain:mark"], targets: [target] })).toBe(true);
  }
});
