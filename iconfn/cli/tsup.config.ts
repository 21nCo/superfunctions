import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  noExternal: ["@babel/parser", "tinyglobby", "fdir", "picomatch"],
  splitting: false,
  target: "node18",
  platform: "node",
});
