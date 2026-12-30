import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [svelte()],
  cacheDir: './.vite-vitest',
  test: {
    environment: 'node',
    include: ['./tests/**/*.test.ts'],
    // The packed-package test installs the tarball under a .pack-test-* node_modules; its .svelte files need compiling.
    server: { deps: { inline: [/[\\/]\.pack-test-[^\\/]+[\\/]/] } },
  },
  resolve: {
    conditions: ['browser'],
    // Imported Svelte fixtures use the dependencies installed for this test run.
    dedupe: ['@sveltejs/vite-plugin-svelte', '@testing-library/svelte', '@uifn/adapter-kit', '@uifn/core', '@uifn/dom', 'svelte', 'vite'],
  },
});
