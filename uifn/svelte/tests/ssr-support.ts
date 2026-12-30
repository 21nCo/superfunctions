import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { hydrate, unmount, type Component } from 'svelte';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';

const fixtureRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Register the hooks for a server-render-then-hydrate test of one harness.
 * `entry` is a module (under /tests) whose `exportName` renders the harness
 * with `svelte/server`; it is compiled for the server through Vite.
 */
export function useSsrHarness(entry: string, exportName: string, harness: Component<any>) {
  let server: ViteDevServer;
  let renderServerModule: (props: Record<string, unknown>) => string;
  const mounted: Array<ReturnType<typeof hydrate>> = [];

  beforeAll(async () => {
    server = await createServer({
      root: process.cwd(),
      configFile: false,
      appType: 'custom',
      logLevel: 'error',
      plugins: [svelte()],
      resolve: { dedupe: ['@uifn/adapter-kit', '@uifn/core', '@uifn/dom', 'svelte'] },
      // Resolve the renderer and its development flags under the same SSR conditions as the compiled fixtures.
      ssr: { noExternal: ['@uifn/svelte', 'svelte', 'esm-env'], optimizeDeps: { exclude: ['svelte', 'esm-env'] } },
      server: { middlewareMode: true, hmr: false },
    });
    const modulePath = entry.startsWith('/tests/') ? path.join(fixtureRoot, entry) : entry;
    renderServerModule = (await server.ssrLoadModule(modulePath))[exportName];
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  // Runs after a failed hydration or assertion too, so one test cannot leak into the next.
  afterEach(() => {
    for (const app of mounted.splice(0)) unmount(app);
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  return {
    /**
     * Render with the server build and no global `document`, as in Node SSR, so
     * the bridges take their inactive server path.
     */
    renderSsr(props: Record<string, unknown>): string {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
      if (!descriptor?.configurable) throw new Error('cannot hide the jsdom document for SSR');
      Reflect.deleteProperty(globalThis, 'document');
      try {
        if (typeof globalThis.document !== 'undefined') throw new Error('document still visible during SSR');
        return renderServerModule(props);
      } finally {
        Object.defineProperty(globalThis, 'document', descriptor);
      }
    },
    /** Hydrate strictly: a mismatch throws instead of remounting, and any warning fails the test. */
    hydrateStrict(container: HTMLElement, props: Record<string, unknown>) {
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      const app = hydrate(harness, { target: container, props, recover: false });
      mounted.push(app);
      return {
        app,
        assertQuiet() {
          expect(warn).not.toHaveBeenCalled();
          expect(error).not.toHaveBeenCalled();
        },
      };
    },
  };
}

/** Put server HTML in a container attached to the document, ready to hydrate. */
export function serverContainer(html: string): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.append(container);
  return container;
}
