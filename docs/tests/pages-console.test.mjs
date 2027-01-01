import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildManifest } from "@docsfn/core";
import { FsContentProvider } from "@docsfn/provider-fs";
import docsConfig from "../docsfn.config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const content = { root, docsDir: docsConfig.content.docsDir };
const section = "/docs/super-console";
const guides = new Map([
  ["install-and-connect", "Install and connect"],
  ["modules", "Modules"],
  ["permissions-audit-and-confirmations", "Permissions, audit and confirmations"],
  ["rest-typescript-and-mcp", "REST, TypeScript and MCP"],
  ["add-your-own-module", "Add your own module"],
]);

test("all five Super Console guides render as discoverable pages with valid docs links", async () => {
  const manifest = await buildManifest(new FsContentProvider(content), { ...docsConfig, content });
  const pages = new Map(Object.values(manifest.pages).map((page) => [page.path, page]));
  const sidebar = JSON.stringify(manifest.sidebars);

  assert.ok(pages.has(section), "the existing overview is still reachable");
  for (const [slug, title] of guides) {
    const route = `${section}/${slug}`;
    assert.equal(pages.get(route)?.title, title);
    assert.ok(sidebar.includes(`"${route}"`), `${route} is in the sidebar`);

    const source = await readFile(new URL(`../content/docs/super-console/${slug}.md`, import.meta.url), "utf8");
    assert.match(source, /^---\n[\s\S]*?\n---\n\n\*\*Super Console is alpha and built from source\.\*\*/);
    for (const [, link] of source.matchAll(/\]\((\/docs[^)#\s]*)/g)) {
      assert.ok(pages.has(link), `${slug} links to missing page ${link}`);
    }
  }
});

test("public modules marked unavailable in the source are documented as unavailable", async () => {
  const modules = await readFile(new URL("../content/docs/super-console/modules.md", import.meta.url), "utf8");
  for (const id of ["clifn", "extfn"]) {
    const source = await readFile(new URL(`../../${id}/admin/src/index.ts`, import.meta.url), "utf8");
    assert.match(source, /availability:\s*['"]unavailable['"]/);
    assert.ok(modules.includes(`| \`${id}\` | Unavailable |`));
  }
});
