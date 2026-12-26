import { render } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import ScrollAreaDirHarness from './fixtures/ScrollAreaDirHarness.svelte';

it('puts a ScrollArea dir that is set, changed or removed after mount on the root', async () => {
  const view = render(ScrollAreaDirHarness, {});
  const rootDir = () => view.getByTestId('root').getAttribute('dir');
  expect(rootDir()).toBeNull();
  for (const [dir, expected] of [['ltr', 'ltr'], ['rtl', 'rtl'], [undefined, null], ['ltr', 'ltr'], [undefined, null]] as const) {
    await view.rerender({ dir });
    expect(rootDir()).toBe(expected);
  }
});
