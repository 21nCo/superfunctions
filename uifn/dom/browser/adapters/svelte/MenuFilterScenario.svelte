<script lang="ts">
  import { Menu } from '@uifn/svelte';

  const items = [{ id: 'copy' }, { id: 'paste' }];
  let events = $state<string[]>([]);
</script>

<Menu.Root {items} onItemSelect={(event: { value: string }) => events.push(`select ${event.value}`)}>
  <Menu.Trigger>Actions</Menu.Trigger>
  <Menu.Positioner>
    <Menu.Content aria-label="Actions">
      <input aria-label="Filter" />
      <Menu.Item value="copy">Copy</Menu.Item>
      <Menu.Item value="paste">Paste</Menu.Item>
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>
<output data-scenario-value>{events.join(', ')}</output>
