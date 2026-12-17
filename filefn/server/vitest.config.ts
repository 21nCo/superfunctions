import { configDefaults, defineConfig } from 'vitest/config';

// Default (Node) run. tests/workers carries its own config (bundles a Worker and serves it from workerd).
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // The standalone completion contract runs with Node's built-in test runner.
    exclude: [...configDefaults.exclude, 'tests/workers/**', 'tests/completion-replay-contract.test.mjs', 'tests/svg-render-contract.test.mjs'],
  },
});
