import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { COMMANDER_VERSION } from "../src/create.js";
import { PLACEHOLDERS, readTemplate, renderTemplate, type TemplateValues } from "../src/template.js";

const values: TemplateValues = {
  name: "@acme/tool",
  bin: "tool",
  description: 'Say "hi" \\ {{bin}}',
  clifnVersion: "0.11.0",
  commanderVersion: COMMANDER_VERSION,
};

const template = await readTemplate();
const rendered = renderTemplate(template, values);
const file = (path: string) => {
  const found = rendered.find((entry) => entry.path === path);
  expect(found, path).toBeDefined();
  return found!.content;
};

describe("template", () => {
  it("holds exactly the starter's files, with .gitignore stored as _gitignore", () => {
    expect(template.map((entry) => entry.path)).toEqual([
      ".github/workflows/ci.yml",
      ".gitignore",
      "README.md",
      "package.json",
      "src/cli.ts",
      "src/commands/completion.ts",
      "src/commands/config.ts",
      "src/commands/hello.ts",
      "test/cli.test.ts",
      "tsconfig.json",
      "vitest.config.ts",
    ]);
  });

  it("uses only the known placeholders", () => {
    for (const entry of template) {
      for (const [, key] of entry.content.matchAll(/\{\{(\w+)\}\}/g)) {
        expect(PLACEHOLDERS, `${entry.path}: {{${key}}}`).toContain(key);
      }
    }
  });

  it("replaces every placeholder in one pass and leaves GitHub expressions alone", () => {
    for (const entry of renderTemplate(template, { ...values, description: "A tool" })) {
      expect(entry.content, entry.path).not.toMatch(/\{\{\w+\}\}/);
    }
    // The description's own "{{bin}}" is written as given, not replaced.
    expect(JSON.parse(file("package.json")).description).toBe(values.description);
    expect(file("README.md")).toContain(values.description);
    expect(file(".github/workflows/ci.yml")).toContain("${{ matrix.node-version }}");
  });

  it("writes a package.json with the bin, ES modules, the scripts and pinned dependencies", () => {
    const manifest = JSON.parse(file("package.json"));
    expect(manifest).toMatchObject({
      name: "@acme/tool",
      type: "module",
      bin: { tool: "dist/cli.js" },
      engines: { node: ">=20" },
      dependencies: { "@clifn/core": "^0.11.0", commander: COMMANDER_VERSION },
    });
    expect(Object.keys(manifest.scripts).sort()).toEqual(["build", "dev", "test"]);
  });

  it("generates projects on the commander range this package is tested with", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(manifest.devDependencies.commander).toBe(COMMANDER_VERSION);
  });

  it("builds and tests on Ubuntu with Node 20 and 22 in CI", () => {
    const workflow = file(".github/workflows/ci.yml");
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("node-version: [20, 22]");
    expect(workflow).toMatch(/run: npm ci --ignore-scripts\n\s+- run: npm run build\n\s+- run: npm test\n/);
  });

  it("names the command and its global flags in src/cli.ts", () => {
    const cli = file("src/cli.ts");
    expect(cli).toContain('const BIN = "tool";');
    for (const flag of ['"--json"', '"-q, --quiet"', '"--verbose"', '"--no-color"', '"-y, --yes"']) {
      expect(cli).toContain(`.option(${flag}`);
    }
  });
});
