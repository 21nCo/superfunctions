import "./global.css";
import "@21n/fonts/styles.css";
import { docsRootMetadata } from "@superfunctions/docs-theme";
import { DocsSiteRoot, type DocsSiteRootProps } from "@superfunctions/docs-theme/root";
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

export default function Layout({ children }: { children: DocsSiteRootProps["children"] }) {
  return <DocsSiteRoot env={process.env}>{children}</DocsSiteRoot>;
}
