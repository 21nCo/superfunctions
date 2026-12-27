<script lang="ts">
  import { Menu } from '@uifn/svelte';
  import { MENU_SELECT_ITEMS } from '../menu-select';

  let count = $state(0);
</script>

<Menu.Root items={MENU_SELECT_ITEMS}>
  <Menu.Trigger>Actions</Menu.Trigger>
  <Menu.Positioner>
    <Menu.Content aria-label="Actions">
      <Menu.Item value="add" onSelect={() => { count += 1; }}>Add one</Menu.Item>
      <Menu.Item value="other">Other</Menu.Item>
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>
<output data-scenario-value>{count}</output>
