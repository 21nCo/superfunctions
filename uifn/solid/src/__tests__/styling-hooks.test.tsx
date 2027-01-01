import { render } from 'solid-js/web';
import { describe, expect, it } from 'vitest';
import manifest from '../../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { checkStylingHooks } from '../../../parity/src/styling-hooks.mjs';
import type { SolidPrimitiveBridge } from '../internal/compound.jsx';
import { createPhase14SolidPublicTree } from './fixtures/phase-14-public-tree.jsx';

const settle = async (action: () => unknown): Promise<void> => {
  await action();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('Solid styling hooks', () => {
  it.each(manifest.vectors.map((vector) => [vector.primitiveId, vector] as const))('%s: every rendered part has the catalog\'s data attributes', async (_id, vector) => {
    const failures = await checkStylingHooks(vector, {
      act: settle,
      async mount(tree, runtime) {
        let bridge: SolidPrimitiveBridge | undefined;
        const host = document.body.appendChild(document.createElement('div'));
        const dispose = render(() => createPhase14SolidPublicTree(tree, runtime, (next) => { bridge = next; }), host);
        await settle(() => undefined);
        return { bridge, unmount: () => settle(dispose) };
      },
    });
    expect(failures).toEqual([]);
  }, 20_000);
});
