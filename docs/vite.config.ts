import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig, type Plugin } from "vite";
import { docsProducts } from "../scripts/cloudflare-docs/config.mjs";
import { docsSiteCorePlugin } from "../scripts/docs-site/vite";
import { buildDocsContent } from "./scripts/content.mjs";

const contentDirectory = fileURLToPath(new URL("./content/docs", import.meta.url));
const repository = fileURLToPath(new URL("../", import.meta.url));
const packagesDirectory = resolve(repository, "packages");

function contentPlugin(): Plugin {
  const id = "\0virtual:superfunctions-docs";
  let content: ReturnType<typeof buildDocsContent> | undefined;
  const inputs = new Set([
    resolve(repository, "README.md"),
    resolve(repository, "release-packages.json"),
    resolve(repository, "superfunctions.owners.json"),
  ]);
  let watchInput: ((path: string) => void) | undefined;
  return {
    name: "superfunctions-docs-content",
    resolveId(source) {
      if (source === "virtual:superfunctions-docs") return id;
    },
    async load(source) {
      if (source !== id) return;
      content ??= buildDocsContent(contentDirectory, watchInput).catch((error) => {
        content = undefined;
        throw error;
      });
      const files = Object.entries(await content).map(([path, body]) => [`../../../content/docs/${path}`, body]);
      const { hosts } = docsProducts.superfunctions;
      const origin = process.env.CLOUDFLARE_DOCS_PUBLIC_ORIGIN || `https://${hosts.dev}`;
      return `export const publicOrigin = ${JSON.stringify(origin)}; export default ${JSON.stringify(Object.fromEntries(files))};`;
    },
    configureServer(server) {
      server.watcher.add([...inputs, packagesDirectory]);
      watchInput = (path) => {
        if (inputs.has(path)) return;
        inputs.add(path);
        server.watcher.add(path);
      };
      server.watcher.on("all", (event, path) => {
        const [directory, manifest, ...rest] = relative(packagesDirectory, path).split(sep);
        const inPackages = directory !== "" && directory !== "..";
        const newOrRemovedPackage = inPackages && !manifest && ["addDir", "unlinkDir"].includes(event);
        const sharedManifest = inPackages && rest.length === 0 && ["package.json", "pyproject.toml"].includes(manifest);
        const changedInput = ["add", "change", "unlink"].includes(event) &&
          (path.startsWith(contentDirectory + sep) || inputs.has(path) || sharedManifest);
        if (!newOrRemovedPackage && !changedInput) return;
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
