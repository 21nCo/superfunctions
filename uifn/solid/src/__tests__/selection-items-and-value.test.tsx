import { batch, createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Combobox, RadioGroup, Select } from '../index.js';

let dispose = () => {};
afterEach(() => {
  dispose();
  document.body.replaceChildren();
});

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
};

describe.each([
  ['Select', Select],
  ['Combobox', Combobox],
  ['RadioGroup', RadioGroup],
] as const)('Solid %s with new items', (_name, Control) => {
  const mount = async (nullable: boolean) => {
    const reported = vi.fn();
    const [items, setItems] = createSignal(['berlin', 'munich']);
    const [value, setValue] = createSignal<string | null>('berlin');
    const onValueChange = (next: unknown) => {
      reported(next);
      setValue(next as string | null);
    };
    dispose = render(() => <Control items={items()} value={value()} nullable={nullable} onValueChange={onValueChange} />, document.body);
    await settle();
    return { reported, value, setItems, setValue };
  };

  it.each([true, false])('keeps the value set together with them (nullable: %s)', async (nullable) => {
    const { reported, value, setItems, setValue } = await mount(nullable);
    batch(() => {
      setItems(['paris', 'lyon']);
      setValue('lyon');
    });
    await settle();
    expect(value()).toBe('lyon');
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    { nullable: true, repaired: null },
    { nullable: false, repaired: 'paris' },
  ])('repairs a missing choice when no value is set (nullable: $nullable)', async ({ nullable, repaired }) => {
    const { reported, value, setItems } = await mount(nullable);
    setItems(['paris', 'lyon']);
    await settle();
    expect(value()).toBe(repaired);
    expect(reported.mock.calls).toEqual([[repaired]]);
  });
});
