import { fileURLToPath } from 'node:url';
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';
import nodeConfig from './vitest.config.js';

/**
 * Runs the SQLite storage conformance suite inside workerd against a local
 * Cloudflare D1 database provided by Miniflare; no Cloudflare account is used.
 */
export default defineWorkersConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: nodeConfig.plugins,
  resolve: nodeConfig.resolve,
  test: {
    include: ['src/__tests__/workerd/**/*.test.ts'],
    globalSetup: ['./src/__tests__/workerd/slow-backend.ts'],
    testTimeout: 60_000,
    poolOptions: {
      workers: {
        isolatedStorage: true,
        singleWorker: true,
        miniflare: {
          compatibilityDate: '2025-11-13',
          compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
          d1Databases: ['DB']
        }
      }
    }
  }
});
