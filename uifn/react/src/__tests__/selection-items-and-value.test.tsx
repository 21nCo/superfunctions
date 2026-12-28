import * as React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Combobox, RadioGroup, Select } from '../index';

afterEach(() => cleanup());

it.each(['delayed remount', 'blur handler'] as const)('keeps focus outside the radio group after a %s', async (cause) => {
  const choices = ['Apple', 'Banana'];
  let show!: (visible: boolean) => void;
  function App() {
    const [visible, setVisible] = React.useState(true);
    const [touched, setTouched] = React.useState(false);
    show = setVisible;
    return (
      <RadioGroup.Root items={choices} defaultValue={choices[0]}>
        {visible && choices.map((value) => (
          <RadioGroup.Item value={value} key={`${value}-${touched}`}>
            <RadioGroup.ItemControl value={value} aria-label={value}
              onBlur={cause === 'blur handler' && value === 'Banana' ? () => setTouched(true) : undefined} />
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    );
  }

  const { getByRole } = render(<App />);
  const apple = getByRole('radio', { name: 'Apple' });
  apple.focus();
  fireEvent.keyDown(apple, { key: 'ArrowDown' });
  const original = getByRole('radio', { name: 'Banana' });
  expect(original).toHaveFocus();

  if (cause === 'delayed remount') {
    await act(async () => show(false));
    expect(document.body).toHaveFocus();
    await act(async () => show(true));
  } else {
    // Let React schedule its native blur update before the adapter's deferred focus check.
    const blurred = Promise.resolve().then(() => original.blur());
    await waitFor(async () => {
      await blurred;
      expect(original).not.toBeInTheDocument();
    });
  }

  expect(getByRole('radio', { name: 'Banana' })).not.toBe(original);
  expect(document.body).toHaveFocus();
});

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
