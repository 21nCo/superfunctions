import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "src/__tests__/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
