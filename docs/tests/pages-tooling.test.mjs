import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("../content/docs", import.meta.url));
const tooling = "packages/tooling";
const packageExports = {
  cli: [""],
  admin: [""],
  "docs-theme": ["", "/mermaid", "/root", "/tokens.css"],
  evidence: ["", "/node", "/schema/evidence-record.v1.json", "/package.json"],
  "feature-map": ["", "/node", "/schema/feature-map.v1.json"],
  project: ["", "/source", "/files", "/package.json"],
};
const unpublished = new Set(["@superfunctions/feature-map", "@superfunctions/project"]);

test("tooling pages render manifest exports, registry status, and working links", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "pypi.org") return Response.json({ info: { version: "1.2.3" } });
    const name = decodeURIComponent(pathname.split("/")[1]);
    return unpublished.has(name)
      ? new Response(null, { status: 404 })
      : Response.json({ version: "1.2.3" });
  });

  const files = await buildDocsContent(contentDirectory);
  const routes = new Map(Object.entries(files).filter(([path]) => /\.mdx?$/.test(path)).map(([path, source]) => {
    const { data } = matter(source);
    const { path: href } = buildRoute({
      collection: "docs",
      sourcePath: stripSourceExtension(path),
      frontmatter: data,
      config: docsConfig,
    });
    return [href, { data, source }];
  }));

  const section = "/docs/" + tooling;
  const index = routes.get(section);
  assert.equal(index?.data.title, "Tooling");
  assert.deepEqual(JSON.parse(files[tooling + "/meta.json"]).pages, ["index", ...Object.keys(packageExports)]);

  for (const [slug, subpaths] of Object.entries(packageExports)) {
    const name = "@superfunctions/" + slug;
    const href = section + "/" + slug;
    const page = routes.get(href);
    assert.equal(page?.data.title, name, href);
    const { content } = matter(page.source);
    const [introduction, release] = content.trim().split("\n\n");
    assert.match(introduction, /^Use /, href);
    if (unpublished.has(name)) {
      assert.equal(release, "Status: Not published", href);
      assert.doesNotMatch(content, /npm install/, href);
    } else {
      assert.equal(release, "Published version: [1.2.3](https://www.npmjs.com/package/" + name + ")", href);
    }

    const exportsSection = content.split("## Package exports\n\n")[1]?.split("\n\n")[0];
    assert.equal(exportsSection, subpaths.map((subpath) => "- `" + name + subpath + "`").join("\n"), href);
    assert.match(content, /## Install\n[\s\S]+## Main exports\n/, href);
    assert.ok(index.source.includes("](" + href + ")"), "section index links to " + href);
    assert.ok(files["packages/index.md"].includes("](" + href + ")"), "package directory links to " + href);
  }

  for (const [href, { source }] of routes) {
    if (href !== section && !href.startsWith(section + "/")) continue;
    for (const [, target] of source.matchAll(/\]\((\/docs[^)#\s]*)/g)) {
      assert.ok(routes.has(target), href + " links to missing page " + target);
    }
  }
});
