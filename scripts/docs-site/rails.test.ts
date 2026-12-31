import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped deploy config module
import { docsProducts, repoRoot } from "../cloudflare-docs/config.mjs";
import { resolveMarkdownRelativeLinks, type DocsConfig } from "@docsfn/core";
import { createDocsSiteRuntime } from "./runtime";
import { dropFallbackTitle, railsDocsHandle } from "./rails/hooks";
import { loadRailsDocsPage } from "./rails/page";
import { TABLE_SCROLL_COMPONENT, wrapTables } from "./rails/scroll-tables";
import { withSiteRoutes } from "./rails/source";
import {
  absoluteLinks,
  canonicalUrl,
  defineRailsSite,
  docsHasApi,
  docsPageMarkdown,
  docsSiteIndexable,
  docsSitemapXml,
  railsHomeCards,
} from "./rails/site";

const config: DocsConfig = {
  schemaVersion: 1,
  site: { title: "Example", basePath: "/docs", canonicalUrl: "https://example.21n.site" },
  content: { root: ".", docsDir: "guide", pagesDir: "pages", blogDir: "blog", apiDir: "api", assetsDir: "static" },
  navigation: { sidebars: { docs: { root: true, include: ["docs/**"] } } },
  search: { enabled: false, scopes: ["docs"] },
};

const site = defineRailsSite({
  name: "ExampleFn",
  liveOrigin: "https://example.com",
  install: "npm install example",
  source: "https://github.com/21nCo/superfunctions/tree/dev/example",
});

function runtime() {
  return createDocsSiteRuntime(config, {
    "../../../guide/index.md": "---\ntitle: Welcome\ndescription: Home of the docs.\n---\nIntro. [Start](./getting-started) or [guides](guides/index.md#list).",
    "../../../guide/getting-started.md": "---\ntitle: Getting started\ndescription: Install & run.\n---\n## Install\n\nRun it.",
    "../../../guide/guides/index.md": "---\ntitle: Guides\ndescription: Task guides.\n---\n# Guides\n\nAll guides: [One](./one), [up](../getting-started \"Start\"), [site](https://example.com/x), [top](#guides), `[raw](./raw)`.\n\n```md\n[fenced](./fenced)\n```",
    "../../../guide/guides/one.md": "---\ntitle: One\n---\nFirst.",
    "../../../guide/guides/two.md": "---\ntitle: Two\n---\nSecond.\n\n## Options\n\n| Name | Default |\n| --- | --- |\n| a | b |",
    "../../../pages/docs/extra/index.md": "---\ntitle: Extra & more\n---\nSee [next](./next.md).",
  }, {});
}

