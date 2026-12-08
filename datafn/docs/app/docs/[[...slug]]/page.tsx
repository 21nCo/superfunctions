import { source } from "@/lib/source";
import {
  DocsPage,
  DocsBody,
  DocsDescription,
  DocsTitle,
} from "fumadocs-ui/page";
import { notFound } from "next/navigation";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { Mermaid } from "@/components/mdx/mermaid";
import type { ComponentType } from "react";
import { LLMCopyButton, ViewOptions } from '@/components/ai/page-actions';
import { gitConfig } from "@/app/layout.config";

type LoadedDocsPageData = {
  body: ComponentType<{ components?: Record<string, unknown> }>;
  description?: string;
  full?: boolean;
  title: string;
  toc?: unknown;
};

export default async function Page(props: {
  params: Promise<{ slug?: string[] }>;
}) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const data = page.data as typeof page.data & LoadedDocsPageData;
  const { body: MDX, description, full, title } = data;
  const toc = Array.isArray(data.toc) ? data.toc : [];
  const rawMarkdownBase =
    process.env.CLOUDFLARE_DOCS_DEPLOY === "1"
      ? "/docs/api/docs/raw"
      : "/api/docs/raw";
  const rawMarkdownUrl = `${rawMarkdownBase}/${page.path}`;

  return (
    <DocsPage
      toc={toc}
      full={full}
      editOnGithub={{
        owner: gitConfig.user,
        repo: gitConfig.repo,
        path: `datafn/docs/content/docs/${page.path}`,
        sha: gitConfig.branch,
      }}
    >
      <DocsTitle>{title}</DocsTitle>
      <DocsDescription className="mb-0">{description}</DocsDescription>
      <div className="flex flex-row gap-2 items-center border-b pb-6">
        <LLMCopyButton markdownUrl={rawMarkdownUrl} />
        <ViewOptions
          markdownUrl={rawMarkdownUrl}
          githubUrl={`https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/datafn/docs/content/docs/${page.path}`}
        />
      </div>
      <DocsBody>
        <MDX components={{ ...defaultMdxComponents, Mermaid }} />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const data = page.data as typeof page.data & LoadedDocsPageData;
  const docsPath = params.slug?.length ? `/docs/${params.slug.join("/")}` : "/docs";
  const image = process.env.DOCS_OG_IMAGE ?? "/opengraph-image";

  return {
    title: data.title,
    description: data.description,
    alternates: {
      canonical: docsPath,
    },
    openGraph: {
      type: "website",
      siteName: "DataFn Docs",
      title: data.title,
      description: data.description,
      url: docsPath,
      images: [
        {
          url: image,
          width: 1200,
          height: 630,
          alt: `${data.title} | DataFn Docs`,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: data.title,
      description: data.description,
      images: [image],
    },
  };
}
