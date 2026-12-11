import React from 'react';
import { Combobox, Select } from '@uifn/react';
import { LONG_POPUP_OPTIONS, LONG_POPUP_REACT_STYLE } from '../long-popups';

export function LongPopupsScenario() {
  return (
    <>
      <Select items={LONG_POPUP_OPTIONS} defaultValue="option-1">
        <Select.Label>Long select</Select.Label>
        <Select.Trigger><Select.ValueText /></Select.Trigger>
        <Select.Content aria-label="Long select options" style={LONG_POPUP_REACT_STYLE}>
          {LONG_POPUP_OPTIONS.map((option) => (
            <Select.Item key={option.value} value={option.value}>{option.label}</Select.Item>
          ))}
        </Select.Content>
      </Select>
      <Combobox items={LONG_POPUP_OPTIONS}>
        <Combobox.Label>Long combobox</Combobox.Label>
        <Combobox.Input />
        <Combobox.Trigger aria-label="Show long combobox options">▾</Combobox.Trigger>
        <Combobox.Content aria-label="Long combobox options" style={LONG_POPUP_REACT_STYLE}>
          {LONG_POPUP_OPTIONS.map((option) => (
            <Combobox.Item key={option.value} value={option.value}>{option.label}</Combobox.Item>
          ))}
        </Combobox.Content>
      </Combobox>
    </>
  );
}
