import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", reporter: "src/reporter/index.ts" },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  target: "es2022",
  platform: "neutral",
  esbuildPlugins: [
    {
      // The reporter loads the root entry instead of bundling a second copy: both
      // then share the collectors' one set of wrappers and event numbering.
      name: "share-root-entry",
      setup(build) {
        build.onResolve({ filter: /^\.\.\/index\.js$/ }, () => ({ path: build.initialOptions.format === "cjs" ? "./index.cjs" : "./index.js", external: true }));
      },
    },
  ],
});
