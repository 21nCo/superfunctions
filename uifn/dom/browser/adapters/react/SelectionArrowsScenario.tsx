import React from 'react';
import { Listbox, RadioGroup } from '@uifn/react';
import { ARROW_CHOICES, ARROW_FRUITS } from '../selection-arrows';

const choices = ARROW_CHOICES.map((choice) => (
  <RadioGroup.Item key={choice.value} value={choice.value}>
    <RadioGroup.ItemControl value={choice.value} aria-label={choice.label} disabled={choice.nativeDisabled} />
  </RadioGroup.Item>
));

export function SelectionArrowsScenario() {
  const [value, setValue] = React.useState('small');
  const [reports, setReports] = React.useState<string[]>([]);
  return (
    <>
      <Listbox items={ARROW_FRUITS} defaultValue="apple">
        <Listbox.Content aria-label="Fruit">
          {ARROW_FRUITS.map((fruit) => <Listbox.Item key={fruit.value} value={fruit.value}>{fruit.label}</Listbox.Item>)}
        </Listbox.Content>
      </Listbox>
      <section aria-label="Size">
        <RadioGroup
          items={ARROW_CHOICES}
          defaultValue="small"
          onValueChange={(next) => setReports((earlier) => [...earlier, String(next)])}
        >
          {choices}
        </RadioGroup>
      </section>
      <section aria-label="Controlled size">
        <RadioGroup items={ARROW_CHOICES} value={value} onValueChange={(next) => setValue(String(next))}>{choices}</RadioGroup>
      </section>
      <output data-scenario-value>{value}</output>
      <output data-scenario-reports>{reports.join(' ')}</output>
    </>
  );
}
