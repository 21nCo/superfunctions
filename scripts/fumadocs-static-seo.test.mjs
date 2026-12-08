import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  mdxToMarkdown,
  pageMarkdown,
  parseArgs,
  parseFrontmatter,
  routeForFile,
  sitemapXml,
  writeStaticSeo,
} from "./fumadocs-static-seo.mjs";

const temps = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function app(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fumadocs-static-seo-"));
  temps.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

describe("fumadocs-static-seo", () => {
  it("maps content files to docs routes", () => {
    assert.equal(routeForFile("index.mdx"), "/docs");
    assert.equal(routeForFile("guides/index.mdx"), "/docs/guides");
    assert.equal(routeForFile("guides\\setup.md"), "/docs/guides/setup");
  });

  it("reads quoted front matter values", () => {
    assert.deepEqual(parseFrontmatter("---\ntitle: \"A: B\"\ndescription: 'x'\n---\nBody\n"), {
      data: { title: "A: B", description: "x" },
      body: "Body\n",
    });
    assert.deepEqual(parseFrontmatter("No front matter"), { data: {}, body: "No front matter" });
  });

  it("drops MDX imports and exports outside code fences only", () => {
    const body = "import { X } from 'y';\n\nText\n\n````ts\n```\nimport a from 'b';\n````\nexport const z = 1;\n";
    assert.equal(mdxToMarkdown(body), "Text\n\n````ts\n```\nimport a from 'b';\n````\n");
  });

  it("adds the title and description when the body lacks them", () => {
    assert.equal(
      pageMarkdown({ title: "Setup", description: "Install it.", body: "Run it.\n" }),
      "# Setup\n\n> Install it.\n\nRun it.\n",
    );
    assert.equal(pageMarkdown({ title: "Setup", description: "", body: "# Setup\n\nRun it.\n" }), "# Setup\n\nRun it.\n");
  });

  it("escapes sitemap URLs", () => {
    assert.match(sitemapXml("https://x.dev", [{ route: "/docs/a&b" }]), /<loc>https:\/\/x\.dev\/docs\/a&amp;b<\/loc>/);
  });

  it("writes the sitemap, Markdown pages and generated llms files in a stable order", () => {
    const dir = app({
      "content/docs/index.mdx": "---\ntitle: Home\ndescription: Start here.\n---\nWelcome.\n",
      "content/docs/b.mdx": "---\ntitle: B\n---\nB.\n",
      "content/docs/Z.mdx": "---\ntitle: Z\n---\nZ.\n",
      "content/docs/guides/setup.mdx": "---\ntitle: Setup\n---\n# Setup\n\nSteps.\n",
      "content/docs/draft.mdx": "---\ntitle: Draft\ndraft: true\n---\nHidden.\n",
      "public/docs/stale.md": "old",
    });
    assert.equal(writeStaticSeo({ appDir: dir, name: "TestFn", origin: "https://testfn.dev", llms: "generate" }), 4);
    const locs = [...read(dir, "public/docs/sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, [
      "https://testfn.dev/docs",
      "https://testfn.dev/docs/Z",
      "https://testfn.dev/docs/b",
      "https://testfn.dev/docs/guides/setup",
    ]);
    assert.equal(read(dir, "public/docs.md"), "# Home\n\n> Start here.\n\nWelcome.\n");
    assert.equal(read(dir, "public/docs/guides/setup.md"), "# Setup\n\nSteps.\n");
    assert.equal(fs.existsSync(path.join(dir, "public/docs/stale.md")), false);
    assert.equal(fs.existsSync(path.join(dir, "public/docs/draft.md")), false);
    assert.match(read(dir, "public/docs/llms.txt"), /- \[Setup\]\(https:\/\/testfn\.dev\/docs\/guides\/setup\.md\)/);
    assert.match(read(dir, "public/docs/llms-full.txt"), /Steps\./);
  });

  it("copies the app's own llms files with --llms-from public", () => {
    const dir = app({
      "content/docs/index.mdx": "---\ntitle: Home\n---\nWelcome.\n",
      "public/llms.txt": "outline",
      "public/llms-full.txt": "full",
    });
    writeStaticSeo({ appDir: dir, name: "TestFn", origin: "https://testfn.dev", llms: "public" });
    assert.equal(read(dir, "public/docs/llms.txt"), "outline");
    assert.equal(read(dir, "public/docs/llms-full.txt"), "full");
    fs.rmSync(path.join(dir, "public/llms-full.txt"));
    assert.throws(() => writeStaticSeo({ appDir: dir, name: "TestFn", origin: "https://testfn.dev", llms: "public" }), /missing/);
  });

  it("parses arguments, with NEXT_PUBLIC_SITE_URL taking precedence", () => {
    assert.deepEqual(parseArgs(["--name", "X", "--origin", "https://x.dev/", "--llms"], {}), {
      name: "X",
      origin: "https://x.dev",
      llms: "generate",
    });
    assert.deepEqual(parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms-from", "public"], { NEXT_PUBLIC_SITE_URL: "https://x.21n.site" }), {
      name: "X",
      origin: "https://x.21n.site",
      llms: "public",
    });
    assert.throws(() => parseArgs(["--name", "X"], {}), /usage/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev/path"], {}), /usage/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms-from", "other"], {}), /only/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms", "--llms-from", "public"], {}), /not both/);
  });
});
