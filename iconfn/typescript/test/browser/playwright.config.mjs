import { defineConfig } from "@playwright/test";

export default defineConfig({
  testMatch: "**/*.browser.mjs",
  outputDir: "../../../../test-results/iconfn-browser",
  workers: 1,
  timeout: 30_000,
  globalTimeout: 180_000,
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
