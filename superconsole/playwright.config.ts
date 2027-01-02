import { defineConfig, devices } from 'playwright/test';

const origin = 'http://127.0.0.1:4179';

/**
 * Browser tests against the production build. Run from the repository root:
 * pnpm exec playwright test --config superconsole/playwright.config.ts
 */
export default defineConfig({
  testDir: './tests/browser',
  testMatch: '**/*.spec.ts',
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  reporter: 'line',
  use: { baseURL: origin },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Turbo does not cache `build/`, so it builds only the dependencies here.
    command: 'npm exec -- turbo run build --filter=superconsole^... --filter=@authfn/admin --filter=@datafn/admin --filter=@filefn/admin --concurrency=1 && npm run build && node build',
    url: `${origin}/sign-in`,
    timeout: 900_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    env: {
      HOST: '127.0.0.1',
      PORT: '4179',
      ORIGIN: origin,
      SUPERCONSOLE_INSTALLATION: new URL('./tests/browser/installation.mjs', import.meta.url).href,
    },
  },
});