describe("Rails docs helpers", () => {
  it("rejects an origin with a path or trailing slash", () => {
    expect(() => defineRailsSite({ ...site, liveOrigin: "https://example.com/" })).toThrow(/bare https origin/);
    expect(() => defineRailsSite({ ...site, liveOrigin: "http://example.com" })).toThrow(/bare https origin/);
  });

  it("indexes only live builds", () => {
    expect(docsSiteIndexable("live")).toBe(true);
    expect(docsSiteIndexable("dev")).toBe(false);
    expect(docsSiteIndexable(undefined)).toBe(false);
  });

  it("builds home cards from top-level sidebar entries, skipping the home page", async () => {
    const { manifest } = await runtime().loadDocsSiteSource();
    const cards = railsHomeCards(manifest);
    expect(cards.map((card) => card.href)).not.toContain("/docs");
    const guides = cards.find((card) => card.href.startsWith("/docs/guides"));
    expect(guides).toMatchObject({ count: 3 });
    expect(cards.find((card) => card.href === "/docs/getting-started")).toMatchObject({
      title: "Getting started",
      description: "Install & run.",
      count: 1,
    });
  });

  it("serves a page's Markdown with its title and description", async () => {
    const { manifest } = await runtime().loadDocsSiteSource();
    expect(docsPageMarkdown(manifest, "/docs/getting-started.md")).toBe(
      "# Getting started\n\n> Install & run.\n\n## Install\n\nRun it.\n",
    );
    expect(docsPageMarkdown(manifest, "/docs.md")).toContain("# Welcome");
    expect(docsPageMarkdown(manifest, "/docs/index.md")).toContain("# Welcome");
    // A page whose source has its own H1 keeps it and gets no second title.
    expect(docsPageMarkdown(manifest, "/docs/guides.md")?.startsWith("# Guides\n")).toBe(true);
    expect(docsPageMarkdown(manifest, "/docs/missing.md")).toBeUndefined();
  });

  it("writes relative links in Markdown as absolute docs paths, outside code", async () => {
    const { manifest } = await runtime().loadDocsSiteSource();
    expect(docsPageMarkdown(manifest, "/docs.md")).toContain("[Start](/docs/getting-started) or [guides](/docs/guides#list)");
    const guides = docsPageMarkdown(manifest, "/docs/guides.md") ?? "";
    expect(guides).toContain("[One](/docs/guides/one), [up](/docs/getting-started \"Start\")");
    expect(guides).toContain("[site](https://example.com/x), [top](#guides), `[raw](./raw)`");
    expect(guides).toContain("[fenced](./fenced)");
    expect(docsPageMarkdown(manifest, "/docs/getting-started")).toBeUndefined();
  });

  it("resolves links on pages-collection entries and serves nested index.md URLs", async () => {
    const { manifest } = await runtime().loadDocsSiteSource();
    expect(docsPageMarkdown(manifest, "/docs/extra.md")).toContain("[next](/docs/extra/next)");
    expect(docsPageMarkdown(manifest, "/docs/guides/index.md")?.startsWith("# Guides\n")).toBe(true);
  });

  it("resolves angle-bracket destinations and reference definitions", () => {
    expect(absoluteLinks("[A](<./a b>) and [B][b]\n\n[b]: ../top.md \"Top\"", "/docs/guides/")).toBe(
      "[A](</docs/guides/a%20b>) and [B][b]\n\n[b]: /docs/top \"Top\"",
    );
    expect(absoluteLinks("[go]:\n  ./nodejs\n[^1]: ./note", "/docs/quickstart/")).toBe("[go]:\n  /docs/quickstart/nodejs\n[^1]: ./note");
    expect(absoluteLinks("[x]:\n```md\n[a](./a)\n```", "/docs/")).toBe("[x]:\n```md\n[a](./a)\n```");
  });

  it("lists every page in the sitemap, escaped, under the build's origin", async () => {
    const source = await runtime().loadDocsSiteSource();
    const xml = docsSitemapXml(site, source);
    const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]);
    expect(locs).toEqual(
      ["/docs", "/docs/extra", "/docs/getting-started", "/docs/guides", "/docs/guides/one", "/docs/guides/two"].map(
        (path) => `https://example.21n.site${path}`,
      ),
    );
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(docsHasApi(source.manifest)).toBe(false);
    expect(canonicalUrl(site, "/docs/guides")).toBe("https://example.com/docs/guides");
  });

  it("loads page meta for the home grid and article title", async () => {
    const docs = runtime();
    const source = await docs.loadDocsSiteSource();
    const load = (slug?: string) => loadRailsDocsPage({
      slug,
      source,
      getCompiledDocsPage: docs.getCompiledDocsPage,
      resolveMarkdownRelativeLinks,
      options: { fallbackSidebarId: "docs" },
    });
    const home = await load(undefined);
    expect(home.rails).toMatchObject({ route: "/docs", isHome: true, title: "Welcome", markdownPath: "/docs.md" });
    const start = await load("getting-started");
    expect(start.rails).toMatchObject({ isHome: false, showTitle: true, showLede: true, markdownPath: "/docs/getting-started.md", cards: [] });
    const guides = await load("guides");
    expect(guides.rails.showTitle).toBe(false);
    // Tables on every page, not only the home overview, scroll inside their own region.
    const two = await load("guides/two");
    const regions = two.compiled?.blocks.filter((block) => block.type === "component") ?? [];
    expect(two.compiled?.blocks.some((block) => block.type === "table")).toBe(false);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ name: TABLE_SCROLL_COMPONENT, props: { label: "Options table" }, children: [{ type: "table" }] });
  });

  it("wraps tables in a focusable scroll region labelled by the heading before them", () => {
    const compiled = {
      blocks: [
        { type: "table", html: "<table><tr><td>a</td></tr></table>" },
        { type: "heading", level: 2, text: `SDK "matrix" & <more>`, html: "SDK", slug: "sdk" },
        { type: "paragraph", html: "Text." },
        { type: "table", html: "<table><tr><td>b</td></tr></table>" },
      ],
    };
    const wrapped = wrapTables(compiled);
    const region = (label: string, html: string) => ({
      type: "component", name: TABLE_SCROLL_COMPONENT, props: { label }, source: "", selfClosing: false,
      children: [{ type: "table", html }],
    });
    expect(wrapped.blocks[0]).toEqual(region("Table", "<table><tr><td>a</td></tr></table>"));
    // The label is a prop, so Svelte escapes it when it renders the attribute.
    expect(wrapped.blocks[3]).toEqual(region(`SDK "matrix" & <more> table`, "<table><tr><td>b</td></tr></table>"));
    expect(wrapped.blocks[2]).toBe(compiled.blocks[2]);
    expect(compiled.blocks[0].html).toBe("<table><tr><td>a</td></tr></table>");
    const plain = { blocks: [{ type: "paragraph", html: "x" }] };
    expect(wrapTables(plain)).toBe(plain);
  });

  it("serves code blocks with light and dark token colours from @docsfn/core", async () => {
    const docs = runtime();
    const source = await docs.loadDocsSiteSource();
    const guides = await loadRailsDocsPage({
      slug: "guides",
      source,
      getCompiledDocsPage: docs.getCompiledDocsPage,
      resolveMarkdownRelativeLinks,
      options: { fallbackSidebarId: "docs" },
    });
    const code = guides.compiled?.blocks.find((block) => block.type === "code");
    expect(code).toMatchObject({ type: "code", lang: "md" });
    const tokens = (code as { highlightedTokens?: Array<{ text: string; light?: string; dark?: string }> }).highlightedTokens ?? [];
    expect(tokens.map((token) => token.text).join("")).toBe("[fenced](./fenced)");
    expect(tokens.some((token) => /^#[0-9a-f]{6}$/i.test(token.light ?? "") && /^#[0-9a-f]{6}$/i.test(token.dark ?? ""))).toBe(true);
  });
});

