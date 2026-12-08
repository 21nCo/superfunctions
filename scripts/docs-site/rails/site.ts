import type { DocsManifest, SidebarItem } from "@docsfn/core";
import type { DocsSiteSource } from "../runtime";

/**
 * The Rails docs design: the product-site frame carried into docs, with a
 * sidebar, the article and "On this page" on the right, and a numbered card
 * grid on the docs home. Each docs app describes itself with one RailsSite.
 */
export interface RailsSite {
  /** Product name as the product site writes it, for example "AuthFn". */
  name: string;
  /** The live product origin, without a trailing slash (for example https://authfn.com). */
  liveOrigin: string;
  /** Setup command shown on the docs home. */
  install: string;
  /** Source link in the header. */
  source: string;
}

export function defineRailsSite(site: RailsSite): RailsSite {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(site.liveOrigin)) {
    throw new Error(`liveOrigin must be a bare https origin: ${site.liveOrigin}`);
  }
  return site;
}

/**
 * Only live builds may be indexed. The docs deploy exports
 * VITE_SITE_ENVIRONMENT (dev or live) before building; dev deploys on
 * 21n.site, pull-request builds and local builds all stay out of search.
 */
export function docsSiteIndexable(
  environment: string | undefined = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_SITE_ENVIRONMENT,
): boolean {
  return environment === "live";
}

export interface RailsHomeCard {
  title: string;
  href: string;
  description: string;
  count: number;
}

function firstLink(item: SidebarItem): string | undefined {
  if (item.link) return item.link;
  for (const child of item.items ?? []) {
    const link = firstLink(child);
    if (link) return link;
  }
  return undefined;
}

function countLinks(item: SidebarItem): number {
  return (item.link ? 1 : 0) + (item.items ?? []).reduce((sum, child) => sum + countLinks(child), 0);
}

function pageByPath(manifest: DocsManifest, path: string) {
  return Object.values(manifest.pages).find((page) => page.path === path);
}

/**
 * Cards for the docs home: one per top-level sidebar group, plus one per
 * top-level page other than the home itself. A card's description is the
 * description of the page it opens.
 */
export function railsHomeCards(manifest: DocsManifest, sidebarId = "docs", home = "/docs"): RailsHomeCard[] {
  const sidebar = manifest.sidebars[sidebarId] ?? Object.values(manifest.sidebars)[0];
  if (!sidebar) return [];
  const cards: RailsHomeCard[] = [];
  for (const item of sidebar.items) {
    if (item.type === "separator") continue;
    const href = firstLink(item);
    if (!href || href === home) continue;
    const page = pageByPath(manifest, href);
    cards.push({
      title: item.text || page?.title || href,
      href,
      description: page?.description ?? "",
      count: item.type === "group" ? countLinks(item) : 1,
    });
  }
  return cards;
}

function origin(site: RailsSite, source: Pick<DocsSiteSource, "canonicalUrl">): string {
  return docsSiteIndexable() ? site.liveOrigin : (source.canonicalUrl?.replace(/\/+$/, "") || site.liveOrigin);
}

