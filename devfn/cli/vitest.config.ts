import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "#windows-file": fileURLToPath(new URL("../../clifn/core/src/windows-file.mjs", import.meta.url)) } },
  test: { environment: "node", include: ["test/**/*.test.ts"],
  // Fail any test file or run that leaves a process running or a temp entry behind.
  globalSetup: ["../test-support/leak-guard.mjs"], setupFiles: ["./test/leak-guard.setup.ts"] } });
