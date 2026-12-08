import type { Handle } from "@sveltejs/kit";
import type { DocsSiteSource } from "../runtime";
import {
  docsPageMarkdown,
  docsSiteIndexable,
  docsSitemapXml,
  markdownHeaders,
  xmlHeaders,
  type RailsSite,
} from "./site";

/**
 * Server hook for Rails docs sites. Serves each docs page as Markdown at
 * `<page>.md` and the docs sitemap at `/docs/sitemap.xml`, and marks every
 * response of a non-live build noindex (pages also carry the robots meta tag).
 * Stand-ins until DocsFn provides them: Markdown (DOC-8), sitemap and indexing (DOC-21).
 */
export function railsDocsHandle(
  site: RailsSite,
  loadSource: () => Promise<Pick<DocsSiteSource, "manifest" | "canonicalUrl">>,
  indexable = docsSiteIndexable(),
): Handle {
  return async ({ event, resolve }) => {
    const pathname = decodePath(event.url.pathname);
    let response: Response | undefined;
    const method = event.request?.method ?? "GET";
    if (event.isDataRequest || pathname === undefined || (method !== "GET" && method !== "HEAD")) {
      // Client navigation data, malformed paths and other methods go to SvelteKit as they are.
    } else if (pathname === "/docs/sitemap.xml") {
      response = new Response(docsSitemapXml(site, await loadSource()), { headers: xmlHeaders });
    } else if ((pathname === "/docs.md" || pathname.startsWith("/docs/")) && pathname.endsWith(".md")) {
      const markdown = docsPageMarkdown((await loadSource()).manifest, pathname);
      response = markdown === undefined
        ? new Response("Not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } })
        : new Response(markdown, { headers: markdownHeaders });
    }
    if (response && method === "HEAD") response = new Response(null, response);
    response ??= await resolve(event, { transformPageChunk: ({ html }) => dropFallbackTitle(html) });
    if (!indexable) {
      response = new Response(response.body, response);
      response.headers.set("x-robots-tag", "noindex, nofollow");
    }
    return response;
  };
}

const fallbackTitleOpen = "<title data-rails-fallback>";
const titleClose = "</title>";

/**
 * A site's app.html carries `<title data-rails-fallback>` so every page has a title. Remove it
 * when the page renders its own title in the head, so the head keeps exactly one.
 */
export function dropFallbackTitle(html: string): string {
  const start = html.indexOf(fallbackTitleOpen);
  if (start === -1) return html;
  const end = html.indexOf(titleClose, start + fallbackTitleOpen.length);
  if (end === -1) return html;
  const afterFallback = end + titleClose.length;
  const headEnd = html.indexOf("</head>", afterFallback);
  const restOfHead = html.slice(afterFallback, headEnd === -1 ? html.length : headEnd);
  if (!restOfHead.includes("<title")) return html;
  return html.slice(0, start) + html.slice(afterFallback);
}

/** Decode %XX escapes, keeping encoded separators out of the path; undefined when malformed. */
export function decodePath(pathname: string): string | undefined {
  if (/%(?:2f|5c)/i.test(pathname)) return undefined;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
}
