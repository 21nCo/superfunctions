import * as React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Combobox, RadioGroup, Select } from '../index';

afterEach(() => cleanup());

describe.each([
  ['Select', Select],
  ['Combobox', Combobox],
  ['RadioGroup', RadioGroup],
] as const)('React %s with new items', (_name, Control) => {
  const mount = (nullable: boolean) => {
    const reported = vi.fn();
    let change!: (next: { items: string[]; value?: string }) => void;
    let current: string | null = null;
    function App() {
      const [items, setItems] = React.useState(['berlin', 'munich']);
      const [value, setValue] = React.useState<string | null>('berlin');
      current = value;
      change = (next) => {
        setItems(next.items);
        if (next.value !== undefined) setValue(next.value);
      };
      return (
        <Control
          items={items}
          value={value}
          nullable={nullable}
          onValueChange={(next: unknown) => {
            reported(next);
            setValue(next as string | null);
          }}
        />
      );
    }
    render(<App />);
    return { reported, value: () => current, change: (next: { items: string[]; value?: string }) => act(async () => change(next)) };
  };

  it.each([true, false])('keeps the value set together with them (nullable: %s)', async (nullable) => {
    const { reported, value, change } = mount(nullable);
    await change({ items: ['paris', 'lyon'], value: 'lyon' });
    expect(value()).toBe('lyon');
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    { nullable: true, repaired: null },
    { nullable: false, repaired: 'paris' },
  ])('repairs a missing choice when no value is set (nullable: $nullable)', async ({ nullable, repaired }) => {
    const { reported, value, change } = mount(nullable);
    await change({ items: ['paris', 'lyon'] });
    expect(value()).toBe(repaired);
    expect(reported.mock.calls).toEqual([[repaired]]);
  });
});
