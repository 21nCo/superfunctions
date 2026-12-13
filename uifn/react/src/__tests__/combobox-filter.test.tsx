import * as React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Combobox, ComboboxContent, ComboboxInput, ComboboxItem } from '../combobox';

afterEach(() => cleanup());

type Filter = (item: { value: string; label: string }, query: string) => boolean;

const fruit = [
  { value: 'apple', label: 'Apple' },
  { value: 'banana', label: 'Banana' },
  { value: 'pineapple', label: 'Pineapple' },
];

function Fruit({ filter }: { filter?: Filter }) {
  return (
    <Combobox items={fruit} defaultInputValue="app" defaultOpen nullable filter={filter}>
      <ComboboxInput aria-label="Fruit" />
      <ComboboxContent>
        {fruit.map((item) => (
          <ComboboxItem key={item.value} value={item.value} data-testid={item.value}>{item.label}</ComboboxItem>
        ))}
      </ComboboxContent>
    </Combobox>
  );
}

const hidden = () => fruit.filter((item) => screen.getByTestId(item.value).hidden).map((item) => item.value);

describe('React Combobox filter', () => {
  it('re-filters when only the filter prop changes or is removed', () => {
    const { rerender } = render(<Fruit filter={() => true} />);
    expect(hidden()).toEqual([]);
    rerender(<Fruit filter={(item, query) => item.value.startsWith(query)} />);
    expect(hidden()).toEqual(['banana', 'pineapple']);
    rerender(<Fruit />);
    expect(hidden()).toEqual(['banana']);
  });

  it('settles with an inline filter re-created on every render', () => {
    const { rerender } = render(<Fruit filter={(item, query) => item.value.startsWith(query)} />);
    for (let index = 0; index < 3; index += 1) rerender(<Fruit filter={(item, query) => item.value.startsWith(query)} />);
    expect(hidden()).toEqual(['banana', 'pineapple']);
  });
});
