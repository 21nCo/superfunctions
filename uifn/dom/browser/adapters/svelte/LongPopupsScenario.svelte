<script lang="ts">
  import { Combobox, Select } from '@uifn/svelte';
  import { LONG_POPUP_OPTIONS, LONG_POPUP_LIST_CSS } from '../long-popups';
</script>

<Select.Root items={LONG_POPUP_OPTIONS} defaultValue="option-1">
  <Select.Label>Long select</Select.Label>
  <Select.Trigger><Select.ValueText /></Select.Trigger>
  <Select.Content aria-label="Long select options" style={LONG_POPUP_LIST_CSS}>
    {#each LONG_POPUP_OPTIONS as option (option.value)}
      <Select.Item value={option.value}>{option.label}</Select.Item>
    {/each}
  </Select.Content>
</Select.Root>
<Combobox.Root items={LONG_POPUP_OPTIONS}>
  <Combobox.Label>Long combobox</Combobox.Label>
  <Combobox.Input />
  <Combobox.Trigger aria-label="Show long combobox options">▾</Combobox.Trigger>
  <Combobox.Content aria-label="Long combobox options" style={LONG_POPUP_LIST_CSS}>
    {#each LONG_POPUP_OPTIONS as option (option.value)}
      <Combobox.Item value={option.value}>{option.label}</Combobox.Item>
    {/each}
  </Combobox.Content>
</Combobox.Root>
