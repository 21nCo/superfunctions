import { describe, expect, it } from "vitest";
import { resolveMarkdownRelativeLinks, type DocsConfig } from "@docsfn/core";
import { createDocsSiteRuntime } from "./runtime";
import { railsDocsHandle } from "./rails/hooks";
import { loadRailsDocsPage } from "./rails/page";
import {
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
    "../../../guide/index.md": "---\ntitle: Welcome\ndescription: Home of the docs.\n---\nIntro.",
    "../../../guide/getting-started.md": "---\ntitle: Getting started\ndescription: Install & run.\n---\n## Install\n\nRun it.",
    "../../../guide/guides/index.md": "---\ntitle: Guides\ndescription: Task guides.\n---\n# Guides\n\nAll guides.",
    "../../../guide/guides/one.md": "---\ntitle: One\n---\nFirst.",
    "../../../guide/guides/two.md": "---\ntitle: Two\n---\nSecond.",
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
    expect(docsPageMarkdown(manifest, "/docs/getting-started")).toBeUndefined();
  });

  it("lists every page in the sitemap, escaped, under the build's origin", async () => {
    const source = await runtime().loadDocsSiteSource();
    const xml = docsSitemapXml(site, source);
    expect(xml).toContain("<loc>https://example.21n.site/docs</loc>");
    expect(xml).toContain("<loc>https://example.21n.site/docs/guides/two</loc>");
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
    expect(start.rails).toMatchObject({ isHome: false, showTitle: true, markdownPath: "/docs/getting-started.md", cards: [] });
    const guides = await load("guides");
    expect(guides.rails.showTitle).toBe(false);
  });
});

describe("Rails docs request hook", () => {
  async function call(pathname: string, indexable: boolean) {
    const docs = runtime();
    const handle = railsDocsHandle(site, docs.loadDocsSiteSource, indexable);
    return handle({
      event: { url: new URL(`https://example.21n.site${pathname}`) } as never,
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

  it("marks every response noindex on non-live builds only", async () => {
    expect((await call("/docs", false)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await call("/docs/getting-started.md", false)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await call("/docs", true)).headers.get("x-robots-tag")).toBeNull();
  });
});
