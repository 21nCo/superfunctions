import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { hydrate, tick, unmount } from 'svelte';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import AriaReferencesHarness from './fixtures/AriaReferencesHarness.svelte';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server: ViteDevServer;
let renderSsr: (props: Record<string, unknown>) => string;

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
  renderSsr = entry.renderAriaReferencesSsr;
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

    const app = hydrate(AriaReferencesHarness, { target: container, props });
    await settle();
    expect(byTestId(container, 'field-control').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId(container, 'toast-root').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId(container, 'segment-root').hasAttribute('aria-labelledby')).toBe(false);
    unmount(app);
    container.remove();
    document.body.replaceChildren();
  });

  it('keeps references whose targets the server rendered', async () => {
    const props = { withDescriptions: true, withSegmentLabel: true };
    const container = document.createElement('div');
    container.innerHTML = renderSsr(props);
    document.body.append(container);

    const app = hydrate(AriaReferencesHarness, { target: container, props });
    await settle();
    expect(byTestId(container, 'field-control').getAttribute('aria-describedby'))
      .toContain(byTestId(container, 'field-description').id);
    expect(byTestId(container, 'segment-root').getAttribute('aria-labelledby'))
      .toBe(byTestId(container, 'segment-label').id);
    unmount(app);
    container.remove();
    document.body.replaceChildren();
  });
});
