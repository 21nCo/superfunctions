import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/__tests__/**/*.test.ts", "test/**/*.test.ts"],
    coverage: {
      reporter: ["text", "lcov"],
      provider: "v8",
    },
  },
});
