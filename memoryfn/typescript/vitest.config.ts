import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    poolOptions: {
      forks: {
        execArgv: [
          // documents.test.ts holds about 3.8 GB: its mocks keep several 256 MiB inputs until the file ends.
          // Node's default limit is about 2 GB on an 8 GB computer.
          '--max-old-space-size=4608',
          // chunking.test.ts measures heapUsed, which counts garbage that is not collected yet. A small young
          // generation keeps that garbage under the measured limit; a copy of the text still counts in full.
          '--max-semi-space-size=1',
        ],
      },
    },
  },
});
