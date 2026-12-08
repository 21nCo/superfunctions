// Shared Next.js settings for the fumadocs docs sites (datafn, searchfn, billfn, hostfn).
//
// A Cloudflare docs deploy (scripts/cloudflare-docs/deploy.mjs sets CLOUDFLARE_DOCS_DEPLOY=1)
// needs a static export whose assets load from /docs, because the Worker is routed at
// <host>/docs*. Every other build (local, Vercel) keeps the plain server config.
// The Open Graph image is exported at /opengraph-image, outside that route, so the deploy
// stages a copy at OG_IMAGE_PATH and the sites read DOCS_OG_IMAGE for their metadata.
//
//   import { withCloudflareDocsExport } from "../../scripts/fumadocs-next-config.mjs";
//   export default withMDX(withCloudflareDocsExport({ reactStrictMode: true }));

export const OG_IMAGE_PATH = "/docs/opengraph-image.png";

/**
 * @template {Record<string, unknown>} T
 * @param {T} config the site's own Next.js config
 * @param {Record<string, string | undefined>} [env]
 */
export function withCloudflareDocsExport(config, env = process.env) {
  if (env.CLOUDFLARE_DOCS_DEPLOY !== "1") return config;
  return {
    ...config,
    output: "export",
    trailingSlash: true,
    assetPrefix: "/docs",
    images: { unoptimized: true },
    env: { ...config.env, DOCS_OG_IMAGE: OG_IMAGE_PATH },
  };
}
