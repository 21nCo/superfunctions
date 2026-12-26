import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const serverSource = (file: string) => fileURLToPath(new URL(`../server/src/${file}.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // The admin scope checks rely on the server's own filters, so test against its source, not a stale build.
    alias: [
      { find: /^@secfn\/server$/, replacement: serverSource('index') },
      { find: /^@secfn\/server\/audit$/, replacement: serverSource('audit') }
    ]
  },
  test: {
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts']
  }
});
