import { act, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import manifest from '../../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { checkStylingHooks } from '../../../parity/src/styling-hooks.mjs';
import type { ReactPrimitiveBridge } from '../internal/compound';
import { createPhase14ReactPublicTree } from './fixtures/phase-14-public-tree';

const settle = async (action: () => unknown): Promise<void> => {
  await act(async () => {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('React styling hooks', () => {
  it.each(manifest.vectors.map((vector) => [vector.primitiveId, vector] as const))('%s: every rendered part has the catalog\'s data attributes', async (_id, vector) => {
    const failures = await checkStylingHooks(vector, {
      act: settle,
      async mount(tree, runtime) {
        let bridge: ReactPrimitiveBridge | undefined;
        const mounted = render(createPhase14ReactPublicTree(tree, runtime, (next) => { bridge = next; }));
        await settle(() => undefined);
        return { bridge, unmount: () => settle(() => mounted.unmount()) };
      },
    });
    expect(failures).toEqual([]);
  }, 20_000);
});
