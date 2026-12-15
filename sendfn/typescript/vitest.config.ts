import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'sendfn/errors': fileURLToPath(new URL('./src/errors.ts', import.meta.url)),
      'sendfn/adapters/aws-ses': fileURLToPath(new URL('./src/email/aws-ses-adapter.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
  },
});
