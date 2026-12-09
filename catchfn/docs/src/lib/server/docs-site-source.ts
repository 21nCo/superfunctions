import docsConfig from "../../../docsfn.config.mjs";
import { createRailsDocsSiteRuntime } from "../../../../../scripts/docs-site/rails/source";

const content = import.meta.glob("../../../content/**/*.{md,mdx,json,yaml,yml}", {
  query: "?raw", import: "default", eager: true,
}) as Record<string, string>;
const assets = import.meta.glob("../../../static/**/*.{txt,json,yaml,yml,md,mdx}", {
  query: "?raw", import: "default", eager: true,
}) as Record<string, string>;

export const { loadDocsSiteSource, getCompiledDocsPage } = createRailsDocsSiteRuntime(docsConfig, "catchfn", content, assets);
