import { loadDocsPage } from "../page";
import { railsHomeCards, type RailsHomeCard } from "./site";
import { wrapTables } from "./scroll-tables";
import { highlightCode } from "./highlight";
import { addTabAnchors } from "./tab-anchors";

type LoadDocsPageInput = Parameters<typeof loadDocsPage>[0];

export interface RailsPageMeta {
  route: string;
  isHome: boolean;
  title: string;
  description?: string;
  /** Markdown twin of the page, for pages (not API references). */
  markdownPath?: string;
  cards: RailsHomeCard[];
  /** Whether the page shows its title and description above the content (its source has no H1). */
  showTitle: boolean;
}

/** loadDocsPage plus what the Rails design needs: the home card grid and page meta. */
export async function loadRailsDocsPage(input: LoadDocsPageInput) {
  const data = await loadDocsPage(input);
  const route = data.surface.canonicalPath || data.surface.route || "/docs";
  const isHome = route === "/docs";
  const cards = isHome ? railsHomeCards(input.source.manifest, input.options?.fallbackSidebarId ?? "docs") : [];
  const page = data.routeEntry.kind === "page"
    ? Object.values(input.source.manifest.pages).find((entry) => entry.path === route)
    : undefined;
  const rails: RailsPageMeta = {
    route,
    isHome: isHome && cards.length > 0,
    title: data.surface.title ?? data.siteTitle,
    description: data.surface.description,
    markdownPath: data.routeEntry.kind === "page" ? `${route}.md` : undefined,
    cards,
    showTitle: page !== undefined && !/^\s*#\s/.test(page.body),
  };
  // Wide tables on every page scroll inside their own focusable region, so a phone-width
  // page never scrolls sideways; code blocks are highlighted on the server. The result is kept
  // per compiled page, so a cached page is highlighted once, not on every request.
  const compiled = data.compiled ? await renderCompiled(data.compiled) : data.compiled;
  return { ...data, compiled, rails };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rendered = new WeakMap<object, Promise<any>>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderCompiled<T extends { blocks: any[] }>(compiled: T): Promise<T> {
  let result = rendered.get(compiled);
  if (!result) {
    result = highlightCode(wrapTables(compiled)).then(addTabAnchors);
    rendered.set(compiled, result);
    result.catch(() => rendered.delete(compiled));
  }
  return result;
}

type RailsDocsPageDeps = Omit<LoadDocsPageInput, "slug" | "source"> & {
  loadSource: () => Promise<LoadDocsPageInput["source"]>;
};

/** The docs `[...slug]` page load for a Rails site, returning only what RailsDocsPage renders. */
export function railsDocsPageLoad({ loadSource, ...deps }: RailsDocsPageDeps) {
  return async ({ params }: { params: { slug?: string } }) => {
    const result = await loadRailsDocsPage({ ...deps, slug: params.slug, source: await loadSource() });
    return {
      routeEntry: result.routeEntry.kind === "page" ? { kind: "page" as const } : result.routeEntry,
      surface: result.surface,
      sidebar: result.sidebar,
      compiled: result.compiled,
      siteTitle: result.siteTitle,
      rails: result.rails,
    };
  };
}
