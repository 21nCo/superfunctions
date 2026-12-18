import { defineConfig } from 'vitest/config';

// test/stale-read.test.mjs runs under node --test (see the package's test script).
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts']
  }
});
