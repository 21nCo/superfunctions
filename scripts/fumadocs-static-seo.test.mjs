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

  it("keeps fence lines with an info string inside a fence, and drops multi-line imports", () => {
    const body = "import {\n  A,\n  B,\n} from 'x';\n\nText\n\n```md\n```js\nimport a from 'b';\n```\n";
    assert.equal(mdxToMarkdown(body), "Text\n\n```md\n```js\nimport a from 'b';\n```\n");
  });

  it("reads folded and literal YAML descriptions, and drops route groups", () => {
    assert.equal(parseFrontmatter("---\ndescription: >-\n  One\n  two.\ntitle: T\n---\nB").data.description, "One two.");
    assert.equal(parseFrontmatter("---\ndescription: |\n  One\n  two.\n---\nB").data.description, "One\ntwo.");
    assert.equal(parseFrontmatter("---\ndescription: |2- # literal\n  One\n---\nB").data.description, "One");
    assert.equal(parseFrontmatter("---\ndescription: One\n  two\n  three.\ntitle: T\n---\nB").data.description, "One two three.");
    assert.equal(parseFrontmatter("---\ndescription: Setup instructions.\n  # Editor note\ntitle: T\n---\nB").data.description, "Setup instructions.");
    assert.equal(parseFrontmatter("---\ndescription: One # note\n  two\n---\nB").data.description, "One");
    assert.equal(parseFrontmatter("---\ndescription: One\n  two # note\n  three\n---\nB").data.description, "One two");
    assert.equal(parseFrontmatter("---\ndescription: Issue #12 fixed\n---\nB").data.description, "Issue");
    assert.equal(parseFrontmatter("---\ntitle: \"Quoted # kept\" # note\ndescription: 'it''s' # note\n---\nB").data.title, "Quoted # kept");
    assert.equal(parseFrontmatter("---\ndescription: 'it''s' # note\n---\nB").data.description, "it's");
    assert.equal(parseFrontmatter("---\ndescription: 'it''s'\n---\nB").data.description, "it's");
    assert.equal(parseFrontmatter("---\ndescription: \"a \\\"b\\\" \\\\ c\"\n---\nB").data.description, "a \"b\" \\ c");
    assert.equal(parseFrontmatter("---\ndescription: |\n  Run:\n\n      npm test\n---\nB").data.description, "Run:\n\n    npm test");
    assert.equal(parseFrontmatter("---\ndescription: |2-\n      npm test\n  Then deploy.\n---\nB").data.description, "    npm test\nThen deploy.");
    assert.equal(parseFrontmatter("---\ndescription: >\n  One\n  two.\n\n  Three.\n---\nB").data.description, "One two.\n\nThree.");
    assert.equal(routeForFile("(guides)/setup.mdx"), "/docs/setup");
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
    assert.match(read(dir, "public/docs/llms.txt"), /- \[Setup\]\(https:\/\/testfn\.dev\/docs\/guides\/setup\.md\)/);
    assert.match(read(dir, "public/docs/llms-full.txt"), /Steps\./);
    writeStaticSeo({ appDir: dir, name: "TestFn", origin: "https://testfn.dev", trailingSlash: true });
    assert.match(read(dir, "public/docs/sitemap.xml"), /<loc>https:\/\/testfn\.dev\/docs\/guides\/setup\/<\/loc>/);
    assert.ok(fs.existsSync(path.join(dir, "public/docs/guides/setup.md")));
  });

  it("serves a folder index next to a same-named page at /index, and refuses real collisions", () => {
    const dir = app({
      "content/docs/guide.mdx": "---\ntitle: A\n---\nA.\n",
      "content/docs/guide/index.mdx": "---\ntitle: B\n---\nB.\n",
    });
    writeStaticSeo({ appDir: dir, name: "TestFn", origin: "https://testfn.dev" });
    assert.equal(read(dir, "public/docs/guide.md"), "# A\n\nA.\n");
    assert.equal(read(dir, "public/docs/guide/index.md"), "# B\n\nB.\n");
    const clash = app({
      "content/docs/setup.mdx": "---\ntitle: A\n---\nA.\n",
      "content/docs/(group)/setup.mdx": "---\ntitle: B\n---\nB.\n",
    });
    assert.throws(() => writeStaticSeo({ appDir: clash, name: "TestFn", origin: "https://testfn.dev" }), /both map to \/docs\/setup/);
  });

  it("keeps the page after a one-line export or a commented import", () => {
    assert.equal(mdxToMarkdown("export const label = 1\n\n## Heading\n\nProse.\n"), "## Heading\n\nProse.\n");
    assert.equal(mdxToMarkdown("import x from 'y' // note\n\nProse.\n"), "Prose.\n");
    assert.equal(mdxToMarkdown("import {\n  A,\n  B\n} from './widget.js';\n\nProse.\n"), "Prose.\n");
    assert.equal(mdxToMarkdown("import {\n  A,\n  B\n}\nfrom './widget.js';\n\nProse.\n"), "Prose.\n");
    assert.equal(mdxToMarkdown("export const label = 1\nfrom here on, prose.\n"), "from here on, prose.\n");
    assert.equal(mdxToMarkdown("import { A } from './a.js';\nfrom './b.js' is prose.\n"), "from './b.js' is prose.\n");
    assert.equal(mdxToMarkdown("export const meta = {\n  a: 1,\n  b: '}'\n};\n\nProse.\n"), "Prose.\n");
    assert.equal(mdxToMarkdown('export const endpoint = new URL("https://example.dev");\n\n## Heading\n\nProse.\n'), "## Heading\n\nProse.\n");
  });

  it("turns cards, tabs and callouts into Markdown", () => {
    const body = [
      "<Cards>",
      '  <Card title="Setup" href="/docs/setup" description="Install it." />',
      "</Cards>",
      "",
      '<Tabs items={["TypeScript", "Python"]}>',
      '  <Tab value="TypeScript">',
      "    ```bash",
      "    npm install x",
      "    ```",
      "  </Tab>",
      "</Tabs>",
      "",
      '<Callout type="warn">',
      "Careful.",
      "</Callout>",
      "",
      "```tsx",
      "<Card title=\"kept\" />",
      "```",
    ].join("\n");
    assert.equal(
      mdxToMarkdown(body),
      [
        "- [Setup](/docs/setup): Install it.",
        "",
        "**TypeScript**",
        "",
        "```bash",
        "npm install x",
        "```",
        "",
        "> Careful.",
        "",
        "```tsx",
        "<Card title=\"kept\" />",
        "```",
        "",
      ].join("\n"),
    );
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
    // The earlier output stays in place when an input is missing.
    assert.equal(read(dir, "public/docs/llms.txt"), "outline");
  });

  it("parses arguments, with NEXT_PUBLIC_SITE_URL taking precedence", () => {
    assert.deepEqual(parseArgs(["--name", "X", "--origin", "https://x.dev/", "--llms"], {}), {
      name: "X",
      origin: "https://x.dev",
      llms: "generate",
      trailingSlash: false,
    });
    assert.deepEqual(parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms-from", "public"], { NEXT_PUBLIC_SITE_URL: "https://x.21n.site", CLOUDFLARE_DOCS_DEPLOY: "1" }), {
      name: "X",
      origin: "https://x.21n.site",
      llms: "public",
      trailingSlash: true,
    });
    assert.equal(parseArgs(["--name", "X", "--origin", "https://x.dev"], { NEXT_PUBLIC_SITE_URL: "hostfn.com" }).origin, "https://hostfn.com");
    assert.throws(() => parseArgs(["--name", "X"], {}), /usage/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev/path"], {}), /usage/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms-from", "other"], {}), /only/);
    assert.throws(() => parseArgs(["--name", "X", "--origin", "https://x.dev", "--llms", "--llms-from", "public"], {}), /not both/);
  });
});
