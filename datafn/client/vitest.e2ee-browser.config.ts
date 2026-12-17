import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["__tests__/e2ee.test.ts", "__tests__/password-wrapped-key-provider.test.ts"],
    browser: {
      enabled: true,
      headless: true,
      provider: "playwright",
      instances: [{ browser: "chromium" }],
    },
  },
});
