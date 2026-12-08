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
    response ??= await resolve(event);
    if (!indexable) {
      response = new Response(response.body, response);
      response.headers.set("x-robots-tag", "noindex, nofollow");
    }
    return response;
  };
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
