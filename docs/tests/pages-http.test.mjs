import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const directory = fileURLToPath(new URL("../content/docs/", import.meta.url));
const section = "packages/http";
const sectionRoute = "/docs/packages/http";
const slugs = ["http", "http-express", "http-fastify", "http-hono", "http-next", "http-sveltekit", "http-openapi"];

test("HTTP package pages keep the core URL and render registry facts and package-map links", async (t) => {
  t.mock.method(globalThis, "fetch", () => Response.json({ version: "1.2.3", info: { version: "1.2.3" } }));
  const content = await buildDocsContent(directory);
  const pages = Object.keys(content).filter((file) => /\.mdx?$/.test(file));
  const routeFor = (file) => buildRoute({
    collection: "docs", sourcePath: stripSourceExtension(file), config: docsConfig,
  }).path;
  const routes = new Set(pages.map(routeFor));
  assert.equal(pages.filter((file) => routeFor(file) === sectionRoute).length, 1);

  const overview = content[`${section}/overview.md`];
  assert.ok(overview, "HTTP section overview exists");
  assert.ok(routes.has(`${sectionRoute}/overview`));

  for (const slug of slugs) {
    const name = `@superfunctions/${slug}`;
    const isCore = slug === "http";
    const file = `${section}/${isCore ? "index" : slug}.md`;
    const route = isCore ? sectionRoute : `${sectionRoute}/${slug}`;
    assert.equal(routeFor(file), route);
    const page = content[file];
    assert.ok(page, `missing package page: ${file}`);
    assert.ok(page.includes(`title: '${name}'`), file);
    assert.ok(page.includes(`Published version: [1.2.3](https://www.npmjs.com/package/${name})`), file);
    assert.ok(page.includes(`## Package exports\n\n- \`${name}\``), file);
    assert.ok(content["packages/index.md"].includes(`[\`${name}\`](${route})`), file);
    assert.ok(overview.includes(`](${route})`), `missing overview link: ${route}`);
  }

  for (const file of pages.filter((path) => path.startsWith(`${section}/`))) {
    for (const [, href] of content[file].matchAll(/\]\((\/docs[^)\s]*)\)/g)) {
      assert.ok(routes.has(href), `${file} links to missing page ${href}`);
    }
  }
});
