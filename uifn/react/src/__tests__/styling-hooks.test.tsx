import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import manifest from '../../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { checkStylingHooks } from '../../../parity/src/styling-hooks.mjs';
import { Button, Dialog } from '../index';
import type { ReactPrimitiveBridge } from '../internal/compound';
import { createPhase14ReactPublicTree } from './fixtures/phase-14-public-tree';

const settle = async (action: () => unknown): Promise<void> => {
  await act(async () => {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('React styling hooks', () => {
  it.each(['asChild', 'render'] as const)('keeps closed and open Dialog.Trigger hooks on Button.Root through %s', async (composition) => {
    render(
      <Dialog.Root>
        {composition === 'asChild' ? (
          <Dialog.Trigger asChild><Button.Root>Open dialog</Button.Root></Dialog.Trigger>
        ) : (
          <Dialog.Trigger render={<Button.Root />}>Open dialog</Dialog.Trigger>
        )}
        <Dialog.Content><Dialog.Title>Styling hooks dialog</Dialog.Title></Dialog.Content>
      </Dialog.Root>,
    );
    const button = screen.getByRole('button', { name: 'Open dialog' });
    expect(button.getAttribute('data-scope')).toBe('dialog');
    expect(button.getAttribute('data-part')).toBe('trigger');
    expect(button).toHaveAttribute('data-state', 'closed');

    await settle(() => fireEvent.click(button));

    expect(button).toHaveAttribute('data-scope', 'dialog');
    expect(button).toHaveAttribute('data-part', 'trigger');
    expect(button).toHaveAttribute('data-state', 'open');
  });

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
