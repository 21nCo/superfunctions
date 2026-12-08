import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { hydrate, tick, unmount } from 'svelte';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import AriaReferencesHarness from './fixtures/AriaReferencesHarness.svelte';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server: ViteDevServer;
let renderServerModule: (props: Record<string, unknown>) => string;

/**
 * Render with the server build and no global `document`, as in Node SSR, so
 * the bridges take their inactive server path.
 */
function renderSsr(props: Record<string, unknown>): string {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  if (!descriptor?.configurable) throw new Error('cannot hide the jsdom document for SSR');
  Reflect.deleteProperty(globalThis, 'document');
  try {
    if (typeof globalThis.document !== 'undefined') throw new Error('document still visible during SSR');
    return renderServerModule(props);
  } finally {
    Object.defineProperty(globalThis, 'document', descriptor);
  }
}

const mounted: Array<ReturnType<typeof hydrate>> = [];

/** Hydrate strictly: a mismatch throws instead of remounting, and any warning fails the test. */
function hydrateStrict(container: HTMLElement, props: Record<string, unknown>) {
  const warn = vi.spyOn(console, 'warn');
  const error = vi.spyOn(console, 'error');
  const app = hydrate(AriaReferencesHarness, { target: container, props, recover: false });
  mounted.push(app);
  return {
    app,
    assertQuiet() {
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    },
  };
}

// Runs after a failed hydration or assertion too, so one test cannot leak into the next.
afterEach(() => {
  for (const app of mounted.splice(0)) unmount(app);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

beforeAll(async () => {
  server = await createServer({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [svelte()],
    ssr: { noExternal: ['@uifn/svelte'] },
    server: { middlewareMode: true, hmr: false },
  });
  const entry = await server.ssrLoadModule('/tests/aria-references-ssr-entry.ts');
  renderServerModule = entry.renderAriaReferencesSsr;
}, 60_000);

afterAll(async () => {
  await server?.close();
});

function byTestId(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`missing ${id}`);
  return element;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

describe('Svelte ARIA id references across SSR and hydration', () => {
  it('keeps references in server output and prunes missing targets on hydration', async () => {
    const props = { segmentAriaLabel: 'Kind' };
    const html = renderSsr(props);
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.append(container);

    // Server output keeps the generated references to parts it cannot see.
    expect(byTestId(container, 'field-control').getAttribute('aria-describedby')).toBeTruthy();
    expect(byTestId(container, 'toast-root').getAttribute('aria-describedby')).toBeTruthy();
    // An explicit aria-label wins during SSR too.
    expect(byTestId(container, 'segment-root').getAttribute('aria-label')).toBe('Kind');
    expect(byTestId(container, 'segment-root').hasAttribute('aria-labelledby')).toBe(false);

    const serverControl = byTestId(container, 'field-control');
    const serverToast = byTestId(container, 'toast-root');
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    assertQuiet();
    // Hydration adopted the server nodes rather than mounting fresh ones.
    expect(byTestId(container, 'field-control')).toBe(serverControl);
    expect(byTestId(container, 'toast-root')).toBe(serverToast);
    expect(byTestId(container, 'field-control').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId(container, 'toast-root').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId(container, 'segment-root').hasAttribute('aria-labelledby')).toBe(false);
  });

  it('keeps references whose targets the server rendered', async () => {
    const props = { withDescriptions: true, withSegmentLabel: true };
    const container = document.createElement('div');
    container.innerHTML = renderSsr(props);
    document.body.append(container);

    const serverControl = byTestId(container, 'field-control');
    const serverId = serverControl.id;
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    assertQuiet();
    expect(byTestId(container, 'field-control')).toBe(serverControl);
    expect(serverControl.id).toBe(serverId);
    expect(byTestId(container, 'field-control').getAttribute('aria-describedby'))
      .toContain(byTestId(container, 'field-description').id);
    expect(byTestId(container, 'segment-root').getAttribute('aria-labelledby'))
      .toBe(byTestId(container, 'segment-label').id);
  });
});