describe("Rails docs request hook", () => {
  async function call(pathname: string, indexable: boolean, isDataRequest = false, method = "GET") {
    const docs = runtime();
    const handle = railsDocsHandle(site, docs.loadDocsSiteSource, indexable);
    const url = new URL(`https://example.21n.site${pathname}`);
    return handle({
      event: { url, isDataRequest, request: new Request(url, { method }) } as never,
      resolve: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    });
  }

  it("serves Markdown, the sitemap and 404s for unknown Markdown", async () => {
    const markdown = await call("/docs/getting-started.md", true);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await markdown.text()).toContain("# Getting started");
    const sitemap = await call("/docs/sitemap.xml", true);
    expect(sitemap.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect((await call("/docs/missing.md", true)).status).toBe(404);
    expect((await call("/docs/getting-started", true)).headers.get("content-type")).toBe("text/html");
  });

  it("decodes escaped paths, refuses encoded separators and leaves data requests to SvelteKit", async () => {
    expect(await (await call("/docs/%67etting-started.md", true)).text()).toContain("# Getting started");
    expect((await call("/docs/guides%2Fone.md", true)).headers.get("content-type")).toBe("text/html");
    expect((await call("/docs/%E0%A4%A.md", true)).headers.get("content-type")).toBe("text/html");
    expect((await call("/docs/getting-started.md", true, true)).headers.get("content-type")).toBe("text/html");
  });

  it("answers GET and bodyless HEAD, and leaves other methods to SvelteKit", async () => {
    const head = await call("/docs/getting-started.md", true, false, "HEAD");
    expect(head.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await head.text()).toBe("");
    expect((await call("/docs/sitemap.xml", true, false, "POST")).headers.get("content-type")).toBe("text/html");
  });

  it("marks every response noindex on non-live builds only", async () => {
    expect((await call("/docs", false)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await call("/docs/getting-started.md", false)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await call("/docs", true)).headers.get("x-robots-tag")).toBeNull();
  });

  it("keeps one title in the head: the page's own, or app.html's fallback", async () => {
    const fallback = "<title data-rails-fallback>Site docs</title>";
    const withPageTitle = `<html><head>${fallback}<title>Page — Site docs</title></head><body></body></html>`;
    expect(dropFallbackTitle(withPageTitle)).toBe("<html><head><title>Page — Site docs</title></head><body></body></html>");
    const withoutPageTitle = `<html><head>${fallback}</head><body><svg><title>Icon</title></svg></body></html>`;
    expect(dropFallbackTitle(withoutPageTitle)).toBe(withoutPageTitle);
    expect(dropFallbackTitle("<html><head><title>Page</title></head></html>")).toBe("<html><head><title>Page</title></head></html>");

    const handle = railsDocsHandle(site, runtime().loadDocsSiteSource, true);
    const url = new URL("https://example.21n.site/docs");
    const response = await handle({
      event: { url, isDataRequest: false, request: new Request(url) } as never,
      resolve: async (_event, options) => new Response(
        await options!.transformPageChunk!({ html: withPageTitle, done: true }),
        { headers: { "content-type": "text/html" } },
      ),
    });
    expect(await response.text()).not.toContain("data-rails-fallback");
  });
});

