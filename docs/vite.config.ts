import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig, type Plugin } from "vite";
import { docsProducts } from "../scripts/cloudflare-docs/config.mjs";
import { docsSiteCorePlugin } from "../scripts/docs-site/vite";
import { buildDocsContent } from "./scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("./content/docs", import.meta.url));
const repository = fileURLToPath(new URL("../", import.meta.url));

function contentPlugin(): Plugin {
  const id = "\0virtual:superfunctions-docs";
  let content: ReturnType<typeof buildDocsContent> | undefined;
  const inputs = [
    resolve(repository, "README.md"),
    resolve(repository, "release-packages.json"),
    resolve(repository, "superfunctions.owners.json"),
    resolve(repository, "packages"),
  ];
  return {
    name: "superfunctions-docs-content",
    resolveId(source) {
      if (source === "virtual:superfunctions-docs") return id;
    },
    async load(source) {
      if (source !== id) return;
      content ??= buildDocsContent(contentDirectory).catch((error) => {
        content = undefined;
        throw error;
      });
      const files = Object.entries(await content).map(([path, body]) => [`../../../content/docs/${path}`, body]);
      const origin = `https://${docsProducts.superfunctions.hosts.dev}`;
      return `export const previewOrigin = ${JSON.stringify(origin)}; export default ${JSON.stringify(Object.fromEntries(files))};`;
    },
    configureServer(server) {
      server.watcher.add(inputs);
      server.watcher.on("all", (event, path) => {
        if (!["add", "change", "unlink"].includes(event)) return;
        if (!path.startsWith(contentDirectory + sep) && !inputs.includes(path) &&
            !(path.startsWith(inputs[3] + sep) && path.endsWith(`${sep}package.json`))) return;
        content = undefined;
        const module = server.moduleGraph.getModuleById(id);
        if (module) server.moduleGraph.invalidateModule(module);
        server.ws.send({ type: "full-reload" });
      });
    },
  };
}

export default defineConfig({
  plugins: [docsSiteCorePlugin(import.meta.url), contentPlugin(), tailwindcss(), sveltekit()],
});
