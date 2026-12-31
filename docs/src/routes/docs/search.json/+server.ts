import { createSearchArtifactResponse } from "@docsfn/sveltekit";
import type { DocsSearchArtifact } from "@docsfn/core";
import { loadDocsSiteSource } from "$lib/server/docs-site-source";
import { withSearchIdentifiers } from "$lib/server/search-identifiers";
import type { RequestHandler } from "./$types";

let artifact: DocsSearchArtifact | undefined;

export const GET: RequestHandler = async () => {
  const source = await loadDocsSiteSource();
  artifact ??= withSearchIdentifiers(source.searchArtifact, source.manifest);
  return createSearchArtifactResponse({ artifact });
};
