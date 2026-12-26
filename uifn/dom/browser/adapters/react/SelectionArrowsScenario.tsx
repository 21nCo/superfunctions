import React from 'react';
import { Listbox, RadioGroup } from '@uifn/react';
import { ARROW_CHOICES, ARROW_FRUITS } from '../selection-arrows';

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
      <RadioGroup
        items={ARROW_CHOICES}
        value={value}
        onValueChange={(next) => {
          setValue(String(next));
          setReports((earlier) => [...earlier, String(next)]);
        }}
      >
        {ARROW_CHOICES.map((choice) => (
          <RadioGroup.Item key={choice.value} value={choice.value}>
            <RadioGroup.ItemControl value={choice.value} aria-label={choice.label} />
          </RadioGroup.Item>
        ))}
      </RadioGroup>
      <output data-scenario-value>{value}</output>
      <output data-scenario-reports>{reports.join(' ')}</output>
    </>
  );
}