describe("Rails site source links", () => {
  it("turns the product's GitHub page sources into site routes and leaves other links alone", () => {
    const source = "https://github.com/21nCo/superfunctions/blob/dev/logfn/docs/content/docs";
    const markdown = [
      `[Home](${source}/index.md)`,
      `[Install](${source}/install.md#npm)`,
      `[Guide](${source}/guides/index.md)`,
      `[Other product](https://github.com/21nCo/superfunctions/blob/dev/catchfn/docs/content/docs/install.md)`,
      `[Look-alike](https://githubXcom/21nCo/superfunctions/blob/dev/logfn/docs/content/docs/install.md)`,
    ].join("\n");
    expect(withSiteRoutes(markdown, "logfn").split("\n")).toEqual([
      "[Home](/docs)",
      "[Install](/docs/install#npm)",
      "[Guide](/docs/guides)",
      "[Other product](https://github.com/21nCo/superfunctions/blob/dev/catchfn/docs/content/docs/install.md)",
      "[Look-alike](https://githubXcom/21nCo/superfunctions/blob/dev/logfn/docs/content/docs/install.md)",
    ]);
  });
});

describe("Rails shell typography", () => {
  it("wraps long words in article headings", () => {
    const css = readFileSync(`${repoRoot}/scripts/docs-site/rails/rails.css`, "utf8");
    expect(css).toMatch(/:is\(\.docsfn-main, \.rails-home-body\) :is\(h1, h2, h3\) \{\s*overflow-wrap: break-word;\s*\}/);
  });
});

describe("Rails shell brand", () => {
  it("draws the tab icon's mark in the text colour, hidden from screen readers", () => {
    const read = (name: string) => readFileSync(`${repoRoot}/scripts/docs-site/rails/${name}`, "utf8");
    const outlines = (svg: string) => [...svg.matchAll(/ d="([^"]+)"/g)].map((match) => match[1]);
    const shell = read("RailsShell.svelte");
    const mark = /<svg class="rails-brand-mark"[^>]*aria-hidden="true">[\s\S]*?<\/svg>/.exec(shell)?.[0] ?? "";
    expect(outlines(mark)).toHaveLength(3);
    expect(outlines(mark)).toEqual(outlines(read("favicon.svg")));
    expect(new Set([...mark.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((match) => match[1]))).toEqual(new Set(["none", "currentColor"]));
    for (const icon of ["ico", "svg"]) expect(shell).toContain(`"./favicon.${icon}?url&no-inline"`);
  });
});

describe("Rails sites and the deploy config", () => {
  it("each Rails site's live origin is the host its docs deploy to", () => {
    const checked: string[] = [];
    for (const [id, product] of Object.entries(docsProducts as Record<string, { docsDir: string; hosts: { live?: string } }>)) {
      const file = `${repoRoot}/${product.docsDir}/src/lib/rails-site.ts`;
      if (!existsSync(file)) continue;
      const source = readFileSync(file, "utf8");
      if (id === "superfunctions") {
        expect(product.hosts.live).toBe("superfunctions.com");
        expect(source).toMatch(/liveOrigin:\s*publicOrigin/);
        expect(readFileSync(`${repoRoot}/docs/vite.config.ts`, "utf8")).toContain("process.env.CLOUDFLARE_DOCS_PUBLIC_ORIGIN");
        checked.push(id);
        continue;
      }
      const origin = /liveOrigin:\s*"([^"]+)"/.exec(source)?.[1];
      expect(origin, id).toBe(`https://${product.hosts.live}`);
      checked.push(id);
    }
    expect(checked.length).toBeGreaterThanOrEqual(13);
  });
});
