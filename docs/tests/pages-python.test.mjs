import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import {
  buildDocsContent, readDocsContent, readPublicOwners, readPublicReleases, readPythonExports, readSharedPackages,
} from "../scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("../content/docs", import.meta.url));
const folder = "packages/python";
const owners = await readPublicOwners();
const packages = (await readSharedPackages(owners, await readPublicReleases(owners)))
  .filter(({ registry }) => registry === "pypi");
const source = await readDocsContent(contentDirectory);

async function build(t) {
  const watched = new Set();
  t.mock.method(globalThis, "fetch", () => Response.json({ version: "7.8.9", info: { version: "7.8.9" } }));
  return { content: await buildDocsContent(contentDirectory, (path) => watched.add(path)), watched };
}

const exportsOf = (page) => /## Package exports\n\n((?:- `.*`\n)+)/.exec(page)?.[1].match(/(?<=`).+(?=`)/g);

test("each shared Python package has a page with its registry version and exports", async (t) => {
  const { content, watched } = await build(t);
  assert.deepEqual(packages.map(({ name }) => name), [
    "superfunctions-core", "superfunctions-fastapi", "superfunctions-flask", "superfunctions-sqlalchemy",
  ]);
  const pages = JSON.parse(content[`${folder}/meta.json`]).pages;
  assert.deepEqual(pages, ["index", ...packages.map(({ name }) => name)]);
  for (const { name, directory } of packages) {
    const page = content[`${folder}/${name}.md`];
    assert.ok(page.includes(`Published version: [7.8.9](https://pypi.org/project/${name}/)`), name);
    assert.deepEqual(exportsOf(page), await readPythonExports(`packages/${directory}`), name);
    assert.ok(watched.has(join(repoRoot, `packages/${directory}/pyproject.toml`)), name);
  }
  assert.deepEqual(exportsOf(content[`${folder}/superfunctions-core.md`]),
    ["auth", "db", "http", "oauth", "schema_helpers"].map((name) => `superfunctions.${name}`));
  assert.deepEqual(exportsOf(content[`${folder}/superfunctions-sqlalchemy.md`]),
    ["superfunctions_sqlalchemy.SQLAlchemyAdapter", "superfunctions_sqlalchemy.create_adapter"]);
});

test("the section index lists only the Python packages, and both maps link to their pages", async (t) => {
  const { content } = await build(t);
  const rows = (path) => content[path].split("\n").filter((line) => line.startsWith("| `"));
  const expected = packages.map(({ name, directory }) =>
    `| \`${directory}\` | [\`${name}\`](/docs/${folder}/${name}) | PyPI | [7.8.9](https://pypi.org/project/${name}/) |`);
  assert.deepEqual(rows(`${folder}/index.md`), expected);
  assert.deepEqual(rows("packages/index.md").filter((row) => row.includes("| PyPI |")), expected);
});

test("no page types a package version, and every sample imports names the packages export", async () => {
  const exported = new Set((await Promise.all(packages.map(({ directory }) => readPythonExports(`packages/${directory}`)))).flat());
  for (const [path, text] of Object.entries(source).filter(([path]) => path.startsWith(`${folder}/`) && path.endsWith(".md"))) {
    assert.doesNotMatch(text.replaceAll(/https?:\/\/[\d.:]+/g, ""), /\b\d+\.\d+\.\d+\b/, path);
    for (const [, module, names] of text.matchAll(/^from (superfunctions\w*(?:\.\w+)?) import (\([^)]*\)|.*)$/gm)) {
      if (module.includes(".")) assert.ok(exported.has(module), `${path}: ${module}`);
      else for (const name of names.match(/\w+/g)) assert.ok(exported.has(`${module}.${name}`), `${path}: ${module}.${name}`);
    }
  }
});

test("exports are read from __all__, and an unreadable list stops the build", async () => {
  const project = (init, packageLine = 'packages = ["src/sample_module"]') => (path) => path.endsWith("pyproject.toml")
    ? `[tool.hatch.build.targets.wheel]\n${packageLine}\n`
    : init;
  assert.deepEqual(
    await readPythonExports("packages/sample", project('__all__ = [\n    # Main "entry"\n    "create",\n    \'Thing\',\n]\n')),
    ["sample_module.create", "sample_module.Thing"],
  );
  await assert.rejects(readPythonExports("packages/sample", project('__all__ = ["create", *others]\n')), /Cannot read __all__/);
  await assert.rejects(readPythonExports("packages/sample", project("", "")), /names no wheel packages/);
});
