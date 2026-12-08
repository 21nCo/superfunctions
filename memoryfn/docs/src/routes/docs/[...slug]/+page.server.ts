import { resolveMarkdownRelativeLinks } from "@docsfn/core";
import { getCompiledDocsPage, loadDocsSiteSource } from "$lib/server/docs-site-source";
import { railsDocsPageLoad } from "../../../../../../scripts/docs-site/rails/page";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = railsDocsPageLoad({
  loadSource: loadDocsSiteSource,
  getCompiledDocsPage,
  resolveMarkdownRelativeLinks,
  options: { apiBreadcrumbLabel: "Package reference", apiBreadcrumbHref: "/docs/reference", fallbackSidebarId: "docs" },
});
