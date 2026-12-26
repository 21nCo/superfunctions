import { createSignal, For } from 'solid-js';
import { Listbox, RadioGroup } from '@uifn/solid';
import { ARROW_CHOICES, ARROW_FRUITS } from '../selection-arrows';

export function SelectionArrowsScenario() {
  const [value, setValue] = createSignal('small');
  const [reports, setReports] = createSignal<string[]>([]);
  const report = (next: unknown) => {
    setValue(String(next));
    setReports((earlier) => [...earlier, String(next)]);
  };
  return (
    <>
      <Listbox.Root items={ARROW_FRUITS} defaultValue="apple">
        <Listbox.Content aria-label="Fruit">
          <For each={ARROW_FRUITS}>{(fruit) => <Listbox.Item value={fruit.value}>{fruit.label}</Listbox.Item>}</For>
        </Listbox.Content>
      </Listbox.Root>
      <RadioGroup.Root items={ARROW_CHOICES} value={value()} onValueChange={report}>
        <For each={ARROW_CHOICES}>
          {(choice) => (
            <RadioGroup.Item value={choice.value}>
              <RadioGroup.ItemControl value={choice.value} aria-label={choice.label} />
            </RadioGroup.Item>
          )}
        </For>
      </RadioGroup.Root>
      <output data-scenario-value>{value()}</output>
      <output data-scenario-reports>{reports().join(' ')}</output>
    </>
  );
}
