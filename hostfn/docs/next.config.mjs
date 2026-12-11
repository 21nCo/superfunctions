import { createMDX } from "fumadocs-mdx/next";
import { withCloudflareDocsExport } from "../../scripts/fumadocs-next-config.mjs";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = withCloudflareDocsExport({
  reactStrictMode: true,
});

export default withMDX(config);
