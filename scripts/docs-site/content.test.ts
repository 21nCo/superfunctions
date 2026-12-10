import { describe, expect, it } from "vitest";
// The consuming site's own runtime over its real content ($lib is the site's src/lib).
import * as site from "$lib/server/docs-site-source";

// Pages and posts compile on their first request, so a body that fails to compile would only
// show up when someone opens it. Compile every one here instead.
describe("site content", () => {
  it("compiles every page and post", async () => {
    const source = await site.loadDocsSiteSource();
    const pages = Object.keys(source.manifest.pages);
    expect(pages.length).toBeGreaterThan(0);
    for (const id of pages) await expect(site.getCompiledDocsPage(id), id).resolves.toBeDefined();
    const getPost = (site as { getCompiledDocsPost?: (id: string) => Promise<unknown> }).getCompiledDocsPost;
    for (const id of getPost ? Object.keys(source.manifest.posts) : []) {
      await expect(getPost!(id), id).resolves.toBeDefined();
    }
  }, 120_000); // about 4 s for AuthFn's 109 pages locally; CI runs several sites at once

  it("leaves the skip link's target id to the page wrapper", async () => {
    // The page wrapper is id="main-content"; a heading with the same slug would take the skip link.
    const source = await site.loadDocsSiteSource();
    for (const page of Object.values(source.manifest.pages)) {
      const slugs = (page as { headings?: Array<{ slug: string }> }).headings?.map((heading) => heading.slug) ?? [];
      expect(slugs, page.id).not.toContain("main-content");
    }
  });
});
