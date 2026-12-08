import docsConfig from "../../../docsfn.config.mjs";
import { createDocsSiteRuntime } from "../../../../../scripts/docs-site/runtime";

const content = import.meta.glob("../../../content/**/*.{md,mdx,json,yaml,yml}", {
  query: "?raw", import: "default", eager: true,
}) as Record<string, string>;
const assets = import.meta.glob("../../../static/**/*.{txt,json,yaml,yml,md,mdx}", {
  query: "?raw", import: "default", eager: true,
}) as Record<string, string>;

// GitHub renders the source links for npm readers. Use site routes in the rendered docs.
for (const [file, markdown] of Object.entries(content)) {
  if (!file.endsWith(".md")) continue;
  content[file] = markdown.replace(
    /\]\(https:\/\/github\.com\/21nCo\/superfunctions\/blob\/dev\/catchfn\/docs\/content\/docs\/([\w/-]+)\.md(?=[)#])/g,
    (_, slug: string) => {
      const route = slug === "index" ? "/docs" : `/docs/${slug.replace(/\/index$/, "")}`;
      return `](${route}`;
    },
  );
}

export const {
  loadDocsSiteSource,
  getCompiledDocsPage,
} = createDocsSiteRuntime(docsConfig, content, assets);
