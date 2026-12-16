import "./global.css";
import "@21n/fonts/styles.css";
import { docsRootMetadata } from "@superfunctions/docs-theme";
import { DocsSiteRoot, type DocsSiteRootProps } from "@superfunctions/docs-theme/root";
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

export default function Layout({ children }: { children: DocsSiteRootProps["children"] }) {
  return <DocsSiteRoot env={process.env}>{children}</DocsSiteRoot>;
}
