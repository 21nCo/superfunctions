import { createSignal, For, Show } from 'solid-js';
import { Combobox, Dialog, Select } from '@uifn/solid';
import { LONG_POPUP_OPTIONS, LONG_POPUP_SOLID_STYLE } from '../long-popups';

export function ModalBackgroundScenario() {
  const { container, environment, popup, kind } = window.__UIFN_MODAL__;
  const [ready, setReady] = createSignal(false);
  return (
    <Dialog.Root environment={environment} outsideInteractionBehavior="ignore">
      <Dialog.Trigger>Open dialog</Dialog.Trigger>
      <Dialog.Portal container={container}>
        <Dialog.Content aria-label="Choices">
          <button type="button" onClick={() => setReady(true)}>Load choices</button>
          <Show when={ready()}>
            {kind === 'select' ? (
              <Select.Root items={LONG_POPUP_OPTIONS} defaultValue="option-1">
                <Select.Label>Choice</Select.Label>
                <Select.Trigger><Select.ValueText /></Select.Trigger>
                <Select.Content container={popup} style={LONG_POPUP_SOLID_STYLE}>
                  <For each={LONG_POPUP_OPTIONS}>{(item) => <Select.Item value={item.value}>{item.label}</Select.Item>}</For>
                </Select.Content>
              </Select.Root>
            ) : (
              <Combobox.Root items={LONG_POPUP_OPTIONS}>
                <Combobox.Label>Choice</Combobox.Label>
                <Combobox.Input />
                {kind === 'trigger' && <Combobox.Trigger>Show choices</Combobox.Trigger>}
                <Combobox.Content container={popup} style={LONG_POPUP_SOLID_STYLE}>
                  <For each={LONG_POPUP_OPTIONS}>{(item) => <Combobox.Item value={item.value}>{item.label}</Combobox.Item>}</For>
                </Combobox.Content>
              </Combobox.Root>
            )}
          </Show>
          <Dialog.Close>Close dialog</Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
