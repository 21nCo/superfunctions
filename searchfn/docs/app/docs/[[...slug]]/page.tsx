import { docsGenerateMetadata } from "@superfunctions/docs-theme";
import { source } from "@/lib/source";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { notFound } from "next/navigation";
import { gitConfig } from "@/app/layout.config";
import { Mermaid } from "@/components/mdx/mermaid";
import type { ComponentProps, ComponentType } from "react";

interface DocsPageData {
  body: ComponentType<{ components?: Record<string, unknown> }>;
  description?: string;
  full?: boolean;
  title: string;
  toc?: ComponentProps<typeof DocsPage>["toc"];
}

export default async function Page(props: {
  params: Promise<{ slug?: string[] }>;
}) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const data = page.data as DocsPageData;
  const MDX = data.body;

  return (
    <DocsPage
      toc={data.toc}
      full={data.full}
      editOnGithub={{
        owner: gitConfig.user,
        repo: gitConfig.repo,
        path: `searchfn/docs/content/docs/${page.path}`,
        sha: gitConfig.branch,
      }}
    >
      <DocsTitle>{data.title}</DocsTitle>
      <DocsDescription>{data.description}</DocsDescription>
      <DocsBody>
        <MDX components={{ ...defaultMdxComponents, Mermaid }} />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export const generateMetadata = docsGenerateMetadata(
  (slug) => source.getPage(slug)?.data as DocsPageData | undefined,
  "SearchFn Docs",
  notFound,
  process.env,
);
