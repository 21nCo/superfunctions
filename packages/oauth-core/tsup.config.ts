import { defineConfig } from "tsup";

export default defineConfig({
  // `redaction` is a separate browser-safe entry: it must not import the
  // Node-only PKCE, state or service modules that the root entry re-exports.
  entry: {
    index: "src/index.ts",
    redaction: "src/redaction.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  target: "es2022",
});
