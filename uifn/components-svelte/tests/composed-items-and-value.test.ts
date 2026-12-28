// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import RegionHarness from './fixtures/RegionHarness.svelte';

afterEach(() => cleanup());

async function press(target: Element): Promise<void> {
  await fireEvent.click(target);
  for (let index = 0; index < 4; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

const bound = () => screen.getByTestId('bound').textContent;

describe.each(['Select', 'Combobox', 'RadioGroup'] as const)('composed %s with new items', (kind) => {
  const mount = async (nullable: boolean) => {
    const onValueChange = vi.fn();
    render(RegionHarness, { kind, nullable, onValueChange });
    await tick();
    const control = screen.getByRole(kind === 'RadioGroup' ? 'radiogroup' : 'combobox', { name: 'Region' });
    const shown = () => {
      if (kind === 'RadioGroup') return screen.queryByRole('radio', { checked: true })?.closest('label')?.textContent?.trim();
      return control instanceof HTMLInputElement ? control.value : control.textContent?.trim();
    };
    const pick = async (name: string) => {
      // The Combobox text filters its list, so the user types before picking.
      if (control instanceof HTMLInputElement) await fireEvent.input(control, { target: { value: name } });
      if (kind !== 'RadioGroup') await press(control);
      await press(kind === 'RadioGroup' ? screen.getByText(name) : screen.getByRole('option', { name, hidden: true }));
    };
    expect(shown()).toBe('Berlin');
    return { shown, pick, onValueChange };
  };

  it.each([true, false])('keeps the value the app sets together with them (nullable: %s)', async (nullable) => {
    const { shown, onValueChange } = await mount(nullable);
    await press(screen.getByTestId('lyon'));
    expect(bound()).toBe('lyon');
    expect(shown()).toBe('Lyon');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it.each([
    { nullable: true, repaired: null },
    { nullable: false, repaired: 'paris' },
  ])('repairs a missing choice when the app sets no value or an unknown one (nullable: $nullable)', async ({ nullable, repaired }) => {
    for (const change of ['items', 'unknown']) {
      const { onValueChange } = await mount(nullable);
      await press(screen.getByTestId(change));
      expect(bound()).toBe(repaired ?? 'none');
      expect(onValueChange.mock.calls).toEqual([[repaired]]);
      cleanup();
    }
  });

  it('keeps what the user picked when more items arrive', async () => {
    const { shown, pick, onValueChange } = await mount(true);
    await press(screen.getByTestId('lyon'));
    await pick('Paris');
    expect(bound()).toBe('paris');
    await press(screen.getByTestId('more'));
    expect(bound()).toBe('paris');
    expect(shown()).toBe('Paris');
    expect(onValueChange.mock.calls).toEqual([['paris']]);
  });
});
