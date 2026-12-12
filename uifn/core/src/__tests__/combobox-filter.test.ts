import { describe, expect, it } from 'vitest';
import { createComboboxController, type ComboboxItem } from '../primitives';

const fruit = [
  { value: 'apple', label: 'Apple' },
  { value: 'banana', label: 'Banana' },
  { value: 'pineapple', label: 'Pineapple' },
];

describe('Combobox filter', () => {
  it('uses a caller filter that always matches', () => {
    const combobox = createComboboxController({ items: fruit.slice(0, 2), filter: () => true });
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
    });
    combobox.actions.setInputValue('app');
    expect(combobox.state.visibleItems).toEqual(['apple']);
    expect(seen[seen.length - 1]?.[1]).toBe('app');
    expect(seen.some(([item]) => item.value === 'pineapple' && item.label === 'Pineapple')).toBe(true);
    combobox.destroy();
  });

  it('keeps the default locale includes matcher when no filter is given', () => {
    const combobox = createComboboxController({ items: fruit });
    combobox.actions.setInputValue('APP');
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.actions.setInputValue('zz');
    expect(combobox.state.visibleItems).toEqual([]);
    expect(combobox.state.emptyStateShown).toBe(true);
    combobox.destroy();
  });

  it('shows every item for an empty query, with or without a filter', () => {
    const filtered = createComboboxController({ items: fruit, filter: () => false });
    const plain = createComboboxController({ items: fruit });
    for (const combobox of [filtered, plain]) {
      combobox.actions.setInputValue('ban');
      combobox.actions.setInputValue('');
      expect(combobox.state.visibleItems).toEqual(['apple', 'banana', 'pineapple']);
      combobox.destroy();
    }
  });

  it('applies a filter replaced or removed through update', () => {
    const combobox = createComboboxController({ items: fruit, filter: () => true });
    combobox.actions.setInputValue('app');
    expect(combobox.state.visibleItems).toEqual(['apple', 'banana', 'pineapple']);
    combobox.update({ filter: (item, query) => item.value.startsWith(query) });
    expect(combobox.state.visibleItems).toEqual(['apple']);
    combobox.update({ filter: undefined });
    expect(combobox.state.visibleItems).toEqual(['apple', 'pineapple']);
    combobox.destroy();
  });

  it('hides filtered-out items from the item part', () => {
    const combobox = createComboboxController({ items: fruit, filter: (item, query) => item.value === query });
    combobox.actions.setInputValue('banana');
    expect(combobox.parts.item.getProps('banana').hidden).toBeFalsy();
    expect(combobox.parts.item.getProps('apple').hidden).toBe(true);
    combobox.destroy();
  });
});
