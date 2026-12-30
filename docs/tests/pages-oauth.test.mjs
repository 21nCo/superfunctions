import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const section = "packages/auth";
const docsPath = "/docs/" + section;
const contentDirectory = fileURLToPath(new URL("../content/docs/", import.meta.url));
const packages = [
  "auth", "oauth-core", "oauth-flow", "oauth-http", "oauth-providers",
  "oauth-router", "oauth-storage", "oauth-testing",
];

test("the authentication section resolves all eight package pages and their links", async (t) => {
  t.mock.method(globalThis, "fetch", () => Response.json({
    version: "1.2.3",
    info: { version: "1.2.3" },
  }));
  const content = await buildDocsContent(contentDirectory);
  const index = content[section + "/index.md"];
  assert.ok(index, "section index is present");
  const indexLinks = [...index.matchAll(/\]\(([^)\s]+)\)/g)];
  assert.ok(indexLinks.some(([, href]) => href === "https://authfn.com/docs"), "section points to AuthFn's docs");
  assert.deepEqual(JSON.parse(content[section + "/meta.json"]).pages, ["index", ...packages]);

  const map = content["packages/index.md"];
  for (const slug of packages) {
    const name = "@superfunctions/" + slug;
    const file = section + "/" + slug + ".md";
    const raw = await readFile(join(contentDirectory, file), "utf8");
    assert.equal(matter(raw).data.package, name);
    assert.ok(raw.includes("<!-- package-facts -->"), file);

    const page = matter(content[file]);
    assert.equal(page.data.title, name);
    assert.ok(page.content.includes("Published version: [1.2.3](https://www.npmjs.com/package/" + name + ")"), file);
    assert.ok(page.content.includes("## Package exports\n\n- `" + name + "`"), file);
    assert.ok(page.content.includes("npm install") && page.content.includes("```js\n"), file);
    assert.ok(map.includes("[`" + name + "`](" + docsPath + "/" + slug + ")"), file);
    assert.ok(index.includes("](" + docsPath + "/" + slug + ")"), file);
  }

  const routes = new Set();
  for (const [path, source] of Object.entries(content)) {
    if (!/\.mdx?$/.test(path)) continue;
    routes.add(buildRoute({
      collection: "docs",
      sourcePath: stripSourceExtension(path),
      frontmatter: matter(source).data,
      config: docsConfig,
    }).path);
  }

  for (const page of ["index", ...packages]) {
    const file = section + "/" + page + ".md";
    for (const [, href] of content[file].matchAll(/\]\((\/docs(?:\/[^\s)#?]*)?)(?:[?#][^\s)]*)?\)/g)) {
      assert.ok(routes.has(href), file + " links to missing page " + href);
    }
  }
});
