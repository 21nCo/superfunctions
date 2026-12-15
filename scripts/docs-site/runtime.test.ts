import { describe, it, expect, vi, beforeEach } from "vitest";
import { createDocsSiteRuntime } from "./runtime";
import { buildManifest, compileSvelteContent, resolveMarkdownRelativeLinks, type DocsConfig } from "@docsfn/core";
import { loadDocsPage } from "./page";

// Keep the real manifest/provider pipeline; inject one transient initialization failure.
vi.mock("@docsfn/core", async (original) => {
  const core = await original<typeof import("@docsfn/core")>();
  return { ...core, buildManifest: vi.fn(core.buildManifest), compileSvelteContent: vi.fn(core.compileSvelteContent) };
});
const config: DocsConfig = {
  schemaVersion: 1,
  site: { title: "Contract test", basePath: "/docs" },
  content: { root: ".", docsDir: "guide", pagesDir: "pages", blogDir: "blog", apiDir: "api", assetsDir: "static", metaFileName: "META.json" },
  navigation: { sidebars: { docs: { root: true, include: ["docs/**"] } } },
  search: { enabled: false, scopes: ["docs"] },
};
beforeEach(() => { vi.mocked(buildManifest).mockClear(); vi.mocked(compileSvelteContent).mockClear(); });

describe("bundled DocsFn provider", () => {
  it.each(["\n", "\r\n", "BOM"])("preserves structured YAML and source paths with %s", async (ending) => {
    let markdown = '---\ntitle: "true"\norder: 2\ntags: [memory, api]\ndescription: |\n  First line: detail\n  Second line\n---\n# Heading\n\nConsumer body.\n';
    if (ending === "BOM") markdown = "\uFEFF" + markdown;
    else markdown = markdown.replaceAll("\n", ending);
    const runtime = createDocsSiteRuntime(config, { "../../../guide/index.md": markdown }, {});
    const source = await runtime.loadDocsSiteSource();
    const page = source.manifest.pages["docs:index.md"];
    expect(page.title).toBe("true");
    expect(page.frontmatter.order).toBe(2);
    expect(page.frontmatter.tags).toEqual(["memory", "api"]);
    expect(page.frontmatter.description).toContain("First line: detail\nSecond line");
    expect(page.body).not.toContain("order: 2");
    const provider = vi.mocked(buildManifest).mock.calls[0][0];
    const entries = await provider.listEntries({ config, collections: ["docs"] });
    expect(entries[0].absolutePath).toBe("guide/index.md");
    expect(entries[0].updatedAt).toBeUndefined();
  });

  it("classifies configured collections and control files, preserving UTF-8 byte lengths", async () => {
    const runtime = createDocsSiteRuntime(config, {
      "../../../guide/index.md": "# Guide",
      "../../../guide/META.json": '{"title":"Guide"}',
      "../../../pages/about.mdx": "# About",
      "../../../blog/post.md": "---\ntitle: Post\ndate: '2026-01-01'\n---\nPost",
      "../../../api/openapi.json": '{"openapi":"3.0.0","info":{"title":"Example","version":"1"},"paths":{}}',
      "../../../guide/.gitkeep": "",
      "../../../unrelated/skipped.md": "skip",
    }, { "../../../static/index.txt": "café" });
    await runtime.loadDocsSiteSource();
    const provider = vi.mocked(buildManifest).mock.calls[0][0];
    const entries = await provider.listEntries({ config, collections: ["docs", "pages", "blog", "api", "assets"] });
    expect(entries.map(({ id }) => id).sort()).toEqual(["api:openapi.json", "assets:index.txt", "blog:post.md", "docs:META.json", "docs:index.md", "pages:about.mdx"].sort());
    expect(entries.map(({ absolutePath }) => absolutePath).sort()).toEqual([
      "guide/index.md", "guide/META.json", "pages/about.mdx", "blog/post.md",
      "api/openapi.json", "static/index.txt",
    ].sort());
    expect(entries.find(({ relativePath }) => relativePath === "META.json")?.entryType).toBe("control");
    expect(entries.find(({ collection }) => collection === "assets")?.bytes).toBe(5);
  });

  it("refuses a collection configured with a list of directories", async () => {
    const listConfig: DocsConfig = { ...config, content: { ...config.content, docsDir: ["guide", "more"] } };
    const runtime = createDocsSiteRuntime(listConfig, { "../../../guide/index.md": "# Guide" }, {});
    await expect(runtime.loadDocsSiteSource()).rejects.toThrow("Docs sites read one docs directory; got a list: guide, more");
  });

  it.each(["txt", "json", "yaml", "yml", "md", "mdx"])("preserves published UTF-8 metadata for %s assets", async (extension) => {
    const runtime = createDocsSiteRuntime(config, {}, { [`../../../static/input.${extension}`]: "café\n" });
    await runtime.loadDocsSiteSource();
    const provider = vi.mocked(buildManifest).mock.calls[0][0];
    const entries = await provider.listEntries({ config, collections: ["assets"] });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ collection: "assets", relativePath: `input.${extension}`, bytes: 6 });
    expect(entries[0].updatedAt).toBeUndefined();
  });

  it("shares successful initialization, caches compiled pages, and rejects unknown IDs", async () => {
    const runtime = createDocsSiteRuntime(config, { "../../../guide/index.md": "# Guide" }, {});
    const [left, right] = await Promise.all([runtime.loadDocsSiteSource(), runtime.loadDocsSiteSource()]);
    expect(left).toBe(right);
    expect(buildManifest).toHaveBeenCalledTimes(1);
    // Search, the feed and the cache summary don't compile pages; each page compiles once, on demand.
    await runtime.createDocsSiteSearchRuntime();
    expect((await runtime.getDocsSiteCompiledCacheSummary()).pageKeys).toEqual(["page|docs:index.md|svelte|none"]);
    expect(compileSvelteContent).not.toHaveBeenCalled();
    expect(await runtime.getCompiledDocsPage("docs:index.md")).toBe(await runtime.getCompiledDocsPage("docs:index.md"));
    expect(compileSvelteContent).toHaveBeenCalledTimes(1);
    await expect(runtime.getCompiledDocsPage("docs:missing.md")).rejects.toMatchObject({ code: "DOCS_ARTIFACT_INVALID" });
    const other = createDocsSiteRuntime(config, { "../../../guide/index.md": "# Other" }, {});
    expect(await other.loadDocsSiteSource()).not.toBe(left);
  });

  it.each(["docs", "pages"])("resolves %s collection index links from their source directory", async (collection) => {
    const directory = collection === "docs" ? "guide" : "pages";
    const runtime = createDocsSiteRuntime(config, {
      [`../../../${directory}/index.md`]: "# About\n\n[Child](child.md)",
    }, {});
    const source = await runtime.loadDocsSiteSource();
    const id = `${collection}:index.md`;
    // A pages-collection index can be mounted at a docs surface route.
    source.manifest.pages[id].path = "/docs/about";
    source.manifest.routes = { "/docs/about": id };
    source.manifest.sidebars = { docs: { id: "docs", items: [{ type: "link", text: "About", link: "/docs/about" }] } };
    const data = await loadDocsPage({
      slug: "about", source,
      getCompiledDocsPage: runtime.getCompiledDocsPage,
      resolveMarkdownRelativeLinks,
    });
    expect(JSON.stringify(data.compiled?.blocks)).toContain('/docs/about/child.md');
  });

  it("retries after a rejected initialization", async () => {
    vi.mocked(buildManifest).mockRejectedValueOnce(new Error("transient"));
    const runtime = createDocsSiteRuntime(config, { "../../../guide/index.md": "# Guide" }, {});
    const attempts = await Promise.allSettled([runtime.loadDocsSiteSource(), runtime.loadDocsSiteSource()]);
    expect(attempts.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(buildManifest).toHaveBeenCalledTimes(1);
    await expect(runtime.loadDocsSiteSource()).resolves.toHaveProperty("siteTitle", "Contract test");
    expect(buildManifest).toHaveBeenCalledTimes(2);
  });
});

