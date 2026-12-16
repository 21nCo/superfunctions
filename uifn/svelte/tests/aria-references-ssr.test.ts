import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import AriaReferencesHarness from './fixtures/AriaReferencesHarness.svelte';
import { useSsrHarness } from './ssr-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/aria-references-ssr-entry.ts', 'renderAriaReferencesSsr', AriaReferencesHarness);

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
