import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkPackageCoverage } from "./check-package-coverage.mjs";
import { readSharedManifests, renderDocsContent } from "./content.mjs";

const packagePage = (name, registry) =>
  `---\npackage: ${name}\nregistry: ${registry}\n---\n\n<!-- package-facts -->\n`;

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
      paths: { packages: {}, examplefn: {}, optionalfn: {}, hiddenfn: {} },
      releases: { example: {} },
      python: { "example-python": {} },
    })),
    write("release-packages.json", JSON.stringify([
      { slug: "example", name: "@example/package", path: "packages/example" },
    ])),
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
    invalidPages: [],
  });

  await Promise.all([
    write("docs/content/docs/packages/testing/reference/index.mdx", '---\npackage: "@example/package"\n---\n\n<!-- package-facts -->\n'),
    write("docs/content/docs/packages/testing/python.md", '---\npackage: Example_Python\nregistry: pypi\n---\n\n<!-- package-facts -->\n'),
  ]);
  assert.deepEqual(await checkPackageCoverage(root, {}), {
    ok: true, missingPackages: [], missingFunctions: [], invalidPages: [],
  });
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
  assert.deepEqual(await checkPackageCoverage(root, products), {
    ok: true, missingPackages: [], missingFunctions: [], invalidPages: [],
  });

  await write("README.md", table);
  assert.deepEqual(await checkPackageCoverage(root, products), {
    ok: false,
    missingPackages: [],
    missingFunctions: ["examplefn"],
    invalidPages: [],
  });
});

test("reports invalid pages without losing missing package pages or function rows", async (t) => {
  const { root, write } = await fixture(t);
  await Promise.all([
    write("packages/example/package.json", '{"name":"@example/package"}'),
    write("packages/python-example/pyproject.toml", '[project]\nname = "example-python"\n'),
    write("packages/no-page/package.json", '{"name":"test-no-page"}'),
    write("docs/content/docs/packages/example.md", '---\npackage: "@example/package"\nregistry: [npm]\n---\n\n<!-- package-facts -->\n'),
    write("docs/content/docs/packages/python.md", "---\npackage: example-python\nregistry: pypi\n---\n"),
  ]);

  const result = await checkPackageCoverage(root, { examplefn: { hosts: { live: "examplefn.example.com" } } });
  assert.equal(result.ok, false);
  assert.deepEqual(result.invalidPages, [
    { path: "packages/example.md", message: "Invalid package registry in packages/example.md" },
    { path: "packages/python.md", message: "Missing package facts marker in packages/python.md" },
  ]);
  assert.deepEqual(result.missingPackages.map(({ name }) => name), ["@example/package", "test-no-page", "example-python"]);
  assert.deepEqual(result.missingFunctions, ["examplefn"]);
});

test("counts and renders pages for shared manifests before public registration", async (t) => {
  const { root, write } = await fixture(t);
  await Promise.all([
    write("packages/unregistered-npm/package.json", '{"name":"test-unregistered-npm","exports":"./index.js"}'),
    write("packages/unregistered-python/pyproject.toml", '[project]\nname = "test-unregistered-python"\n'),
  ]);

  const before = await checkPackageCoverage(root, {});
  assert.equal(before.ok, false);
  assert.deepEqual(before.missingPackages.map(({ name }) => name), ["test-unregistered-npm", "test-unregistered-python"]);
  assert.deepEqual(before.invalidPages, []);

  const content = {
    "packages/npm.md": packagePage("test-unregistered-npm", "npm"),
    "packages/python.md": packagePage("Test_Unregistered_Python", "pypi"),
  };
  await Promise.all(Object.entries(content).map(([path, text]) => write(`docs/content/docs/${path}`, text)));
  const after = await checkPackageCoverage(root, {});
  assert.deepEqual(after, { ok: true, missingPackages: [], missingFunctions: [], invalidPages: [] });

  const rendered = await renderDocsContent(content, {
    functions: [], releases: [], publicPython: new Set(), sharedManifests: await readSharedManifests(root),
    readManifest: async (path) => JSON.parse(await readFile(join(root, path, "package.json"), "utf8")),
    fetchRegistry: () => assert.fail("A package without public registration must not query a registry"),
  });
  assert.match(rendered["packages/npm.md"], /Status: Not published\n\n## Package exports\n\n- `test-unregistered-npm`/);
  assert.match(rendered["packages/python.md"], /Status: Not published/);
});

test("coverage and rendering reject package names without a registration or shared manifest", async (t) => {
  const { root, write } = await fixture(t);
  for (const [registry, message] of [
    ["npm", "Unknown workspace package test-unknown"],
    ["pypi", "Unknown package test-unknown on pypi"],
  ]) {
    const path = "packages/unknown.md";
    const page = packagePage("test-unknown", registry);
    await write(`docs/content/docs/${path}`, page);
    const result = await checkPackageCoverage(root, {});
    assert.equal(result.ok, false);
    assert.deepEqual(result.invalidPages, [{ path, message }]);
    await assert.rejects(renderDocsContent({ [path]: page }, {
      functions: [], releases: [], publicPython: new Set(),
    }), { message });
  }
});
