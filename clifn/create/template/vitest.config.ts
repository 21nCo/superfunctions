import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each test starts the built CLI in a child process.
    testTimeout: 30_000,
  },
});
