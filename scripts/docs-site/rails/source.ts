import type { DocsConfig } from "@docsfn/core";
import { createDocsSiteRuntime } from "../runtime";

/**
 * Content runtime for a Rails docs site whose pages live in `<product>/docs/content/docs`.
 * Pages link each other through their GitHub sources so the Markdown reads well on GitHub and
 * npm; the rendered site turns those links back into site routes.
 */
export function createRailsDocsSiteRuntime(
  docsConfig: DocsConfig,
  product: string,
  content: Record<string, string>,
  assets: Record<string, string>,
) {
  const routed: Record<string, string> = {};
  for (const [file, text] of Object.entries(content)) {
    routed[file] = file.endsWith(".md") ? withSiteRoutes(text, product) : text;
  }
  return createDocsSiteRuntime(docsConfig, routed, assets);
}

/** Rewrite `](https://github.com/21nCo/superfunctions/blob/dev/<product>/docs/content/docs/<slug>.md` links to `](/docs/<slug>`. */
export function withSiteRoutes(markdown: string, product: string): string {
  const source = `https://github.com/21nCo/superfunctions/blob/dev/${product}/docs/content/docs/`.replaceAll(".", "\\.");
  const link = new RegExp(String.raw`\]\(${source}([\w/-]+)\.md(?=[)#])`, "g");
  return markdown.replace(link, (_, slug: string) => {
    const route = slug === "index" ? "/docs" : `/docs/${slug.replace(/\/index$/, "")}`;
    return `](${route}`;
  });
}
