import "./global.css";
import "@21n/fonts/styles.css";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout, docsRobots } from "@superfunctions/docs-theme";
import type { Metadata } from "next";

const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.NODE_ENV === "development"
    ? "http://localhost:6004"
    : "https://billfn.com");

// Cloudflare builds serve only /docs*, so the image is staged there (scripts/fumadocs-next-config.mjs).
const ogImage = process.env.DOCS_OG_IMAGE ?? "/opengraph-image";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  // Only live builds are indexable; previews and local builds are noindex.
  robots: docsRobots(process.env),
  title: {
    default: "BillFn Docs",
    template: "%s | BillFn Docs",
  },
  description:
    "Documentation for BillFn, the billing, subscriptions, and entitlement system in Superfunctions.",
  openGraph: {
    type: "website",
    url: siteUrl,
    siteName: "BillFn Docs",
    title: "BillFn Docs",
    description:
      "Documentation for BillFn, the billing, subscriptions, and entitlement system in Superfunctions.",
    images: [
      {
        url: ogImage,
        width: 1200,
        height: 630,
        alt: "BillFn Docs",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "BillFn Docs",
    description:
      "Documentation for BillFn, the billing, subscriptions, and entitlement system in Superfunctions.",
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
