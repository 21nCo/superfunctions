import "./global.css";
import "@21n/fonts/styles.css";
import { RootProvider } from "fumadocs-ui/provider";
import { DocsRootLayout, docsRootMetadata } from "@superfunctions/docs-theme";
import type { Metadata } from "next";

const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.NODE_ENV === "development"
    ? "http://localhost:6004"
    : "https://billfn.com");

export const metadata: Metadata = docsRootMetadata(
  {
    name: "BillFn Docs",
    description:
      "Documentation for BillFn, the billing, subscriptions, and entitlement system in Superfunctions.",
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
