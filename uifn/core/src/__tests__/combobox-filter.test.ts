import { describe, expect, it, vi } from 'vitest';
import { createComboboxController, type ComboboxItem } from '../primitives';

const fruit = [
  { value: 'apple', label: 'Apple' },
  { value: 'banana', label: 'Banana' },
  { value: 'pineapple', label: 'Pineapple' },
];

describe('Combobox filter', () => {
  it('uses a caller filter that always matches', () => {
    const combobox = createComboboxController({ items: fruit.slice(0, 2), filter: () => true }, { scopeId: 'test-combobox' });
    combobox.actions.setInputValue('zz');
    expect(combobox.state.visibleItems).toEqual(['apple', 'banana']);
    expect(combobox.state.emptyStateShown).toBe(false);
    combobox.destroy();
  });

  it('uses a prefix-only caller filter instead of the default substring matcher', () => {
    const seen: Array<[ComboboxItem, string]> = [];
    const combobox = createComboboxController({
      items: fruit,
      filter: (item, query) => {
        seen.push([item, query]);
        return item.label.toLowerCase().startsWith(query.toLowerCase());
      },
    }, { scopeId: 'test-combobox' });
    combobox.actions.setInputValue('app');
    expect(combobox.state.visibleItems).toEqual(['apple']);
    expect(seen[seen.length - 1]?.[1]).toBe('app');
    expect(seen.some(([item]) => item.value === 'pineapple' && item.label === 'Pineapple')).toBe(true);
    combobox.destroy();
  });

  it('keeps the default locale includes matcher when no filter is given', () => {
    const combobox = createComboboxController({ items: fruit }, { scopeId: 'test-combobox' });
    combobox.actions.setInputValue('APP');
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.actions.setInputValue('zz');
    expect(combobox.state.visibleItems).toEqual([]);
    expect(combobox.state.emptyStateShown).toBe(true);
    combobox.destroy();
  });

  it('shows every item for an empty query, with or without a filter', () => {
    const filtered = createComboboxController({ items: fruit, filter: () => false }, { scopeId: 'test-combobox' });
    const plain = createComboboxController({ items: fruit }, { scopeId: 'test-combobox' });
    for (const combobox of [filtered, plain]) {
      combobox.actions.setInputValue('ban');
      combobox.actions.setInputValue('');
      expect(combobox.state.visibleItems).toEqual(['apple', 'banana', 'pineapple']);
      combobox.destroy();
    }
  });

  it('applies a filter replaced or removed through update', () => {
    const combobox = createComboboxController({ items: fruit, filter: () => true }, { scopeId: 'test-combobox' });
    combobox.actions.setInputValue('app');
    expect(combobox.state.visibleItems).toEqual(['apple', 'banana', 'pineapple']);
    combobox.update({ filter: (item, query) => item.value.startsWith(query) });
    expect(combobox.state.visibleItems).toEqual(['apple']);
    combobox.update({ filter: undefined });
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.destroy();
  });

  it('notifies subscribers when a filter update changes the visible items, and only then', () => {
    const combobox = createComboboxController({ items: fruit, defaultInputValue: 'app', filter: () => true }, { scopeId: 'test-combobox' });
    const listener = vi.fn();
    combobox.subscribe(listener, { emitInitial: false });
    combobox.update({ filter: (item, query) => item.value.startsWith(query) });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0].visibleItems).toEqual(['apple']);
    combobox.update({ filter: (item, query) => item.value.startsWith(query) });
    expect(listener).toHaveBeenCalledTimes(1);
    combobox.update({ filter: undefined });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.destroy();
  });

  it('installs a replacement filter before the items of the same update are filtered', () => {
    const known = new Set(fruit.map((item) => item.value));
    const combobox = createComboboxController({
      items: fruit,
      defaultInputValue: 'a',
      filter: (item) => {
        if (!known.has(item.value)) throw new Error(`old filter saw ${item.value}`);
        return true;
      },
    }, { scopeId: 'test-combobox' });
    combobox.update({ items: [{ value: 'avocado', label: 'Avocado' }, { value: 'kiwi', label: 'Kiwi' }], filter: (item, query) => item.value.startsWith(query) });
    expect(combobox.state.visibleItems).toEqual(['avocado']);
    combobox.destroy();
  });

  it('keeps update metadata serializable: functions named, toJSON honoured, undefined left out', () => {
    const combobox = createComboboxController({ items: fruit, defaultInputValue: 'app' }, { scopeId: 'test-combobox' });
    const metas: unknown[] = [];
    combobox.subscribe((_state, meta) => metas.push(meta?.requestedValue), { emitInitial: false });
    const placeholder = { toJSON: () => 'Pick a fruit' } as unknown as string;
    combobox.update({ filter: (item, query) => item.value.startsWith(query), placeholder });
    expect(metas.at(-1)).toEqual({ filter: '[function]', placeholder: 'Pick a fruit' });
    combobox.update({ filter: undefined });
    expect(metas.at(-1)).toEqual({});
    const projected = { placeholder: 'Choose', toJSON: () => ({ placeholder: 'projected' }) };
    combobox.update(projected as unknown as { placeholder: string });
    expect(metas.at(-1)).toEqual({ placeholder: 'projected' });
    const prefix = (item: { value: string }, query: string) => item.value.startsWith(query);
    const withFunction = { placeholder: 'Choose', internalNote: 'private', filter: prefix, toJSON: () => ({ placeholder: 'shown', filter: prefix }) };
    combobox.update(withFunction as unknown as { placeholder: string });
    expect(metas.at(-1)).toEqual({ placeholder: 'shown', filter: '[function]' });
    const keyed = { placeholder: 'Other', internalNote: 'private', filter: prefix, toJSON: (key?: string) => (key === undefined ? { filter: prefix } : { internalNote: 'private', filter: prefix }) };
    combobox.update(keyed as unknown as { placeholder: string });
    expect(metas.at(-1)).toEqual({ filter: '[function]' });
    combobox.destroy();
  });

  it('lets the last filter update win when a subscriber swaps the filter during a notification', () => {
    const combobox = createComboboxController({ items: fruit, defaultInputValue: 'app' }, { scopeId: 'test-combobox' });
    let swapped = false;
    combobox.subscribe(() => {
      if (swapped) return;
      swapped = true;
      combobox.update({ filter: (item, query) => item.value.startsWith(query) });
      combobox.update({ filter: undefined });
    }, { emitInitial: false });
    combobox.update({ placeholder: 'Pick a fruit' });
    expect(swapped).toBe(true);
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.destroy();
  });

  it('hides filtered-out items from the item part', () => {
    const combobox = createComboboxController({ items: fruit, filter: (item, query) => item.value === query }, { scopeId: 'test-combobox' });
    combobox.actions.setInputValue('banana');
    expect(combobox.parts.item.getProps('banana').hidden).toBeFalsy();
    expect(combobox.parts.item.getProps('apple').hidden).toBe(true);
    combobox.destroy();
  });
});
