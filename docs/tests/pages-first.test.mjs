import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import { loadConfigFromFile } from "vite";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import docsConfig from "../docsfn.config.mjs";
import {
  assertFunctionCoverage, buildDocsContent, publicFunctionSites, readPublicOwners, readStatuses, renderDocsContent,
} from "../scripts/content.mjs";

const docsRoot = fileURLToPath(new URL("../", import.meta.url));
const contentDirectory = join(docsRoot, "content/docs");
const mapPage = "packages/index.md";
const mapSource = "---\ntitle: Packages\n---\n\n<!-- package-map -->\n";
const pageSource = (name) => `---\npackage: "${name}"\n---\n\n<!-- package-facts -->\n`;

function renderPackage({ manifest, fetchRegistry, path = "packages/test-package.md" }) {
  const { name } = manifest;
  return renderDocsContent({ [path]: pageSource(name), [mapPage]: mapSource }, {
    functions: [],
    sharedPackages: [{ directory: "test-package", name, registry: "npm" }],
    releases: [{ name, path: "packages/test-package" }],
    readManifest: async () => manifest,
    fetchRegistry,
  });
}

test("the first six pages render and every internal page link resolves", async (t) => {
  t.mock.method(globalThis, "fetch", (url) => url.startsWith("https://pypi.org/")
    ? Response.json({ info: { version: "1.2.3" } })
    : Response.json({ version: "1.2.3" }));
  const content = await buildDocsContent(contentDirectory);
  const paths = new Set(Object.keys(content).filter((path) => /\.mdx?$/.test(path)).map((path) =>
    buildRoute({ collection: "docs", sourcePath: stripSourceExtension(path), config: docsConfig }).path,
  ));
  for (const path of ["getting-started", "common-pattern", "choosing", "packages", "super-console", "help"]) {
    assert.ok(paths.has(`/docs/${path}`), path);
  }
  for (const [file, body] of Object.entries(content)) {
    for (const [, link] of body.matchAll(/\]\((\/docs[^)#\s]*)/g)) {
      assert.ok(paths.has(link), `${file} links to missing page ${link}`);
    }
  }

  const directories = (await readdir(join(repoRoot, "packages"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  const rows = content[mapPage].split("\n").filter((line) => line.startsWith("| `"));
  assert.deepEqual(rows.map((row) => row.split("`")[1]), directories);
  assert.match(content[mapPage], /\| `http` \| \[`@superfunctions\/http`\]\(\/docs\/packages\/http\) \| npm \| \[1\.2\.3\]/);
  assert.match(content[mapPage], /\| `python-core` \| \[`superfunctions-core`\]\(\/docs\/packages\/python\/superfunctions-core\) \| PyPI \| \[1\.2\.3\]/);
  assert.match(content[mapPage], /\| `examples` \| — \| — \| No registry package \|/);
});

test("a reserved npm latest tag does not hide a tagged prerelease", async () => {
  const name = "@example/test-package";
  const version = "0.1.0-rc.1";
  const calls = [];
  const files = await renderPackage({
    manifest: { name, exports: "./index.js" },
    fetchRegistry(url) {
      calls.push(url);
      return url.endsWith("/latest")
        ? Response.json({ version: "0.0.0" })
        : Response.json({ "dist-tags": { latest: "0.0.0", rc: version }, versions: { "0.0.0": {}, [version]: {} } });
    },
  });
  assert.equal(calls.length, 2, "the map and reference page share registry lookups");
  for (const path of [mapPage, "packages/test-package.md"]) {
    assert.match(files[path], /Prerelease \[0\.1\.0-rc\.1\].*\(rc\)/);
    assert.doesNotMatch(files[path], /0\.0\.0/);
  }
});

test("null exports retain the legacy main entry and a nested package page is linked", async () => {
  const name = "@example/test-package";
  const path = "packages/testing/test-package/index.mdx";
  const files = await renderPackage({
    manifest: { name, exports: null, main: "./index.js" },
    fetchRegistry: () => Response.json({ version: "1.2.3" }),
    path,
  });
  assert.match(files[path], /## Package exports\n\n- `@example\/test-package`/);
  assert.match(files[mapPage], /\[`@example\/test-package`\]\(\/docs\/packages\/testing\/test-package\)/);
});

test("the local preview reloads when a manifest used by the content changes", async (t) => {
  let version = "1.2.3";
  t.mock.method(globalThis, "fetch", () => Response.json({ version, info: { version } }));
  const { config } = await loadConfigFromFile({ command: "serve", mode: "development" }, join(docsRoot, "vite.config.ts"), docsRoot);
  const plugin = config.plugins.flat(Infinity).find(({ name }) => name === "superfunctions-docs-content");
  const virtual = plugin.resolveId("virtual:superfunctions-docs");
  const watched = new Set();
  const messages = [];
  const invalidated = [];
  let onChange;
  plugin.configureServer({
    watcher: {
      add: (paths) => [paths].flat().forEach((path) => watched.add(path)),
      on: (event, callback) => {
        assert.equal(event, "all");
        onChange = callback;
      },
    },
    moduleGraph: {
      getModuleById: (id) => id,
      invalidateModule: (entry) => invalidated.push(entry),
    },
    ws: { send: (message) => messages.push(message) },
  });

  assert.match(await plugin.load(virtual), /Published version: \[1\.2\.3\]/);
  const manifest = join(repoRoot, "packages/http/package.json");
  assert.ok(watched.has(manifest));
  assert.ok(watched.has(join(repoRoot, "packages")));
  onChange("change", join(repoRoot, "packages/http/README.md"));
  assert.deepEqual(invalidated, []);
  version = "1.2.4";
  onChange("change", manifest);
  assert.deepEqual(invalidated, [virtual]);
  assert.deepEqual(messages, [{ type: "full-reload" }]);
  assert.match(await plugin.load(virtual), /Published version: \[1\.2\.4\]/);
});

test("removing a live function from the README first requires while-listed visibility", async () => {
  const owners = await readPublicOwners();
  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  const statuses = readStatuses(readme);
  const sites = publicFunctionSites(docsProducts, owners.paths);
  assert.doesNotThrow(() => assertFunctionCoverage(statuses, sites));
  const [slug] = sites.find(([, product]) => product.directoryVisibility !== "while-listed");
  statuses.delete(slug);
  assert.throws(() => assertFunctionCoverage(statuses, sites), /Set directoryVisibility to "while-listed" before removing/);
  const updated = sites.map(([key, product]) => [key, key === slug ? { ...product, directoryVisibility: "while-listed" } : product]);
  assert.doesNotThrow(() => assertFunctionCoverage(statuses, updated));
});
