import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { workspaceSuites } from "../core/test/redaction-corpus/workspace-suites.js";

const source = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

export default defineConfig({
  root: source("secfn/core"),
  resolve: {
    alias: [
      { find: /^@probefn\/contracts\/(.+)$/, replacement: source("probefn/packages/contracts/src/$1.ts") },
      ...["contracts", "storage"].map((name) => ({ find: new RegExp(`^@probefn/${name}$`), replacement: source(`probefn/packages/${name}/src/index.ts`) })),
      { find: /^@superfunctions\/reviewfn-core$/, replacement: source("reviewfn/core/src/index.ts") },
    ],
  },
  test: {
    globals: true,
    environment: "node",
    include: workspaceSuites,
  },
});
