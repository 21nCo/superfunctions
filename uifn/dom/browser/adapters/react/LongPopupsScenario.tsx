import React from 'react';
import { Combobox, Select } from '@uifn/react';
import { LONG_POPUP_OPTIONS, LONG_POPUP_REACT_STYLE } from '../long-popups';

declare global {
  interface Window {
    __uifnControlledCloseRequests?: number;
  }
}

// Counts the close requests a controlled Combobox receives, so one Escape is seen to ask once.
function ControlledCombobox() {
  const [open, setOpen] = React.useState(false);
  return (
    <Combobox
      items={LONG_POPUP_OPTIONS}
      open={open}
      onOpenChange={(next) => {
        if (!next) window.__uifnControlledCloseRequests = (window.__uifnControlledCloseRequests ?? 0) + 1;
        setOpen(next);
      }}
    >
      <Combobox.Label>Controlled combobox</Combobox.Label>
      <Combobox.Input />
      <Combobox.Content aria-label="Controlled combobox options" style={LONG_POPUP_REACT_STYLE}>
        {LONG_POPUP_OPTIONS.map((option) => (
          <Combobox.Item key={option.value} value={option.value}>{option.label}</Combobox.Item>
        ))}
      </Combobox.Content>
    </Combobox>
  );
}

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
        <Combobox.Content aria-label="Long combobox options" style={LONG_POPUP_REACT_STYLE}>
          {LONG_POPUP_OPTIONS.map((option) => (
            <Combobox.Item key={option.value} value={option.value}>{option.label}</Combobox.Item>
          ))}
        </Combobox.Content>
      </Combobox>
      <ControlledCombobox />
    </>
  );
}
