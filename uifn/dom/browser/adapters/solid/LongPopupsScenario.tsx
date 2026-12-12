import { For } from 'solid-js';
import { Combobox, Select } from '@uifn/solid';
import { LONG_POPUP_OPTIONS, LONG_POPUP_SOLID_STYLE } from '../long-popups';

export function LongPopupsScenario() {
  return (
    <>
      <Select.Root items={LONG_POPUP_OPTIONS} defaultValue="option-1">
        <Select.Label>Long select</Select.Label>
        <Select.Trigger><Select.ValueText /></Select.Trigger>
        <Select.Content aria-label="Long select options" style={LONG_POPUP_SOLID_STYLE}>
          <For each={LONG_POPUP_OPTIONS}>
            {(option) => <Select.Item value={option.value}>{option.label}</Select.Item>}
          </For>
        </Select.Content>
      </Select.Root>
      <Combobox.Root items={LONG_POPUP_OPTIONS}>
        <Combobox.Label>Long combobox</Combobox.Label>
        <Combobox.Input />
        <Combobox.Trigger aria-label="Show long combobox options">▾</Combobox.Trigger>
        <Combobox.Content aria-label="Long combobox options" style={LONG_POPUP_SOLID_STYLE}>
          <For each={LONG_POPUP_OPTIONS}>
            {(option) => <Combobox.Item value={option.value}>{option.label}</Combobox.Item>}
          </For>
        </Combobox.Content>
      </Combobox.Root>
    </>
  );
}
