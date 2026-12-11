import type { ReactNode } from "react";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout } from "./layout.js";
import { docsSearchApi } from "./metadata.js";
import type { DocsSiteEnv } from "./robots.js";

// Its own entry point (@superfunctions/docs-theme/root), because fumadocs-ui needs Next at runtime
// and the main entry stays usable from plain Node.

export type DocsSiteRootProps = {
  children: ReactNode;
  /** The build environment, usually `process.env`; picks where the static search index is served. */
  env: DocsSiteEnv;
};

/**
 * The root layout of a fumadocs docs site: the document shell and fumadocs' provider, searching
 * the static index that `app/api/search/route.ts` exports.
 */
export function DocsSiteRoot({ children, env }: DocsSiteRootProps) {
  return (
    <DocsRootLayout>
      <RootProvider search={{ options: { type: "static", api: docsSearchApi(env) } }}>{children}</RootProvider>
    </DocsRootLayout>
  );
}
