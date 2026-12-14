import * as React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('React Combobox IME keys', () => {
  it('leaves the Enter that confirms a WebKit composition (key code 229) to the IME', () => {
    const onValueChange = vi.fn();
    render(
      <Combobox items={fruit} defaultInputValue="app" defaultOpen onValueChange={onValueChange}>
        <ComboboxInput aria-label="Fruit" />
        <ComboboxContent>
          {fruit.map((item) => <ComboboxItem key={item.value} value={item.value}>{item.label}</ComboboxItem>)}
        </ComboboxContent>
      </Combobox>,
    );
    const input = screen.getByRole('combobox', { name: 'Fruit' });
    // fireEvent returns false when a handler cancelled the event; the IME's Enter is left uncancelled.
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });
});
