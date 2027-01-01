import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, compileSvelteContent, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("../content/docs/", import.meta.url));
const guides = [
  ["database-and-migrations", "Database and migrations"],
  ["requests-sign-in-and-errors", "Requests, sign-in and errors"],
  ["going-to-production", "Going to production"],
];

test("the three architecture guides render at their public paths and link to existing pages", async (t) => {
  t.mock.method(globalThis, "fetch", () => Response.json({ version: "1.2.3", info: { version: "1.2.3" } }));
  const content = await buildDocsContent(contentDirectory);
  const pages = new Map();
  for (const [file, source] of Object.entries(content)) {
    if (!/\.mdx?$/.test(file)) continue;
    const { data, content: body } = matter(source);
    const sourcePath = stripSourceExtension(file);
    const { path } = buildRoute({ collection: "docs", sourcePath, frontmatter: data, config: docsConfig });
    if (!pages.has(path)) pages.set(path, []);
    pages.get(path).push({ sourcePath, body, title: data.title });
  }

  for (const [slug, title] of guides) {
    const path = `/docs/together/${slug}`;
    const entries = pages.get(path);
    assert.equal(entries?.length, 1, `expected exactly one guide at ${path}`);
    const [{ sourcePath, body, title: pageTitle }] = entries;
    assert.equal(pageTitle, title);
    compileSvelteContent({ source: body, sourcePath, compatPreset: docsConfig.compat?.preset ?? "none" });
    for (const [, href] of body.matchAll(/\]\((\/docs[^)\s]*)\)/g)) {
      assert.ok(pages.has(href), `${path} links to missing page ${href}`);
    }
  }
});
