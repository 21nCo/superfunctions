import assert from "node:assert/strict";
import { test } from "node:test";
import { OG_IMAGE_PATH, withCloudflareDocsExport } from "./fumadocs-next-config.mjs";

test("a Cloudflare docs deploy gets a static export served from /docs", () => {
  assert.deepEqual(withCloudflareDocsExport({ reactStrictMode: true }, { CLOUDFLARE_DOCS_DEPLOY: "1" }), {
    reactStrictMode: true,
    output: "export",
    trailingSlash: true,
    assetPrefix: "/docs",
    images: { unoptimized: true },
  });
  assert.equal(OG_IMAGE_PATH, "/docs/opengraph-image.png");
});

test("every other build keeps the site's own config", () => {
  const config = { reactStrictMode: true };
  assert.equal(withCloudflareDocsExport(config, {}), config);
  assert.equal(withCloudflareDocsExport(config, { CLOUDFLARE_DOCS_DEPLOY: "0" }), config);
});
