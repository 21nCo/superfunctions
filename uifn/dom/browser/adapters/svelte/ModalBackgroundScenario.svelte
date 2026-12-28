<script lang="ts">
  import { Combobox, Dialog, Select } from '@uifn/svelte';
  import { LONG_POPUP_OPTIONS, LONG_POPUP_LIST_CSS } from '../long-popups';

  const { container, environment, popup, kind } = window.__UIFN_MODAL__;
  let ready = $state(false);
</script>

<Dialog.Root {environment} outsideInteractionBehavior="ignore">
  <Dialog.Trigger>Open dialog</Dialog.Trigger>
  <Dialog.Portal {container}>
    <Dialog.Content aria-label="Choices">
      <button type="button" onclick={() => { ready = true; }}>Load choices</button>
      {#if ready}
        {#if kind === 'select'}
          <Select.Root items={LONG_POPUP_OPTIONS} defaultValue="option-1">
            <Select.Label>Choice</Select.Label>
            <Select.Trigger><Select.ValueText /></Select.Trigger>
            <Select.Content container={popup} style={LONG_POPUP_LIST_CSS}>
              {#each LONG_POPUP_OPTIONS as item (item.value)}
                <Select.Item value={item.value}>{item.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        {:else}
          <Combobox.Root items={LONG_POPUP_OPTIONS}>
            <Combobox.Label>Choice</Combobox.Label>
            <Combobox.Input />
            {#if kind === 'trigger'}<Combobox.Trigger>Show choices</Combobox.Trigger>{/if}
            <Combobox.Content container={popup} style={LONG_POPUP_LIST_CSS}>
              {#each LONG_POPUP_OPTIONS as item (item.value)}
                <Combobox.Item value={item.value}>{item.label}</Combobox.Item>
              {/each}
            </Combobox.Content>
          </Combobox.Root>
        {/if}
      {/if}
      <Dialog.Close>Close dialog</Dialog.Close>
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
