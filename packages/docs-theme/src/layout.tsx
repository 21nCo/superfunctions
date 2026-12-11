import type { CSSProperties, ReactNode } from "react";

const DEFAULT_BODY_CLASS_NAME = "flex min-h-screen flex-col";
const DEFAULT_FONT_FAMILY =
  "Twenty One Native, system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif";

export type DocsRootLayoutProps = {
  children: ReactNode;
  lang?: string;
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
};

/**
 * Render the document shell with English, the shared body classes and font by default.
 * Explicit language/classes replace those defaults; body styles merge over the font.
 */
export function DocsRootLayout({
  children,
  lang = "en",
  bodyClassName = DEFAULT_BODY_CLASS_NAME,
  bodyStyle,
}: DocsRootLayoutProps) {
  return (
    <html lang={lang} suppressHydrationWarning>
      <body
        className={bodyClassName}
        style={{ fontFamily: DEFAULT_FONT_FAMILY, ...bodyStyle }}
      >
        {children}
      </body>
    </html>
  );
}

export type DocsSidebarFooterProps = {
  /** The product's live host, for example "datafn.dev"; links to its landing page. */
  host: string;
};

const FOOTER_LINK_CLASS_NAME = "sf-docs-link";

/**
 * The sidebar footer every Superfunctions docs site shows: the product's landing page,
 * Superfunctions and 21n. Plain anchors, because the landing is a different app.
 */
export function DocsSidebarFooter({ host }: DocsSidebarFooterProps) {
  return (
    <p className="sf-docs-footer">
      <a href="/" className={FOOTER_LINK_CLASS_NAME}>{host}</a>
      <span>
        Part of <a href="https://superfunctions.com" className={FOOTER_LINK_CLASS_NAME}>Superfunctions</a>
      </span>
      <span>
        Built at <a href="https://21n.co" className={FOOTER_LINK_CLASS_NAME}>21n</a>
      </span>
    </p>
  );
}
