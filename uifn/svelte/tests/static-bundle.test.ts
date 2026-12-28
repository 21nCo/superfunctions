import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import manifest from '../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { createPhase14HarnessRuntime } from '../../parity/src/trace.mjs';
import type { SveltePrimitiveBridge } from '../lib/index.js';
import { settle } from './typing-support.js';

afterEach(cleanup);

describe('simple Svelte parts', () => {
  it('loads each direct entry without evaluating @uifn/dom', async () => {
    // Catch a static import even when a runtime guard prevents platform acquisition.
    vi.doMock('@uifn/dom', () => { throw new Error('A simple part imported @uifn/dom'); });
    try {
      expect((await import('../lib/generated/button/index.js')).Button.Root).toBeDefined();
      expect((await import('../lib/generated/input/index.js')).Input.Root).toBeDefined();
      expect((await import('../lib/generated/textarea/index.js')).Textarea.Root).toBeDefined();
      expect((await import('../lib/generated/badge/index.js')).Badge.Root).toBeDefined();
      expect((await import('../lib/generated/field/index.js')).Field.Label).toBeDefined();
    } finally {
      vi.doUnmock('@uifn/dom');
    }
  }, 20_000);

  it('keeps custom installers on a hand-built static bridge and releases them in reverse order', async () => {
    const { SveltePrimitiveBridge } = await import('../lib/index.js');
    const { ButtonDefinition } = await import('../lib/generated/button/definition.js');
    const events: string[] = [];
    const bridge = new SveltePrimitiveBridge({
      ...ButtonDefinition,
      domBindings: [({ add }) => {
        events.push('install');
        for (const part of ['first', 'second']) add({ destroy: () => events.push(part) });
      }],
    }, {}, {});
    try {
      bridge.registerElement('root', undefined, document.createElement('button'));
      expect(events).toEqual([]);
      await Promise.resolve();
      expect(events).toEqual(['install']);
    } finally {
      bridge.destroy();
    }
    expect(events).toEqual(['install', 'second', 'first']);
    expect(bridge.getLifecycleCounters()).toMatchObject({ domGeneration: 1, domDestroyCount: 1 });
    expect(bridge.getDomResources().total).toBe(0);
  }, 20_000);

  it.each(['Button', 'Input', 'Textarea', 'Badge', 'Field'])('%s registers its parts without a platform lease', async (name) => {
    const { SveltePrimitiveBridge } = await import('../lib/index.js');
    const { default: Harness } = await import('./fixtures/Phase14PublicTreeHarness.svelte');
    const vector = manifest.vectors.find((entry) => entry.primitive === name)!;
    const { rootProps } = createPhase14HarnessRuntime(vector);
    const seen = new Set<SveltePrimitiveBridge>();
    const view = render(Harness, { props: { vector, rootProps, capture: (bridge) => seen.add(bridge) } });
    await settle();
    expect(seen.size).toBe(1);
    const [bridge] = seen;
    expect(bridge).toBeInstanceOf(SveltePrimitiveBridge);
    expect(bridge.getElement('root')).toBe(view.container.firstElementChild);
    if (name === 'Field') expect(bridge.getElement('label')).toBe(view.container.querySelector('label'));
    expect(bridge.getLifecycleCounters().domGeneration).toBe(0);
    view.unmount();
    expect(bridge.getLifecycleCounters()).toMatchObject({ registeredElements: 0, domDestroyCount: 0 });
  }, 20_000);
});
