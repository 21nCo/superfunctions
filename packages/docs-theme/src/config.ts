import { createElement, type ReactNode } from "react";

export type DocsGitConfig = {
  user: string;
  repo: string;
  branch: string;
};

/** A header link rendered as-is (fumadocs `custom` link item). */
export type DocsCustomLink = {
  type: "custom";
  children: ReactNode;
};

export type DocsBaseLayoutProps = {
  nav?: {
    title?: string;
    url?: string;
  };
  githubUrl?: string;
  links?: DocsCustomLink[];
};

const LINK_CLASS_NAME = "sf-docs-link";

/**
 * A plain anchor, so the browser loads the page instead of the docs app routing it: the product
 * landing at "/" is served by a different app on the same host, and superfunctions.com is
 * another site. Both open in the same tab.
 */
function plainLink(href: string, text: string): DocsCustomLink {
  return { type: "custom", children: createElement("a", { href, className: LINK_CLASS_NAME }, text) };
}

/**
 * Create independent navigation options for a docs app.
 * The docs link defaults to `/docs`; branch names are encoded as one URL segment. The header
 * also links back to the product's landing page (`/` on the same host) and to Superfunctions.
 */
export function createBaseLayoutOptions(
  title: string,
  gitConfig: DocsGitConfig,
  docsUrl = "/docs",
): DocsBaseLayoutProps {
  return {
    nav: {
      title,
      url: docsUrl,
    },
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}/tree/${encodeURIComponent(gitConfig.branch)}`,
    links: [plainLink("/", `${title} home`), plainLink("https://superfunctions.com", "Superfunctions")],
  };
}
