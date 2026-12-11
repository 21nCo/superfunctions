import "./global.css";
import "@21n/fonts/styles.css";
import { docsRootMetadata } from "@superfunctions/docs-theme";
import { DocsSiteRoot, type DocsSiteRootProps } from "@superfunctions/docs-theme/root";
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

export default function Layout({ children }: { children: DocsSiteRootProps["children"] }) {
  return <DocsSiteRoot env={process.env}>{children}</DocsSiteRoot>;
}
