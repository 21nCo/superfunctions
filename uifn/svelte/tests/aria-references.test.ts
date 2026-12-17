import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import AriaReferencesHarness from './fixtures/AriaReferencesHarness.svelte';
import AriaReferencesDetachedPortalHarness from './fixtures/AriaReferencesDetachedPortalHarness.svelte';
import AriaReferencesCustomRendererHarness from './fixtures/AriaReferencesCustomRendererHarness.svelte';
import AriaReferencesKeyedRenderHarness from './fixtures/AriaReferencesKeyedRenderHarness.svelte';
import AriaReferencesOwnershipHarness from './fixtures/AriaReferencesOwnershipHarness.svelte';
import AriaReferencesPinHarness from './fixtures/AriaReferencesPinHarness.svelte';
import AriaReferencesTabsHarness from './fixtures/AriaReferencesTabsHarness.svelte';
import AriaReferencesSwappedTriggerHarness from './fixtures/AriaReferencesSwappedTriggerHarness.svelte';

afterEach(() => cleanup());

const REFERENCE_ATTRIBUTES = ['aria-labelledby', 'aria-describedby', 'aria-errormessage', 'aria-controls'];

async function settle(): Promise<void> {
  await tick();
  await Promise.resolve();
  await tick();
}

function danglingReferences(): string[] {
  const dangling: string[] = [];
  for (const element of document.querySelectorAll<HTMLElement>('*')) {
    for (const name of REFERENCE_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      for (const id of value.split(/\s+/).filter(Boolean)) {
        if (!document.getElementById(id)) dangling.push(`${element.tagName.toLowerCase()}[${name}=${id}]`);
      }
    }
  }
  return dangling;
}

function byTestId(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`missing ${id}`);
  return element;
}

interface CustomRendererBridge {
  getPartProps: (...args: unknown[]) => { aria?: Record<string, unknown> };
  registerElement: (part: string, value: unknown, element: HTMLElement | null) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Mount the custom-renderer Dialog, register a hand-made trigger without a
 * source token and start counting emits once the trigger has no content to control.
 */
async function mountCustomRendererWithTrigger() {
  let bridge: CustomRendererBridge | undefined;
  const view = render(AriaReferencesCustomRendererHarness, {
    props: { onBridge: (value: unknown) => { bridge ??= value as CustomRendererBridge; } },
  });
  await settle();
  if (!bridge) throw new Error('bridge not exposed');
  const button = document.createElement('button');
  document.body.append(button);
  bridge.registerElement('trigger', undefined, button);
  const emits = { count: 0 };
  const unsubscribe = bridge.subscribe(() => { emits.count += 1; });
  await settle();
  expect(bridge.getPartProps('trigger', undefined, {}).aria?.controls).toBeUndefined();
  emits.count = 0;
  return { bridge, view, button, emits, unsubscribe };
}

describe('Svelte ARIA id references point only at rendered parts', () => {
  it('drops references to parts that are not rendered', async () => {
    render(AriaReferencesHarness);
    await settle();

    expect(byTestId('dialog-content').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId('dialog-content').getAttribute('aria-labelledby')).toBeTruthy();
    expect(byTestId('segment-root').hasAttribute('aria-labelledby')).toBe(false);
    expect(byTestId('toast-root').hasAttribute('aria-describedby')).toBe(false);
    expect(byTestId('toast-root').getAttribute('aria-labelledby')).toBeTruthy();
    expect(byTestId('field-control').hasAttribute('aria-describedby')).toBe(false);
    expect(danglingReferences()).toEqual([]);
  });

  it('keeps references into a portal container the app attaches later', async () => {
    const container = document.createElement('div');
    const view = render(AriaReferencesDetachedPortalHarness, { props: { container } });
    await settle();
    // The dialog opens after mount, so its content first registers inside the detached container.
    await view.rerender({ container, open: true });
    for (let index = 0; index < 3; index += 1) await settle();
    const content = container.querySelector<HTMLElement>('[data-testid="detached-content"]');
    const title = container.querySelector<HTMLElement>('[data-testid="detached-title"]');
    if (!content || !title) throw new Error('portal did not render into the detached container');
    // The open dialog keeps its name from the title while the container is detached.
    expect(content.getAttribute('aria-labelledby')).toBe(title.id);
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);

    document.body.append(container);
    await settle();
    expect(content.getAttribute('aria-labelledby')).toBe(title.id);
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);
    expect(danglingReferences()).toEqual([]);
    container.remove();
  });

