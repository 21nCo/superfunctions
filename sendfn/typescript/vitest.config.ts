import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^#sendfn-sdk\/(.+)$/,
        replacement: fileURLToPath(new URL('./src/utils/provider-sdks/$1.cjs', import.meta.url)),
      },
      {
        find: 'sendfn/errors',
        replacement: fileURLToPath(new URL('./src/errors.ts', import.meta.url)),
      },
      {
        find: 'sendfn/internal',
        replacement: fileURLToPath(new URL('./src/internal.ts', import.meta.url)),
      },
      {
        find: 'sendfn/adapters/aws-ses',
        replacement: fileURLToPath(new URL('./src/email/aws-ses-adapter.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
  },
});
