import { docsRobots, type DocsRobots, type DocsSiteEnv } from "./robots.js";

export type DocsSite = {
  /** Display name, such as "DataFn Docs". */
  name: string;
  description: string;
  /** Absolute origin of the site, used as the metadata base. */
  siteUrl: string;
};

export type DocsPageInfo = {
  title: string;
  description?: string;
  /** Site path of the page, such as "/docs/guides/setup". */
  path: string;
};

type OgImage = { url: string; width: number; height: number; alt: string };

export type DocsRootMetadata = {
  metadataBase: URL;
  robots: DocsRobots;
  title: { default: string; template: string };
  description: string;
  openGraph: {
    type: "website";
    url: string;
    siteName: string;
    title: string;
    description: string;
    images: OgImage[];
  };
  twitter: { card: "summary_large_image"; title: string; description: string; images: string[] };
};

export type DocsPageMetadata = {
  title: string;
  description?: string;
  alternates: { canonical: string };
  openGraph: {
    type: "website";
    siteName: string;
    title: string;
    description?: string;
    url: string;
    images: OgImage[];
  };
  twitter: { card: "summary_large_image"; title: string; description?: string; images: string[] };
};

/**
 * Where a build serves the site's Open Graph image (app/opengraph-image.tsx).
 * A Cloudflare docs deploy (CLOUDFLARE_DOCS_DEPLOY=1) routes only `/docs*` to the
 * site, so scripts/cloudflare-docs/deploy.mjs stages a copy at this path
 * (OG_IMAGE_PATH in scripts/fumadocs-next-config.mjs). Other builds keep the root route.
 */
export function docsOgImagePath(env: DocsSiteEnv): string {
  return env.CLOUDFLARE_DOCS_DEPLOY === "1" ? "/docs/opengraph-image.png" : "/opengraph-image";
}

/**
 * Where the docs search index is served. Each site exports app/api/search as a static index
 * (fumadocs staticGET); a Cloudflare deploy stages the export's api folder under /docs/api.
 */
export function docsSearchApi(env: DocsSiteEnv): string {
  return env.CLOUDFLARE_DOCS_DEPLOY === "1" ? "/docs/api/search" : "/api/search";
}

function ogImage(url: string, alt: string): OgImage {
  return { url, width: 1200, height: 630, alt };
}

/** Root `metadata` for a docs site's app/layout.tsx. */
export function docsRootMetadata(site: DocsSite, env: DocsSiteEnv): DocsRootMetadata {
  const image = docsOgImagePath(env);
  return {
    metadataBase: new URL(site.siteUrl),
    // Only live builds are indexable; previews and local builds are noindex.
    robots: docsRobots(env),
    title: { default: site.name, template: `%s | ${site.name}` },
    description: site.description,
    openGraph: {
      type: "website",
      url: site.siteUrl,
      siteName: site.name,
      title: site.name,
      description: site.description,
      images: [ogImage(image, site.name)],
    },
    twitter: {
      card: "summary_large_image",
      title: site.name,
      description: site.description,
      images: [image],
    },
  };
}

/** `generateMetadata` result for one docs page. */
export function docsPageMetadata(page: DocsPageInfo, siteName: string, env: DocsSiteEnv): DocsPageMetadata {
  const image = docsOgImagePath(env);
  return {
    title: page.title,
    description: page.description,
    alternates: { canonical: page.path },
    openGraph: {
      type: "website",
      siteName,
      title: page.title,
      description: page.description,
      url: page.path,
      images: [ogImage(image, `${page.title} | ${siteName}`)],
    },
    twitter: {
      card: "summary_large_image",
      title: page.title,
      description: page.description,
      images: [image],
    },
  };
}

/** Site path of the docs page at `slug`: "/docs" for the index. */
export function docsPagePath(slug?: readonly string[]): string {
  return slug?.length ? `/docs/${slug.join("/")}` : "/docs";
}

/** The part of a Fumadocs loader `source` that page metadata needs. */
export type DocsPageSource = {
  getPage(slug?: string[]): { data: unknown } | undefined;
};

type DocsFrontMatter = { title?: unknown; description?: unknown };

/**
 * `generateMetadata` for a `[[...slug]]` docs route, reading each page's title and
 * description from the site's Fumadocs `source`. `notFound` is next/navigation's,
 * called for an unknown slug.
 */
export function docsGenerateMetadata(
  source: DocsPageSource,
  siteName: string,
  notFound: () => never,
  env: DocsSiteEnv,
): (props: { params: Promise<{ slug?: string[] }> }) => Promise<DocsPageMetadata> {
  return async (props) => {
    const { slug } = await props.params;
    const page = source.getPage(slug) ?? notFound();
    const data = page.data as DocsFrontMatter;
    return docsPageMetadata(
      {
        title: String(data.title ?? ""),
        description: typeof data.description === "string" ? data.description : undefined,
        path: docsPagePath(slug),
      },
      siteName,
      env,
    );
  };
}
