import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [svelte()],
  resolve: { conditions: ["browser", "development"], dedupe: ["@mdfn/core", "@mdfn/markdown"] },
  ssr: { noExternal: ["svelte"] },
  test: { include: ["tests/**/*.test.ts"], environment: "jsdom", passWithNoTests: false },
});
