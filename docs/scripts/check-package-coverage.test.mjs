import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkPackageCoverage } from "./check-package-coverage.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "docs-package-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function write(path, content) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  await Promise.all([
    write("superfunctions.owners.json", JSON.stringify({
      paths: { packages: {}, examplefn: {}, optionalfn: {}, hiddenfn: {} }, releases: {}, python: {},
    })),
    write("README.md", "## Examples\n\n| Function | Status | Description |\n| --- | --- | --- |\n"),
    write("docs/content/docs/functions/index.md", "<!-- functions -->\n"),
    mkdir(join(root, "packages"), { recursive: true }),
  ]);
  return { root, write };
}

test("requires reference pages for immediate package manifests and accepts nested pages by package identity", async (t) => {
  const { root, write } = await fixture(t);
  await Promise.all([
    write("packages/example/package.json", '{"name":"@example/package"}'),
    write("packages/python-example/pyproject.toml", '[project]\nname = "example-python"\n'),
    write("packages/examples/demo/package.json", '{"name":"test-demo"}'),
    write("docs/content/docs/packages/example.md", "---\ntitle: Example overview\n---\n"),
  ]);

  assert.deepEqual(await checkPackageCoverage(root, {}), {
    ok: false,
    missingPackages: [
      { path: "packages/example", name: "@example/package", registry: "npm" },
      { path: "packages/python-example", name: "example-python", registry: "pypi" },
    ],
    missingFunctions: [],
  });

  await Promise.all([
    write("docs/content/docs/packages/testing/reference/index.mdx", '---\npackage: "@example/package"\n---\n\n<!-- package-facts -->\n'),
    write("docs/content/docs/packages/testing/python.md", '---\npackage: Example_Python\nregistry: pypi\n---\n\n<!-- package-facts -->\n'),
  ]);
  assert.deepEqual(await checkPackageCoverage(root, {}), { ok: true, missingPackages: [], missingFunctions: [] });
});

test("reports a function removed from the directory and honors the configured exclusions", async (t) => {
  const { root, write } = await fixture(t);
  const products = {
    examplefn: { hosts: { live: "examplefn.example.com" } },
    optionalfn: { hosts: { live: "optionalfn.example.com" }, directoryVisibility: "while-listed" },
    hiddenfn: { hosts: { live: "hiddenfn.example.com" }, directoryVisibility: "hidden" },
    otherfn: { hosts: { live: "otherfn.example.com" } },
  };
  const table = "## Examples\n\n| Function | Status | Description |\n| --- | --- | --- |\n";
  await write("README.md", `${table}| ExampleFn | Alpha | An example function. |\n`);
  assert.deepEqual(await checkPackageCoverage(root, products), { ok: true, missingPackages: [], missingFunctions: [] });

  await write("README.md", table);
  assert.deepEqual(await checkPackageCoverage(root, products), {
    ok: false,
    missingPackages: [],
    missingFunctions: ["examplefn"],
  });
});
