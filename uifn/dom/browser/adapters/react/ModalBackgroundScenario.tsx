import React from 'react';
import { Combobox, Dialog, Select } from '@uifn/react';
import { LONG_POPUP_OPTIONS, LONG_POPUP_REACT_STYLE } from '../long-popups';

export function ModalBackgroundScenario() {
  const { container, environment, popup, kind } = window.__UIFN_MODAL__;
  const [ready, setReady] = React.useState(false);
  return (
    <Dialog environment={environment} outsideInteractionBehavior="ignore">
      <Dialog.Trigger>Open dialog</Dialog.Trigger>
      <Dialog.Portal container={container}>
        <Dialog.Content aria-label="Choices">
          <button type="button" onClick={() => setReady(true)}>Load choices</button>
          {ready && (kind === 'select' ? (
            <Select items={LONG_POPUP_OPTIONS} defaultValue="option-1">
              <Select.Label>Choice</Select.Label>
              <Select.Trigger><Select.ValueText /></Select.Trigger>
              <Select.Content container={popup} style={LONG_POPUP_REACT_STYLE}>
                {LONG_POPUP_OPTIONS.map(({ value, label }) => <Select.Item key={value} value={value}>{label}</Select.Item>)}
              </Select.Content>
            </Select>
          ) : (
            <Combobox items={LONG_POPUP_OPTIONS}>
              <Combobox.Label>Choice</Combobox.Label>
              <Combobox.Input />
              {kind === 'trigger' && <Combobox.Trigger>Show choices</Combobox.Trigger>}
              <Combobox.Content container={popup} style={LONG_POPUP_REACT_STYLE}>
                {LONG_POPUP_OPTIONS.map(({ value, label }) => <Combobox.Item key={value} value={value}>{label}</Combobox.Item>)}
              </Combobox.Content>
            </Combobox>
          ))}
          <Dialog.Close>Close dialog</Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog>
  );
}
