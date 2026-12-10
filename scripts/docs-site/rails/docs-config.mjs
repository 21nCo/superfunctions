// Plain JavaScript so DocsFn's config loader can import it from a site's docsfn.config.mjs on
// every supported Node version (it reads a .ts config through a transpiled data: URL, which
// cannot follow relative imports).

/**
 * DocsFn config for a Rails docs site whose content lives in `<product>/docs`.
 * @param {{ product: string, title: string, description: string }} site
 * @returns {import("@docsfn/core").DocsConfig}
 */
export function railsDocsConfig({ product, title, description }) {
  const source = `https://github.com/21nCo/superfunctions/tree/dev/${product}`;
  return {
    schemaVersion: 1,
    site: {
      title,
      description,
      basePath: "/docs",
      editLink: { pattern: `https://github.com/21nCo/superfunctions/edit/dev/${product}/docs/{path}` },
    },
    compat: { preset: "none" },
    content: {
      root: ".",
      docsDir: "content/docs",
      pagesDir: "content/pages",
      blogDir: "content/blog",
      apiDir: "content/api",
      assetsDir: "static",
      metaFileName: "meta.json",
    },
    navigation: {
      topNav: [
        { label: "Docs", href: "/docs" },
        { label: "GitHub", href: source, external: true },
      ],
      sidebars: {
        docs: { title: "Documentation", root: true, include: ["docs/**"] },
      },
    },
    search: { enabled: true, scopes: ["docs"], bodyIndexing: "summary" },
    auth: { enabled: false, mode: "public" },
    analytics: { enabled: false, provider: "watchfn", respectDnt: true },
  };
}
