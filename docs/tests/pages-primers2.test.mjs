import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import { docsProducts } from "../../scripts/cloudflare-docs/config.mjs";
import { findInternalTerms } from "../../scripts/docs-site/internal-terms.mjs";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("../content/docs", import.meta.url));
const primers = [
  { slug: "mcpfn", title: "McpFn", followsCommonPattern: true },
  { slug: "langfn", title: "LangFn", followsCommonPattern: false },
  { slug: "memoryfn", title: "MemoryFn", followsCommonPattern: false },
  { slug: "uifn", title: "UIFn", followsCommonPattern: false },
  { slug: "iconfn", title: "IconFn", followsCommonPattern: false },
  { slug: "apifn", title: "ApiFn", followsCommonPattern: false },
  { slug: "clifn", title: "CliFn", followsCommonPattern: false },
  { slug: "hostfn", title: "HostFn", followsCommonPattern: false },
  { slug: "extfn", title: "ExtFn", followsCommonPattern: false },
  { slug: "catchfn", title: "CatchFn", followsCommonPattern: false },
  { slug: "logfn", title: "LogFn", followsCommonPattern: false },
  { slug: "watchfn", title: "WatchFn", followsCommonPattern: false },
];
const excludedSlugs = Object.entries(docsProducts)
  .filter(([, product]) => product.directoryVisibility === "hidden" || product.directoryVisibility === "while-listed")
  .map(([slug]) => slug);
const excludedPattern = new RegExp(`\\b(?:${excludedSlugs.join("|")})\\b`, "i");
const requiredSections = [
  "## When to use it",
  "## When not to use it",
  "## Server pattern",
  "## Install",
  "## Smallest example",
  "## What it works with",
  "## Full documentation",
];

test("all twelve primers render, link from the function index, and resolve every internal link", async (t) => {
  t.mock.method(globalThis, "fetch", (url) => url.startsWith("https://pypi.org/")
    ? Response.json({ info: { version: "1.2.3" } })
    : Response.json({ version: "1.2.3" }));

  for (const slug of excludedSlugs) {
    await assert.rejects(access(join(contentDirectory, `functions/${slug}.md`)), { code: "ENOENT" });
  }

  const content = await buildDocsContent(contentDirectory);
  const routes = new Set(
    Object.keys(content)
      .filter((path) => /\.mdx?$/.test(path))
      .map((path) => buildRoute({ collection: "docs", sourcePath: stripSourceExtension(path), config: docsConfig }).path),
  );
  const indexBody = content["functions/index.md"];

  for (const { slug, title, followsCommonPattern } of primers) {
    const key = `functions/${slug}.md`;
    const body = content[key];
    assert.ok(body, `missing rendered primer ${key}`);
    assert.ok(routes.has(`/docs/functions/${slug}`), `missing route for ${slug}`);
    assert.ok(indexBody.includes(`[Primer](/docs/functions/${slug})`), `index missing primer link for ${slug}`);

    const raw = await readFile(join(contentDirectory, key), "utf8");
    const parsed = matter(raw);
    assert.equal(parsed.data.title, title);
    assert.equal(typeof parsed.data.description, "string");
    assert.ok(parsed.data.description.length > 10);

    for (const heading of requiredSections) {
      assert.ok(raw.includes(heading), `${key} missing heading ${heading}`);
    }
    assert.match(raw, /\/docs\/common-pattern/, `${key} must link to the common server pattern`);
    if (followsCommonPattern) {
      assert.match(raw, /follows \[the common pattern\]\(\/docs\/common-pattern\)/i, `${key} should note common pattern compliance`);
    } else {
      assert.match(raw, /does not follow .*\[the common pattern\]\(\/docs\/common-pattern\)/i, `${key} should note it does not follow the common pattern`);
    }

    const liveDocs = `https://${docsProducts[slug].hosts.live}/docs`;
    assert.ok(raw.includes(`(${liveDocs})`), `${key} missing live docs link ${liveDocs}`);
    assert.ok((raw.match(/```/g) ?? []).length >= 4, `${key} needs install and example code fences`);
    assert.doesNotMatch(raw, excludedPattern, `${key} must not name excluded or hidden functions`);
    assert.deepEqual(findInternalTerms(raw, { site: "superfunctions" }), [], `${key} carries internal terms`);

    for (const [, link] of body.matchAll(/\]\((\/docs[^)#\s]*)/g)) {
      assert.ok(routes.has(link), `${key} links to missing page ${link}`);
    }
  }
});
