import "./global.css";
import "@21n/fonts/styles.css";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout, docsRootMetadata } from "@superfunctions/docs-theme";
import type { Metadata } from "next";

const defaultSiteUrl =
  process.env.NODE_ENV === "development"
    ? "http://localhost:6003"
    : "https://hostfn.com";

const rawSiteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : defaultSiteUrl);

const siteUrl = rawSiteUrl.match(/^https?:\/\//i)
  ? rawSiteUrl
  : `https://${rawSiteUrl}`;

export const metadata: Metadata = docsRootMetadata(
  {
    name: "HostFn Docs",
    description:
      "Documentation for HostFn, deployment and server management tooling in Superfunctions.",
    siteUrl,
  },
  process.env,
);

type DocsRootLayoutProps = Parameters<typeof DocsRootLayout>[0];
type RootProviderProps = Parameters<typeof RootProvider>[0];

export default function Layout({ children }: { children: DocsRootLayoutProps["children"] }) {
  return (
    <DocsRootLayout>
      <RootProvider>{children as RootProviderProps["children"]}</RootProvider>
    </DocsRootLayout>
  );
}
