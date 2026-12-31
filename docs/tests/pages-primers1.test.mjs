import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import { docsProducts } from "../../scripts/cloudflare-docs/config.mjs";
import { findInternalTerms } from "../../scripts/docs-site/internal-terms.mjs";
import docsConfig from "../docsfn.config.mjs";
import { buildDocsContent } from "../scripts/content.mjs";

const docsRoot = fileURLToPath(new URL("../", import.meta.url));
const contentDirectory = join(docsRoot, "content/docs");

const PRIMERS = [
  { slug: "datafn", title: "DataFn", commonPattern: false },
  { slug: "filefn", title: "FileFn", commonPattern: true },
  { slug: "searchfn", title: "SearchFn", commonPattern: false },
  { slug: "authfn", title: "AuthFn", commonPattern: true },
  { slug: "billfn", title: "BillFn", commonPattern: false },
  { slug: "plugfn", title: "PlugFn", commonPattern: false },
  { slug: "sendfn", title: "SendFn", commonPattern: false },
  { slug: "secfn", title: "SecFn", commonPattern: "source" },
  { slug: "mailfn", title: "MailFn", commonPattern: false },
  { slug: "mdfn", title: "MdFn", commonPattern: false },
];

const REQUIRED_HEADINGS = [
  "## When to use it",
  "## When not to use it",
  "## Install",
  "## Smallest example",
  "## Server setup",
  "## What it works with",
  "## Full documentation",
];

test("all ten data and application function primers render, link from the index, and resolve internal links", async (t) => {
  t.mock.method(globalThis, "fetch", (url) => url.startsWith("https://pypi.org/")
    ? Response.json({ info: { version: "1.2.3" } })
    : Response.json({ version: "1.2.3" }));

  const content = await buildDocsContent(contentDirectory);
  const paths = new Set(
    Object.keys(content)
      .filter((path) => /\.mdx?$/.test(path))
      .map((path) => buildRoute({ collection: "docs", sourcePath: stripSourceExtension(path), config: docsConfig }).path),
  );

  const functionIndex = content["functions/index.md"];
  assert.ok(functionIndex, "functions/index.md must exist");

  const excludedSlugs = Object.entries(docsProducts)
    .filter(([, product]) => product.directoryVisibility === "hidden" || product.directoryVisibility === "while-listed")
    .map(([slug]) => slug);
  assert.ok(excludedSlugs.length > 0, "expected hidden or departing products in docsProducts");

  for (const { slug, title, commonPattern } of PRIMERS) {
    const file = `functions/${slug}.md`;
    const body = content[file];
    assert.ok(body, `missing primer ${file}`);
    assert.ok(paths.has(`/docs/functions/${slug}`), `missing route /docs/functions/${slug}`);

    const liveDocs = `https://${docsProducts[slug].hosts.live}/docs`;
    assert.ok(
      functionIndex.includes(`[Primer](/docs/functions/${slug})<br>[Docs](${liveDocs})`),
      `functions/index.md must link primer and full docs for ${slug}`,
    );

    const parsed = matter(body);
    assert.equal(parsed.data.title, title, `${file} title`);
    assert.equal(typeof parsed.data.description, "string", `${file} description`);
    assert.ok(parsed.data.description.trim().length > 0, `${file} non-empty description`);
    assert.equal(Object.hasOwn(parsed.data, "package"), false, `${file} should not override title via package frontmatter`);

    for (const heading of REQUIRED_HEADINGS) {
      assert.ok(parsed.content.includes(heading), `${file} missing ${heading}`);
    }

    assert.ok(parsed.content.includes(`](${liveDocs})`), `${file} must link full docs ${liveDocs}`);
    assert.ok(parsed.content.includes("](/docs/functions)"), `${file} must link /docs/functions for status`);
    assert.ok(parsed.content.includes("](/docs/common-pattern)"), `${file} must link /docs/common-pattern`);
    assert.match(parsed.content, /```sh\nnpm install [^\n]+\n```/, `${file} must include an npm install command`);
    assert.match(parsed.content, /```js\n[\s\S]+?\n```/, `${file} must include a runnable JS example`);

    const setupSection = parsed.content.split("## Server setup")[1]?.split("## What it works with")[0] ?? "";
    if (commonPattern === "source") {
      assert.match(setupSection, /npm example.*`createSecFnServer\(/, `${file} must show the published setup`);
      assert.match(setupSection, /current source.*\[common pattern\].*`secfn\(\)`/, `${file} must show the source declaration`);
      assert.match(setupSection, /up to 0\.0\.6 do not export `secfn\(\)`/, `${file} must qualify the declaration by version`);
    } else if (commonPattern) {
      assert.match(setupSection, /follows the \[common pattern\]/i, `${file} should state it follows the common pattern`);
    } else {
      assert.match(setupSection, /does not (?:yet )?follow/i, `${file} should state it does not follow the common pattern`);
    }

    if (slug === "plugfn") {
      assert.match(setupSection, /published `plugfn` \S+ does not yet follow/, `${file} must limit the statement to the published package`);
      assert.match(setupSection, /current source does support the common pattern/, `${file} must say the current source supports the pattern`);
    }

    assert.deepEqual(
      findInternalTerms(body, { site: "superfunctions" }),
      [],
      `${file} must contain no internal terms`,
    );

    const lower = body.toLowerCase();
    for (const excluded of excludedSlugs) {
      assert.equal(lower.includes(excluded), false, `${file} must not name excluded product ${excluded}`);
    }

    for (const [, link] of parsed.content.matchAll(/\]\((\/docs[^)#\s]*)/g)) {
      assert.ok(paths.has(link), `${file} links to missing page ${link}`);
    }
  }
});
