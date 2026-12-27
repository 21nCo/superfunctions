import content, { previewOrigin } from "virtual:superfunctions-docs";
import { buildLlmsTxtArtifacts } from "@docsfn/core";
import { createDocsSiteRuntime } from "../../../../scripts/docs-site/runtime";
import docsConfig from "../../../docsfn.config.mjs";

const config = { ...docsConfig, site: { ...docsConfig.site, canonicalUrl: previewOrigin } };
export const { loadDocsSiteSource, getCompiledDocsPage } = createDocsSiteRuntime(config, content, {});

export async function docsLlmsResponse(key: "llmsTxt" | "llmsFullTxt") {
  const { manifest, canonicalUrl } = await loadDocsSiteSource();
  const artifacts = buildLlmsTxtArtifacts(manifest, { canonicalUrl, includeBlog: false });
  return new Response(artifacts[key], { headers: { "content-type": "text/plain; charset=utf-8" } });
}
