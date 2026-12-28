import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import manifest from '../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { checkStylingHooks } from '../../parity/src/styling-hooks.mjs';
import type { SveltePrimitiveBridge } from '../lib/internal/compound.js';
import Phase14PublicTreeHarness from './fixtures/Phase14PublicTreeHarness.svelte';

afterEach(() => cleanup());

const settle = async (action: () => unknown): Promise<void> => {
  await action();
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
};

describe('Svelte styling hooks', () => {
  it.each(manifest.vectors.map((vector) => [vector.primitiveId, vector] as const))('%s: every rendered part has the catalog\'s data attributes', async (_id, vector) => {
    const failures = await checkStylingHooks(vector, {
      act: settle,
      async mount(tree, runtime) {
        let bridge: SveltePrimitiveBridge | undefined;
        const capture = (next: SveltePrimitiveBridge) => { bridge = next; };
        const mounted = render(Phase14PublicTreeHarness, { props: { vector: tree, rootProps: runtime.rootProps, capture } });
        await settle(() => undefined);
        return { bridge, unmount: () => settle(() => mounted.unmount()) };
      },
    });
    expect(failures).toEqual([]);
  }, 20_000);
});
