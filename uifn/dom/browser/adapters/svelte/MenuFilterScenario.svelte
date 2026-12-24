<script lang="ts">
  import { Menu } from '@uifn/svelte';

  const items = [
    { id: 'copy' }, { id: 'paste' }, { id: 'locked', disabled: true },
    { id: 'more', disabled: true }, { id: 'extra', parentId: 'more' },
  ];
  let events = $state<string[]>([]);
</script>

<Menu.Root {items} onItemSelect={(event: { value: string }) => events.push(`select ${event.value}`)}>
  <Menu.Trigger>Actions</Menu.Trigger>
  <Menu.Positioner>
    <Menu.Content aria-label="Actions">
      <input aria-label="Filter" />
      <Menu.Item value="copy">Copy</Menu.Item>
      <Menu.Item value="paste">Paste</Menu.Item>
      <Menu.Item value="locked">Locked</Menu.Item>
      <Menu.SubmenuTrigger value="more">More</Menu.SubmenuTrigger>
      <Menu.SubmenuContent value="more"><Menu.Item value="extra">Extra</Menu.Item></Menu.SubmenuContent>
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>
<output data-scenario-value>{events.join(', ')}</output>
