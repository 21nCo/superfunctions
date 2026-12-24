import { createSignal, For } from 'solid-js';
import { Listbox, Select } from '@uifn/solid';
import { TYPEAHEAD_FRUITS } from '../typeahead';

export function TypeaheadScenario() {
  const [value, setValue] = createSignal('apple');
  return (
    <>
      <Select.Root items={TYPEAHEAD_FRUITS} value={value()} onValueChange={(next) => setValue(String(next))}>
        <Select.Label>Fruit select</Select.Label>
        <Select.Trigger><Select.ValueText /></Select.Trigger>
        <Select.Content aria-label="Fruit select options">
          <For each={TYPEAHEAD_FRUITS}>
            {(fruit) => <Select.Item value={fruit.value}>{fruit.label}</Select.Item>}
          </For>
        </Select.Content>
      </Select.Root>
      <Listbox.Root items={TYPEAHEAD_FRUITS} defaultValue="apple">
        <Listbox.Content aria-label="Fruit listbox">
          <For each={TYPEAHEAD_FRUITS}>
            {(fruit) => <Listbox.Item value={fruit.value}>{fruit.label}</Listbox.Item>}
          </For>
        </Listbox.Content>
      </Listbox.Root>
      <output data-scenario-value>{value()}</output>
    </>
  );
}
