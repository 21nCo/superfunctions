import content, { previewOrigin } from "virtual:superfunctions-docs";
import { buildLlmsTxtArtifacts } from "@docsfn/core";
import { createDocsSiteRuntime } from "../../../../scripts/docs-site/runtime";
import docsConfig from "../../../docsfn.config.mjs";

const config = { ...docsConfig, site: { ...docsConfig.site, canonicalUrl: previewOrigin } };
export const { loadDocsSiteSource, getCompiledDocsPage } = createDocsSiteRuntime(config, content, {});

// DocsFn ends its introduction with a pointer to an MCP server and a manifest, which this site does not have.
const introduction = "For programmatic access, prefer the MCP server\nor the structured manifest emitted alongside this file.";

export async function docsLlmsResponse(key: "llmsTxt" | "llmsFullTxt") {
  const { manifest, canonicalUrl } = await loadDocsSiteSource();
  const artifacts = buildLlmsTxtArtifacts(manifest, { canonicalUrl, includeBlog: false });
  if (key === "llmsFullTxt" && !artifacts[key].includes(introduction)) throw new Error("Unexpected DocsFn llms-full introduction");
  const body = artifacts[key].replace(introduction, `For a page index, see ${canonicalUrl}/docs/llms.txt.`);
  return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
