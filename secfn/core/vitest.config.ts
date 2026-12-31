import { configDefaults, defineConfig } from "vitest/config";

import { workspaceSuites } from "./test/redaction-corpus/workspace-suites.js";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/__tests__/**/*.test.ts", "test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...workspaceSuites],
    coverage: {
      reporter: ["text", "lcov"],
      provider: "v8",
    },
  },
});
