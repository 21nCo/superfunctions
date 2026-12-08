import { fileURLToPath } from "node:url";

/**
 * SvelteKit config for a docs site. Each site passes the adapters and preprocessor it installs,
 * so its build uses the versions its own package.json pins.
 * @param {{
 *   adapterAuto: () => import("@sveltejs/kit").Adapter,
 *   adapterCloudflare: () => import("@sveltejs/kit").Adapter,
 *   vitePreprocess: (options?: { script?: boolean }) => import("svelte/compiler").PreprocessorGroup,
 * }} packages
 * @param {NodeJS.ProcessEnv} env
 * @returns {import("@sveltejs/kit").Config}
 */
export function docsSiteSvelteConfig({ adapterAuto, adapterCloudflare, vitePreprocess }, env = process.env) {
  const docsDeploy = env.CLOUDFLARE_DOCS_DEPLOY === "1";
  return {
    // script:true so esbuild strips TS that Svelte 5's native stripper leaves
    // behind in published @docsfn/svelte sources (e.g. `activePath?: string` → `activePath?`).
    preprocess: vitePreprocess({ script: true }),
    kit: {
      adapter: docsDeploy ? adapterCloudflare() : adapterAuto(),
      alias: { "@site/docs-search": fileURLToPath(new URL("Search.svelte", import.meta.url)) },
      appDir: docsDeploy ? "docs/_app" : "_app",
      paths: {
        assets: /** @type {"" | `http://${string}` | `https://${string}`} */ (env.CLOUDFLARE_DOCS_ASSETS_ORIGIN ?? ""),
      },
    },
  };
}
