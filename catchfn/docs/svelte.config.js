import adapterAuto from "@sveltejs/adapter-auto";
import adapterCloudflare from "@sveltejs/adapter-cloudflare";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { docsSiteSvelteConfig } from "../../scripts/docs-site/svelte-config.mjs";

export default docsSiteSvelteConfig({ adapterAuto, adapterCloudflare, vitePreprocess });
