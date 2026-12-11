import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // template/test/cli.test.ts belongs to generated projects and runs there, never here.
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "template/**", ".tmp/**"],
    // The end-to-end test compiles and tests a generated project.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
