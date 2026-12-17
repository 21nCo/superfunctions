#!/usr/bin/env node
import { buildLlmsTxtArtifacts, buildManifest, loadDocsConfig } from "@docsfn/core";
import { FsContentProvider } from "@docsfn/provider-fs";
import { generateRailsSiteLlms } from "../../../scripts/docs-site/llms.mjs";

await generateRailsSiteLlms(new URL("..", import.meta.url), "catchfn", {
  buildLlmsTxtArtifacts, buildManifest, loadDocsConfig, FsContentProvider,
});