describe("bundled runtime front matter policy", () => {
  const executed = "__docsSiteRuntimeFrontMatterExecuted";
  beforeEach(() => { delete (globalThis as Record<string, unknown>)[executed]; });

  it.each([
    ["plain Markdown", "# Plain page\n\nPlain body.", { title: "Index" }],
    ["default YAML", "---\ntitle: Default YAML\norder: 3\n---\nYAML body.", { title: "Default YAML", order: 3 }],
    ["explicit YAML", "--- yaml\ntitle: Explicit YAML\n---\nYAML body.", { title: "Explicit YAML" }],
    ["explicit YML", "---YML\r\ntitle: Explicit YML\r\n---\r\nYAML body.", { title: "Explicit YML" }],
  ])("keeps %s metadata", async (_name, markdown, frontmatter) => {
    const runtime = createDocsSiteRuntime(config, { "../../../guide/index.md": markdown }, {});
    const page = (await runtime.loadDocsSiteSource()).manifest.pages["docs:index.md"];
    expect(page.frontmatter).toMatchObject(frontmatter);
    expect(page.body).not.toContain("title:");
  });

  it.each([
    ["js", `---js\n({ title: (globalThis.${executed} = true, "Executed") })\n---\nBody`],
    ["javascript", `---javascript\n({ title: (globalThis.${executed} = true, "Executed") })\n---\nBody`],
    ["json", '---json\n{"title":"JSON"}\n---\nBody'],
    ["coffee", "---coffee\ntitle: 'Coffee'\n---\nBody"],
    ["an unregistered engine", "---toml\ntitle = 'TOML'\n---\nBody"],
  ])("rejects %s front matter before the parser runs", async (_name, markdown) => {
    const runtime = createDocsSiteRuntime(config, {
      "../../../guide/index.md": "# Guide",
      "../../../blog/post.md": markdown,
    }, {});
    await expect(runtime.loadDocsSiteSource()).rejects.toMatchObject({
      code: "DOCS_FRONTMATTER_UNSUPPORTED", sourcePath: "blog/post.md",
    });
    expect((globalThis as Record<string, unknown>)[executed]).toBeUndefined();
  });
});
