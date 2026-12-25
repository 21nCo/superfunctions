import { defineConfig } from "tsup";

export default defineConfig({
  // `apifn mcp` runs mcp-loader in a child process to load user modules; it sits beside the others.
  entry: { index: "src/index.ts", bin: "src/bin.ts", "mcp-loader": "src/commands/mcp-loader.ts" },
  format: ["cjs", "esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  // import.meta.url (which finds mcp-loader.js) in the CommonJS build too.
  shims: true,
});
