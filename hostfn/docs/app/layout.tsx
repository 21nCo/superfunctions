import "./global.css";
import "@21n/fonts/styles.css";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout, docsRobots } from "@superfunctions/docs-theme";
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

// Cloudflare builds serve only /docs*, so the image is staged there (scripts/fumadocs-next-config.mjs).
const ogImage = process.env.DOCS_OG_IMAGE ?? "/opengraph-image";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  // Only live builds are indexable; previews and local builds are noindex.
  robots: docsRobots(process.env),
  title: {
    default: "HostFn Docs",
    template: "%s | HostFn Docs",
  },
  description:
    "Documentation for HostFn, deployment and server management tooling in Superfunctions.",
  openGraph: {
    type: "website",
    url: siteUrl,
    siteName: "HostFn Docs",
    title: "HostFn Docs",
    description:
      "Documentation for HostFn, deployment and server management tooling in Superfunctions.",
    images: [
      {
        url: ogImage,
        width: 1200,
        height: 630,
        alt: "HostFn Docs",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "HostFn Docs",
    description:
      "Documentation for HostFn, deployment and server management tooling in Superfunctions.",
    images: [ogImage],
  },
};

type DocsRootLayoutProps = Parameters<typeof DocsRootLayout>[0];
type RootProviderProps = Parameters<typeof RootProvider>[0];

export default function Layout({ children }: { children: DocsRootLayoutProps["children"] }) {
  return (
    <DocsRootLayout>
      <RootProvider>{children as RootProviderProps["children"]}</RootProvider>
    </DocsRootLayout>
  );
}
