import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    dts: true,
    noExternal: ["@iconify/utils"],
    splitting: false,
    target: "node18",
    platform: "node",
  },
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    noExternal: ["@babel/parser", "tinyglobby", "fdir", "picomatch"],
    splitting: false,
    target: "node18",
    platform: "node",
  },
]);
