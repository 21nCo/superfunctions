import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const root = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

export default defineConfig({
  resolve: {
    // The redaction corpus runs ReviewFn and ProbeFn from their sources on dev, which import their sibling packages by name.
    alias: [
      { find: /^@probefn\/contracts\/(.+)$/, replacement: root("probefn/packages/contracts/src/$1.ts") },
      ...["contracts", "storage"].map((name) => ({ find: new RegExp(`^@probefn/${name}$`), replacement: root(`probefn/packages/${name}/src/index.ts`) })),
      { find: /^@superfunctions\/reviewfn-core$/, replacement: root("reviewfn/core/src/index.ts") },
    ],
  },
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
