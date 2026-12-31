import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const section = "packages/data-files";
const packages = [
  "db", "files", "storage", "storage-azure", "storage-gcs", "storage-local",
  "storage-minio", "storage-r2", "storage-s3",
];

test("the data and files section renders all package references with facts and live routes", async (t) => {
  const version = "1.2.3";
  t.mock.method(globalThis, "fetch", (url) => url.startsWith("https://pypi.org/")
    ? Response.json({ info: { version } })
    : Response.json({ version }));

  const content = await buildDocsContent(fileURLToPath(new URL("../content/docs/", import.meta.url)));
  const routes = new Set(Object.keys(content).filter((file) => /\.mdx?$/.test(file)).map((file) =>
    buildRoute({ collection: "docs", sourcePath: stripSourceExtension(file), config: docsConfig }).path,
  ));
  const index = content[`${section}/index.md`];
  assert.ok(index, "section index");
  assert.ok(routes.has(`/docs/${section}`), "section index route");

  for (const slug of packages) {
    const file = `${section}/${slug}.md`;
    const page = content[file];
    const route = `/docs/${section}/${slug}`;
    const packageName = `@superfunctions/${slug}`;
    assert.ok(page, file);
    assert.ok(routes.has(route), route);
    assert.ok(index.includes(`](${route})`), `section index links to ${slug}`);
    assert.ok(content["packages/index.md"].includes(`[\`${packageName}\`](${route})`), `package map links to ${slug}`);
    assert.ok(page.includes(`title: '${packageName}'`), `${slug} gets its title from the package name`);
    assert.ok(page.includes(`Published version: [${version}]`), `${slug} shows the registry version`);
    assert.ok(page.includes(`## Package exports\n\n- \`${packageName}\`\n`), `${slug} shows its root export`);
    assert.ok(page.includes(`npm install ${packageName}`), `${slug} has an install command`);
    assert.match(page, /^\`\`\`ts$/m, `${slug} has a TypeScript example`);
  }

  for (const [file, page] of Object.entries(content)) {
    if (!file.startsWith(`${section}/`) || !file.endsWith(".md")) continue;
    for (const [, route] of page.matchAll(/\]\((\/docs(?:\/[^)#\s]*)?)\)/g)) {
      assert.ok(routes.has(route), `${file} links to missing route ${route}`);
    }
  }
});
