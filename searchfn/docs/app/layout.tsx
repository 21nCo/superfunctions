import "./global.css";
import "@21n/fonts/styles.css";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout, docsRootMetadata } from "@superfunctions/docs-theme";
import type { Metadata } from "next";

const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  "https://searchfn.com";

export const metadata: Metadata = docsRootMetadata(
  {
    name: "SearchFn Docs",
    description:
      "Documentation for SearchFn, full-text indexing and retrieval utilities in Superfunctions.",
    siteUrl,
  },
  process.env,
);

type DocsRootLayoutProps = Parameters<typeof DocsRootLayout>[0];

export default function Layout({ children }: { children: DocsRootLayoutProps["children"] }) {
  return (
    <DocsRootLayout>
      <RootProvider>{children}</RootProvider>
    </DocsRootLayout>
  );
}