  it('drops a reference to a portalled part removed by hand while still registered', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const view = render(AriaReferencesDetachedPortalHarness, { props: { container, open: true } });
    for (let index = 0; index < 3; index += 1) await settle();
    const content = container.querySelector<HTMLElement>('[data-testid="detached-content"]');
    if (!content) throw new Error('portal did not render into the container');
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);

    content.remove();
    // Any later commit re-checks the targets.
    await view.rerender({ container, open: true, triggerTitle: 'Open the editor' });
    for (let index = 0; index < 3; index += 1) await settle();
    expect(byTestId('detached-trigger').hasAttribute('aria-controls')).toBe(false);
    container.remove();
  });

  it('keeps references into a selector-target container the app detaches for a while', async () => {
    const destination = document.createElement('div');
    destination.id = 'dest';
    document.body.append(destination);
    const view = render(AriaReferencesDetachedPortalHarness, { props: { container: '#dest', open: true } });
    for (let index = 0; index < 3; index += 1) await settle();
    const content = destination.querySelector<HTMLElement>('[data-testid="detached-content"]');
    if (!content) throw new Error('portal did not render into #dest');
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);

    destination.remove();
    await view.rerender({ container: '#dest', open: true, triggerTitle: 'Open the editor' });
    for (let index = 0; index < 3; index += 1) await settle();
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);

    document.body.append(destination);
    await settle();
    expect(byTestId('detached-trigger').getAttribute('aria-controls')).toBe(content.id);
    destination.remove();
  });

  it.each(['', '   '])('keeps the title reference when the app passes a blank aria-label (%j)', async (label) => {
    render(AriaReferencesHarness, { props: { dialogAriaLabel: label } });
    await settle();
    const content = byTestId('dialog-content');
    const title = content.querySelector<HTMLElement>('h2, [id*="title"]');
    expect(content.getAttribute('aria-labelledby')).toBeTruthy();
    expect(content.getAttribute('aria-labelledby')).toBe(title?.id);
  });

  it('keeps references to parts that are rendered', async () => {
    render(AriaReferencesHarness, { props: { withDescriptions: true, withSegmentLabel: true } });
    await settle();

    expect(byTestId('dialog-content').getAttribute('aria-describedby')).toBe(byTestId('dialog-description').id);
    expect(byTestId('segment-root').getAttribute('aria-labelledby')).toBe(byTestId('segment-label').id);
    expect(byTestId('toast-root').getAttribute('aria-describedby')).toBe(byTestId('toast-description').id);
    expect(byTestId('field-control').getAttribute('aria-describedby')).toContain(byTestId('field-description').id);
    expect(danglingReferences()).toEqual([]);
  });

  it('follows a part that mounts later and drops it again when it unmounts', async () => {
    const view = render(AriaReferencesHarness);
    await settle();
    expect(byTestId('dialog-content').hasAttribute('aria-describedby')).toBe(false);

    await view.rerender({ withDescriptions: true, withSegmentLabel: true });
    await waitFor(() => {
      expect(byTestId('dialog-content').getAttribute('aria-describedby')).toBe(byTestId('dialog-description').id);
      expect(byTestId('segment-root').getAttribute('aria-labelledby')).toBe(byTestId('segment-label').id);
      expect(byTestId('toast-root').getAttribute('aria-describedby')).toBe(byTestId('toast-description').id);
      expect(byTestId('field-control').getAttribute('aria-describedby')).toContain(byTestId('field-description').id);
    });

    await view.rerender({ withDescriptions: false, withSegmentLabel: false });
    await waitFor(() => {
      expect(byTestId('dialog-content').hasAttribute('aria-describedby')).toBe(false);
      expect(byTestId('segment-root').hasAttribute('aria-labelledby')).toBe(false);
      expect(byTestId('toast-root').hasAttribute('aria-describedby')).toBe(false);
      expect(byTestId('field-control').hasAttribute('aria-describedby')).toBe(false);
    });
    expect(danglingReferences()).toEqual([]);
  });

  it('lets an explicit aria-label win over the generated aria-labelledby', async () => {
    render(AriaReferencesHarness, { props: { withSegmentLabel: true, segmentAriaLabel: 'Kind' } });
    await settle();

    const root = byTestId('segment-root');
    expect(root.getAttribute('aria-label')).toBe('Kind');
    expect(root.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('lets an explicit aria-describedby win over the generated reference', async () => {
    render(AriaReferencesHarness, { props: { withDescriptions: true, dialogDescribedBy: 'app-help' } });
    await settle();

    expect(byTestId('dialog-content').getAttribute('aria-describedby')).toBe('app-help');
  });

  it('reports no aria-valid-attr-value violation or review item with or without the referenced parts', async () => {
    for (const props of [{}, { withDescriptions: true, withSegmentLabel: true }]) {
      const view = render(AriaReferencesHarness, { props });
      await settle();
      const result = await axe.run(document.body, {
        runOnly: { type: 'rule', values: ['aria-valid-attr-value'] },
      });
      // axe reports an id reference with no rendered target as a violation or,
      // for aria-describedby, as needing review; neither may appear.
      const flagged = [...result.violations, ...result.incomplete]
        .flatMap((entry) => entry.nodes.map((node) => node.html));
      expect(flagged).toEqual([]);
      view.unmount();
      cleanup();
    }
  });

  it('keeps an aria-labelledby the part protects when the app passes aria-label', async () => {
    render(AriaReferencesOwnershipHarness);
    await settle();

    const content = byTestId('accordion-content');
    expect(content.getAttribute('aria-label')).toBe('Details');
    expect(content.getAttribute('aria-labelledby')).toBe(byTestId('accordion-trigger').id);
  });

  it('prunes a protected generated reference when the app override was refused', async () => {
    render(AriaReferencesOwnershipHarness);
    await settle();

    // Dialog.Trigger protects aria-controls, so core keeps its own reference to
    // Dialog.Content, which is not rendered and is therefore pruned.
    expect(byTestId('dialog-trigger').hasAttribute('aria-controls')).toBe(false);
    // An id passed for focus management is not an ARIA source, so it does not
    // keep a reference to the unrendered content alive.
    expect(byTestId('focus-dialog-trigger').hasAttribute('aria-controls')).toBe(false);
  });

  it('keeps an id the app passes as an input even before the app renders it', async () => {
    const view = render(AriaReferencesOwnershipHarness);
    await settle();
    expect(byTestId('number-input').getAttribute('aria-describedby')).toBe('late-help other-help');

    await view.rerender({ withHelp: true });
    await settle();
    expect(byTestId('number-input').getAttribute('aria-describedby')).toBe('late-help other-help');
  });

  it('follows a mounted part whose id changes', async () => {
    const view = render(AriaReferencesOwnershipHarness, { props: { descriptionId: 'custom-description' } });
    await settle();
    const control = byTestId('field-control');
    const description = byTestId('field-description');
    const describedBy = () => (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    expect(describedBy().every((id) => document.getElementById(id) !== null)).toBe(true);

    await view.rerender({ descriptionId: undefined });
    await waitFor(() => {
      expect(describedBy()).toContain(description.id);
    });
    expect(describedBy().every((id) => document.getElementById(id) !== null)).toBe(true);
  });

  it('does not re-project when a remounted part leaves every reference target unchanged', async () => {
    let mounts = 0;
    render(AriaReferencesKeyedRenderHarness, { props: { onMount: () => { mounts += 1; } } });
    for (let index = 0; index < 10; index += 1) await settle();

    expect(mounts).toBeLessThanOrEqual(3);
    const settled = mounts;
    for (let index = 0; index < 10; index += 1) await settle();
    expect(mounts).toBe(settled);
    expect(byTestId('keyed-trigger').hasAttribute('aria-controls')).toBe(false);
  });

  it('restores the reference on every mounted part when the target mounts beside a new part', async () => {
    const view = render(AriaReferencesPinHarness);
    await settle();
    expect(byTestId('pin-input-0').hasAttribute('aria-labelledby')).toBe(false);

    await view.rerender({ expanded: true });
    await waitFor(() => {
      const label = byTestId('pin-label').id;
      expect(byTestId('pin-input-0').getAttribute('aria-labelledby')).toBe(label);
      expect(byTestId('pin-input-1').getAttribute('aria-labelledby')).toBe(label);
    });
  });

  it('keeps following the target after a part replaces its element', async () => {
    const view = render(AriaReferencesSwappedTriggerHarness);
    await settle();
    expect(byTestId('swapped-trigger').hasAttribute('aria-controls')).toBe(false);

    await view.rerender({ asLink: true });
    await settle();
    expect(byTestId('swapped-trigger').tagName).toBe('A');

    await view.rerender({ asLink: true, withContent: true });
    await waitFor(() => {
      expect(byTestId('swapped-trigger').getAttribute('aria-controls')).toBe(byTestId('swapped-content').id);
    });
  });

  it('refreshes once per target change even when a tracked part stops re-projecting', async () => {
    let bridge: { getPartProps: (...args: unknown[]) => unknown; subscribe: (listener: () => void) => () => void } | undefined;
    const view = render(AriaReferencesSwappedTriggerHarness, {
      props: { onBridge: (value: unknown) => { bridge ??= value as typeof bridge; } },
    });
    await settle();
    if (!bridge) throw new Error('bridge not exposed');
    // A part instance that projected once and then paused (for example during
    // an outro transition) keeps its recorded miss for Dialog.Content.
    bridge.getPartProps('trigger', undefined, {}, {});
    let emits = 0;
    const unsubscribe = bridge.subscribe(() => { emits += 1; });
    emits = 0;

    await view.rerender({ withContent: true });
    for (let index = 0; index < 20; index += 1) await settle();
    unsubscribe();
    expect(emits).toBeLessThanOrEqual(3);
  });

  it('notifies a custom renderer that reads part props without a source token', async () => {
    const { bridge, view, button, emits, unsubscribe } = await mountCustomRendererWithTrigger();

    await view.rerender({ withContent: true });
    for (let index = 0; index < 5; index += 1) await settle();
    expect(emits.count).toBeGreaterThan(0);
    expect(bridge.getPartProps('trigger', undefined, {}).aria?.controls).toBe(byTestId('custom-content').id);
    unsubscribe();
    bridge.registerElement('trigger', undefined, null);
    button.remove();
  });

  it('does not keep checking targets read for parts that never register', async () => {
    let bridge: { getPartProps: (...args: unknown[]) => unknown } | undefined;
    const view = render(AriaReferencesTabsHarness, {
      props: { onBridge: (value: unknown) => { bridge ??= value as typeof bridge; } },
    });
    await settle();
    if (!bridge) throw new Error('bridge not exposed');
    for (let index = 0; index < 100; index += 1) bridge.getPartProps('trigger', `preview-${index}`, {});

    // The first refresh drops the unregistered reads; later ones never see them.
    await view.rerender({ second: true });
    for (let index = 0; index < 5; index += 1) await settle();
    const lookups = vi.spyOn(document, 'getElementById');
    await view.rerender({ second: false });
    for (let index = 0; index < 5; index += 1) await settle();
    const counted = lookups.mock.calls.length;
    lookups.mockRestore();
    expect(counted).toBeLessThan(50);
  });

  it('still notifies subscribers when a read sees a target change before the refresh', async () => {
    const { bridge, view, button, emits, unsubscribe } = await mountCustomRendererWithTrigger();

    // The content registers, and an extra read lands before the queued refresh.
    const content = document.createElement('div');
    content.id = String((bridge.getPartProps('content', undefined, {}) as { id?: string }).id);
    // An open dialog's content needs an accessible name once it registers.
    content.setAttribute('aria-label', 'Content');
    document.body.append(content);
    bridge.registerElement('content', undefined, content);
    expect(bridge.getPartProps('trigger', undefined, {}).aria?.controls).toBe(content.id);
    for (let index = 0; index < 5; index += 1) await settle();
    expect(emits.count).toBeGreaterThan(0);
    unsubscribe();
    bridge.registerElement('trigger', undefined, null);
    bridge.registerElement('content', undefined, null);
    button.remove();
    content.remove();
    void view;
  });
});
