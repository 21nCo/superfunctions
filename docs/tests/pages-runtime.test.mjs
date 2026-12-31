import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const section = "packages/runtime";
const packages = ["middleware", "queue", "config", "delivery", "envelope", "errors", "metrics", "observability", "webhooks"];
const contentDirectory = new URL("../content/docs/", import.meta.url);

test("the runtime section renders every reference and links it from the package catalog", async (t) => {
  const version = "1.2.3";
  t.mock.method(globalThis, "fetch", () => Response.json({ version, info: { version } }));

  const content = await buildDocsContent(fileURLToPath(contentDirectory));
  const routes = new Set();
  for (const path of Object.keys(content).filter((path) => path.endsWith(".md") || path.endsWith(".mdx"))) {
    const route = buildRoute({ collection: "docs", sourcePath: stripSourceExtension(path), config: docsConfig });
    routes.add(route.path);
  }

  const catalog = content["packages/index.md"];
  const index = content[`${section}/index.md`];
  const meta = JSON.parse(content[`${section}/meta.json`]);
  assert.deepEqual(meta.pages, ["index", ...packages]);

  for (const packageSlug of packages) {
    const path = `${section}/${packageSlug}.md`;
    const name = `@superfunctions/${packageSlug}`;
    const route = `/docs/${section}/${packageSlug}`;
    const source = matter(await readFile(new URL(path, contentDirectory), "utf8"));
    const rendered = matter(content[path]);
    assert.equal(source.data.package, name);
    assert.equal(rendered.data.title, name);
    assert.ok(routes.has(route), route);
    assert.ok(index.includes(`](${route})`), `Section index omits ${name}`);
    assert.ok(catalog.includes(`[\`${name}\`](${route})`), `Catalog omits ${name}`);
    assert.ok(rendered.content.includes(`Published version: [${version}]`), path);
    assert.ok(rendered.content.includes("## Package exports"), path);
    assert.ok(rendered.content.includes(`- \`${name}\``), path);

    const [intro, facts, install] = source.content.trim().split(/\n\n/, 3);
    assert.match(intro, /^[^<#`]/, path);
    assert.equal(facts, "<!-- package-facts -->", path);
    assert.equal(install, "## Install", path);
    assert.match(source.content, /```ts\n[\s\S]+?\n```[\s\S]+?## Main exports\n/, path);
  }

  for (const path of ["index", ...packages]) {
    const markdown = content[`${section}/${path}.md`];
    for (const [, href] of markdown.matchAll(/\]\((\/docs(?:\/[^\s)#]*)?)(?:#[^\s)]*)?\)/g)) {
      assert.ok(routes.has(href), `${path} links to missing route ${href}`);
    }
  }
});
