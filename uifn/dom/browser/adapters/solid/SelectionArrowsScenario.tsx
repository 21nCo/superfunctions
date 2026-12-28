import { createSignal, For } from 'solid-js';
import { Listbox, RadioGroup } from '@uifn/solid';
import { ARROW_CHOICES, ARROW_FRUITS } from '../selection-arrows';

function Choices(props: { choices?: typeof ARROW_CHOICES }) {
  return (
    <For each={props.choices ?? ARROW_CHOICES}>
      {(choice) => (
        <RadioGroup.Item value={choice.value}>
          <RadioGroup.ItemControl value={choice.value} aria-label={choice.label} disabled={choice.nativeDisabled} />
        </RadioGroup.Item>
      )}
    </For>
  );
}

export function SelectionArrowsScenario() {
  const [value, setValue] = createSignal('small');
  const [refreshed, setRefreshed] = createSignal({ choices: ARROW_CHOICES, value: 'small' });
  // Solid passes on only inputs whose content changed, so every answer also brings a new stock count.
  let stock = 0;
  const refresh = (next: string) => {
    stock += 1;
    setRefreshed({ choices: ARROW_CHOICES.map((choice) => ({ ...choice, stock })), value: next });
  };
  const [reports, setReports] = createSignal<string[]>([]);
  return (
    <>
      <Listbox.Root items={ARROW_FRUITS} defaultValue="apple">
        <Listbox.Content aria-label="Fruit">
          <For each={ARROW_FRUITS}>{(fruit) => <Listbox.Item value={fruit.value}>{fruit.label}</Listbox.Item>}</For>
        </Listbox.Content>
      </Listbox.Root>
      <section aria-label="Size">
        <RadioGroup.Root
          items={ARROW_CHOICES}
          defaultValue="small"
          onValueChange={(next) => setReports((earlier) => [...earlier, String(next)])}
        >
          <Choices />
        </RadioGroup.Root>
      </section>
      <section aria-label="Controlled size">
        <RadioGroup.Root items={ARROW_CHOICES} value={value()} onValueChange={(next) => setTimeout(() => setValue(String(next)), 50)}>
          <Choices />
        </RadioGroup.Root>
      </section>
      <section aria-label="Refreshed size">
        <RadioGroup.Root
          items={refreshed().choices}
          value={refreshed().value}
          onValueChange={(next) => setTimeout(() => refresh(String(next)), 50)}
        >
          <Choices choices={refreshed().choices} />
        </RadioGroup.Root>
      </section>
      <output data-scenario-value>{value()}</output>
      <output data-scenario-reports>{reports().join(' ')}</output>
    </>
  );
}
