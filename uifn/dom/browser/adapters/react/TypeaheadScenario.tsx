import React from 'react';
import { Listbox, Select } from '@uifn/react';
import { TYPEAHEAD_FRUITS } from '../typeahead';

export function TypeaheadScenario() {
  const [value, setValue] = React.useState('apple');
  return (
    <>
      <Select items={TYPEAHEAD_FRUITS} value={value} onValueChange={(next) => setValue(String(next))}>
        <Select.Label>Fruit select</Select.Label>
        <Select.Trigger><Select.ValueText /></Select.Trigger>
        <Select.Content aria-label="Fruit select options">
          {TYPEAHEAD_FRUITS.map((fruit) => (
            <Select.Item key={fruit.value} value={fruit.value}>{fruit.label}</Select.Item>
          ))}
        </Select.Content>
      </Select>
      <Listbox items={TYPEAHEAD_FRUITS} defaultValue="apple">
        <Listbox.Content aria-label="Fruit listbox">
          {TYPEAHEAD_FRUITS.map((fruit) => (
            <Listbox.Item key={fruit.value} value={fruit.value}>{fruit.label}</Listbox.Item>
          ))}
        </Listbox.Content>
      </Listbox>
      <output data-scenario-value>{value}</output>
    </>
  );
}