/** The canonical URL of a docs path: the live product origin on live builds. */
export function canonicalUrl(site: RailsSite, path: string): string {
  return `${site.liveOrigin}${path.startsWith("/") ? path : `/${path}`}`;
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Every docs page and API reference, as a URL path. */
export function docsPaths(manifest: DocsManifest): string[] {
  const paths = new Set<string>();
  for (const page of Object.values(manifest.pages)) paths.add(page.path);
  for (const api of Object.values(manifest.apis)) paths.add(api.path);
  return [...paths].filter((path) => path === "/docs" || path.startsWith("/docs/")).sort();
}

/** Whether the site has an API reference at /docs/api, for the header's "API reference" link. */
export function docsHasApi(manifest: DocsManifest): boolean {
  return docsPaths(manifest).some((path) => path === "/docs/api" || path.startsWith("/docs/api/"));
}

/**
 * Stand-in until DocsFn emits a sitemap itself (DOC-21):
 * every docs page and API reference under the canonical origin.
 */
export function docsSitemapXml(site: RailsSite, source: Pick<DocsSiteSource, "manifest" | "canonicalUrl">): string {
  const base = origin(site, source);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...docsPaths(source.manifest).map((path) => `  <url><loc>${escapeXml(`${base}${path}`)}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

/**
 * Stand-in until DocsFn emits per-page Markdown (DOC-8): the page's own
 * Markdown source with its title and description on top. Returns undefined
 * when the path is not a docs page.
 */
export function docsPageMarkdown(manifest: DocsManifest, pathname: string): string | undefined {
  if (!pathname.endsWith(".md")) return undefined;
  let path = pathname.slice(0, -".md".length);
  if (path === "/docs/index") path = "/docs";
  const page = pageByPath(manifest, path);
  if (!page) return undefined;
  let body = absoluteLinks(page.body, sourceDirectory(page.id)).replace(/^\s+/, "").trimEnd();
  let title = `# ${page.title}`;
  // Keep the source's own H1 when it has one.
  const ownTitle = /^#\s[^\n]*/.exec(body);
  if (ownTitle) {
    title = ownTitle[0];
    body = body.slice(title.length).replace(/^\s+/, "");
  }
  const lede = page.description && !body.includes(page.description) ? [`> ${page.description}`, ""] : [];
  return [title, "", ...lede, body, ""].join("\n");
}

/** "docs:quickstart/index.md" -> "/docs/quickstart/" (the URL folder relative links resolve from). */
function sourceDirectory(id: string): string {
  const file = id.replace(/^[^:]*:/, "");
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  return `/docs/${dir}`;
}

/**
 * Relative links in the source resolve against its file, as on the HTML page; a
 * Markdown copy is read on its own, so write them as absolute docs paths.
 * Covers inline links (`](dest)` and `](<dest>)`) and reference definitions
 * (`[id]: dest`); code fences and inline code are left alone.
 */
export function absoluteLinks(markdown: string, base: string): string {
  const resolve = (href: string): string => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return href;
    const url = new URL(href, `https://docs.invalid${base}`);
    const path = url.pathname.replace(/\.mdx?$/, "").replace(/\/index$/, "").replace(/(.)\/$/, "$1");
    return `${path}${url.search}${url.hash}`;
  };
  const destination = (raw: string): string =>
    raw.startsWith("<") ? `<${resolve(raw.slice(1, -1))}>` : resolve(raw);
  let fence: string | undefined;
  let labelOnly = false;
  return markdown
    .split("\n")
    .map((line) => {
      const pendingLabel = labelOnly;
      labelOnly = false;
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
        return line;
      }
      if (fence) return line;
      // A definition may put its destination on the next line: `[id]:` then `  ./page`.
      if (pendingLabel) {
        const next = /^(\s*)(<[^>\n]*>|\S+)(.*)$/.exec(line);
        if (next) return `${next[1]}${destination(next[2])}${next[3]}`;
      }
      if (/^ {0,3}\[(?!\^)[^\]]+\]:\s*$/.test(line)) {
        labelOnly = true;
        return line;
      }
      const definition = /^( {0,3}\[(?!\^)[^\]]+\]:\s*)(<[^>\n]*>|\S+)(.*)$/.exec(line);
      if (definition) return `${definition[1]}${destination(definition[2])}${definition[3]}`;
      return line
        .split(/(`[^`]*`)/)
        .map((part) => (part.startsWith("`") ? part : part.replace(
          /\]\((<[^>\n]*>|[^)\s]+)((?:\s+"[^"]*")?)\)/g,
          (_match, href: string, title: string) => `](${destination(href)}${title})`,
        )))
        .join("");
    })
    .join("\n");
}

export const markdownHeaders = { "content-type": "text/markdown; charset=utf-8" } as const;
export const xmlHeaders = { "content-type": "application/xml; charset=utf-8" } as const;
