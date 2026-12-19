import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/errors.ts",
    "src/controller.ts",
    "src/environment.ts",
    "src/parts.ts",
    "src/algorithms/*.ts",
    "src/primitives/index.ts",
    "src/primitives/overlay.ts",
    "src/utils/id.ts",
    "src/utils/index.ts",
    "src/aria/*.ts",
  ],
  format: ["cjs", "esm"],
  dts: true,
  // Keep tsup's barrel and utility outputs reproducible. The per-primitive ESM
  // entries share chunks in the separate esbuild pass in scripts/build.mjs.
  splitting: false,
  sourcemap: true,
  clean: process.env.UIFN_CORE_DEV_WATCH !== "1",
  treeshake: true,
  minify: false,
  define: {
    __UIFN_DEV_TRACE__: "false",
  },
});
