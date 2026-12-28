<script lang="ts">
  import { Menu, Tabs } from '../../lib/index.js';

  const actions = [
    { id: 'rename', textValue: 'Rename' },
    { id: 'delete', textValue: 'Delete' },
  ];
</script>

<div class="settings">
  <Tabs.Root items={['profile', 'billing']} defaultValue="profile">
    <Tabs.List aria-label="Settings">
      <Tabs.Trigger value="profile">Profile</Tabs.Trigger>
      <Tabs.Trigger value="billing">Billing</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="profile">Your profile</Tabs.Content>
    <Tabs.Content value="billing">Your invoices</Tabs.Content>
  </Tabs.Root>
</div>

<Menu.Root items={actions}>
  <Menu.Trigger>Actions</Menu.Trigger>
  <Menu.Positioner>
    <Menu.Content class="settings-menu">
      {#each actions as { id, textValue } (id)}
        <Menu.Item value={id}>{textValue}</Menu.Item>
      {/each}
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>

<style>
  .settings :global([data-scope='tabs'][data-part='trigger']) {
    all: unset;
    font: inherit;
    padding: 0.5rem 0.75rem;
    cursor: pointer;
  }

  .settings :global([data-scope='tabs'][data-part='trigger'][data-state='active']) {
    box-shadow: inset 0 -2px currentColor;
  }

  .settings :global([data-scope='tabs'][data-part='trigger']:focus-visible) {
    outline: 2px solid;
  }

  /* The menu moves to the end of the body when it opens, so it has its own class. */
  :global(.settings-menu [data-scope='menu'][data-part='item']) {
    padding: 0.375rem 0.75rem;
  }

  :global(.settings-menu [data-scope='menu'][data-part='item'][data-highlighted]) {
    background: #1d4ed8;
    color: #fff;
  }
</style>
