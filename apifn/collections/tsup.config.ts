import { defineConfig } from "tsup";
import { buildScriptWorkerUrl } from "./build-script-worker.js";

export default defineConfig((options) => ({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  esbuildPlugins: [{
    name: "embed-script-worker",
    setup(build) {
      build.onLoad({ filter: /[\\/]script-worker-url\.ts$/ }, async () => ({
        contents: `export const getScriptWorkerUrl = () => ${JSON.stringify(await buildScriptWorkerUrl())};`,
      }));
    },
  }],
  watch: options.watch ? ["src", "build-script-worker.ts"] : false,
  dts: true,
  clean: true,
  sourcemap: true,
}));
