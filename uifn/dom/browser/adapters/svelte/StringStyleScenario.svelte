<script lang="ts">
  import { Select, Tabs } from '@uifn/svelte';

  let revision = $state(0);
  const options = [{ value: 'one', label: 'One' }, { value: 'two', label: 'Two' }, { value: 'three', label: 'Three' }];
</script>

<Tabs.Root items={['shorthand', 'overridden', 'ordered', 'reset', 'sides']} defaultValue="shorthand">
  <Tabs.List aria-label="String styles">
    <Tabs.Trigger value="shorthand" data-revision={revision} style="--gap: 8px; --other-gap: 20px; box-sizing: border-box; padding: var(--gap)">Shorthand</Tabs.Trigger>
    <Tabs.Trigger value="overridden" data-revision={revision} style="--gap: 8px; --other-gap: 20px; box-sizing: border-box; padding: var(--gap); padding-left: 3px">Overridden</Tabs.Trigger>
    <Tabs.Trigger value="ordered" data-revision={revision} style="box-sizing: border-box; min-height: 10px; padding-left: 8px; padding-inline-start: 20px; padding-right: 6px">Ordered</Tabs.Trigger>
    <Tabs.Trigger value="reset" data-revision={revision} style="all: unset; display: block; box-sizing: border-box">Reset</Tabs.Trigger>
    <Tabs.Trigger value="sides" data-revision={revision} style="box-sizing: border-box; position: relative; inset-inline-end: auto">Sides</Tabs.Trigger>
  </Tabs.List>
</Tabs.Root>
<button type="button" onclick={() => { revision += 1; }}>Update parts</button>
<Select.Root items={options} defaultValue="one">
  <Select.Label>Styled select</Select.Label>
  <Select.Trigger><Select.ValueText /></Select.Trigger>
  <Select.Content aria-label="Styled select options" style="--gap: 8px; box-sizing: border-box; inset-inline-end: auto; padding: var(--gap); padding-left: 3px">
    {#each options as option (option.value)}
      <Select.Item value={option.value}>{option.label}</Select.Item>
    {/each}
  </Select.Content>
</Select.Root>
