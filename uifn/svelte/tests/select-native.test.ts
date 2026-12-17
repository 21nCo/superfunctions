import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import SelectNativeHarness from './fixtures/SelectNativeHarness.svelte';
import SelectNativeResetHarness from './fixtures/SelectNativeResetHarness.svelte';
import SelectNativeOwnOptionsHarness from './fixtures/SelectNativeOwnOptionsHarness.svelte';

afterEach(() => cleanup());

async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

function nativeSelect(): HTMLSelectElement {
  const element = document.querySelector<HTMLSelectElement>('[data-testid="native"]');
  if (!element) throw new Error('missing native select');
  return element;
}

function submitted(): string[] {
  const form = document.querySelector<HTMLFormElement>('[data-testid="form"]');
  if (!form) throw new Error('missing form');
  return new FormData(form).getAll('duration').map(String);
}

describe('Select.Native', () => {
  it('renders a labelled native select with an option per item and an optgroup per group', async () => {
    render(SelectNativeHarness, { value: '30' });
    await settle();
    const select = nativeSelect();
    expect(select.tagName.toLowerCase()).toBe('select');
    expect(screen.getByRole('combobox', { name: 'Duration' })).toBe(select);
    const groups = [...select.querySelectorAll('optgroup')];
    expect(groups.map((group) => group.label)).toEqual(['Short', 'Long']);
    expect(groups.map((group) => [...group.querySelectorAll('option')].map((option) => option.textContent))).toEqual([
      ['15 minutes', '30 minutes'],
      ['1 hour', '2 hours'],
    ]);
    expect(select.querySelector<HTMLOptionElement>('option[value="120"]')?.disabled).toBe(true);
    expect(select.value).toBe('30');
    expect(submitted()).toEqual(['30']);
  });

  it('commits a change, calls onValueChange and submits the new value', async () => {
    const onValueChange = vi.fn();
    render(SelectNativeHarness, { value: '30', onValueChange });
    await settle();
    const select = nativeSelect();
    select.value = '60';
    await fireEvent.change(select);
    await settle();
    expect(onValueChange).toHaveBeenCalledWith('60');
    expect(select.value).toBe('60');
    expect(submitted()).toEqual(['60']);
  });

  it('selects several options in multiple mode', async () => {
    const onValueChange = vi.fn();
    render(SelectNativeHarness, { multiple: true, value: ['15'], onValueChange });
    await settle();
    const select = nativeSelect();
    expect(select.multiple).toBe(true);
    expect(select.querySelector('option[value=""]')).toBeNull();
    for (const option of select.options) option.selected = option.value === '15' || option.value === '60';
    await fireEvent.change(select);
    await settle();
    expect(onValueChange).toHaveBeenCalledWith(['15', '60']);
    expect(submitted()).toEqual(['15', '60']);
  });

  it('leads with an empty option while nothing is chosen and reflects required, disabled and invalid', async () => {
    render(SelectNativeHarness, { nullable: true, required: true, disabled: true });
    await settle();
    const select = nativeSelect();
    expect(select.options[0]?.value).toBe('');
    expect(select.value).toBe('');
    expect(select.required).toBe(true);
    expect(select.disabled).toBe(true);
    expect(select.getAttribute('aria-invalid')).toBe('true');
    expect(submitted()).toEqual([]);
  });

  it('returns to the default selection on form reset', async () => {
    render(SelectNativeResetHarness, {});
    await settle();
    const select = nativeSelect();
    select.value = '15';
    await fireEvent.change(select);
    await settle();
    expect(select.value).toBe('15');
    document.querySelector<HTMLFormElement>('[data-testid="form"]')!.reset();
    await settle();
    expect(select.value).toBe('30');
    expect(submitted()).toEqual(['30']);
  });

  it('submits the default selection straight after a form reset, before Select catches up', async () => {
    render(SelectNativeResetHarness, {});
    await settle();
    const select = nativeSelect();
    select.value = '15';
    await fireEvent.change(select);
    await settle();
    document.querySelector<HTMLFormElement>('[data-testid="form"]')!.reset();
    expect(submitted()).toEqual(['30']);
  });

  it('points Select.Label at the native select, so the label activates it', async () => {
    render(SelectNativeHarness, {});
    await settle();
    const select = nativeSelect();
    const label = screen.getByText('Duration').closest('label')!;
    expect(label.htmlFor).toBe(select.id);
    expect(Array.from(select.labels ?? [])).toContain(label);
    cleanup();
    expect(label.hasAttribute('for')).toBe(false);
  });

  it("moves the label's for when the select's id changes", async () => {
    render(SelectNativeHarness, {});
    await settle();
    const select = nativeSelect();
    const label = screen.getByText('Duration').closest('label')!;
    select.id = 'duration-select';
    await settle();
    expect(label.htmlFor).toBe('duration-select');
  });

  it('lets a form that submits on change read the choice of a bound select', async () => {
    render(SelectNativeHarness, { value: '30' });
    await settle();
    const select = nativeSelect();
    const form = document.querySelector<HTMLFormElement>('[data-testid="form"]')!;
    const seen: string[][] = [];
    form.addEventListener('change', () => seen.push(submitted()));
    select.value = '60';
    await fireEvent.change(select);
    expect(seen).toEqual([['60']]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(select.value).toBe('60');
  });

  it('keeps the live choice when the default option is rendered again', async () => {
    render(SelectNativeOwnOptionsHarness, { value: 'apple' });
    await settle();
    const select = nativeSelect();
    select.value = 'pear';
    await fireEvent.change(select);
    // A bound select settles on the app's value once the change event ends.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    // The app drops and re-renders the default option (a filter or a reload).
    const apple = select.querySelector<HTMLOptionElement>('option[value="apple"]')!;
    apple.remove();
    await settle();
    // An option Select does not list leads, and the default comes back last.
    const lead = document.createElement('option');
    lead.value = 'banana';
    lead.textContent = 'Banana';
    select.insertBefore(lead, select.firstChild);
    await settle();
    const again = document.createElement('option');
    again.value = 'apple';
    again.textContent = 'Apple';
    select.append(again);
    await settle();
    expect(select.value).toBe('pear');
    const form = document.querySelector<HTMLFormElement>('[data-testid="form"]')!;
    expect(new FormData(form).getAll('fruit')).toEqual(['pear']);
  });

  it('shows the value Select holds after a form reset of a bound select', async () => {
    const onValueChange = vi.fn();
    render(SelectNativeHarness, { value: '30', onValueChange });
    await settle();
    const select = nativeSelect();
    select.value = '15';
    await fireEvent.change(select);
    await settle();
    document.querySelector<HTMLFormElement>('[data-testid="form"]')!.reset();
    await settle();
    // A bound select's reset clears the value (Select reports null), and the
    // element shows and submits the same thing.
    expect(onValueChange).toHaveBeenLastCalledWith(null);
    expect(select.value).toBe('');
    expect(submitted()).toEqual(['']);
  });

  it('keeps app-supplied options in step with the root value', async () => {
    const view = render(SelectNativeOwnOptionsHarness, { value: 'pear' });
    await settle();
    expect(nativeSelect().value).toBe('pear');
    await view.rerender({ value: 'apple' });
    await settle();
    expect(nativeSelect().value).toBe('apple');
  });

  it('renders an item whose value serializes to an empty string once', async () => {
    render(SelectNativeOwnOptionsHarness, { emptyItem: true, value: 'apple' });
    await settle();
    const select = nativeSelect();
    expect([...select.options].map((option) => option.textContent)).toEqual(['', 'None', 'Apple']);
    expect(select.value).toBe('apple');
    select.selectedIndex = 1;
    await fireEvent.change(select);
    await settle();
    expect(select.selectedOptions[0]?.textContent).toBe('None');
  });

  it('puts app-supplied options added after mount on the selection', async () => {
    const view = render(SelectNativeOwnOptionsHarness, { value: 'pear', showOptions: false });
    await settle();
    await view.rerender({ showOptions: true });
    await settle();
    expect(nativeSelect().value).toBe('pear');
  });

  it('shows no option when nothing is chosen and the app renders no empty option', async () => {
    render(SelectNativeOwnOptionsHarness, { value: null, nullable: true });
    await settle();
    expect(nativeSelect().selectedIndex).toBe(-1);
    const form = document.querySelector<HTMLFormElement>('[data-testid="form"]')!;
    expect(new FormData(form).getAll('fruit')).toEqual([]);
  });

  it('follows an app-supplied option whose value changes to the chosen item', async () => {
    const view = render(SelectNativeOwnOptionsHarness, { value: 'pear', pearValue: 'c' });
    await settle();
    await view.rerender({ pearValue: 'pear' });
    await settle();
    expect(nativeSelect().value).toBe('pear');
  });
});
