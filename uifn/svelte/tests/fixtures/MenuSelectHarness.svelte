<script lang="ts">
  import { ContextMenu, Menu, Menubar } from '../../lib/index.js';
  import {
    MENUBAR_SELECT_ITEMS,
    MENU_SELECT_ITEMS,
    type MenuSelectPrimitive,
    type MenuSelectView,
  } from '../../../parity/src/menu-select-cases.js';

  let { primitive, initial }: { primitive: MenuSelectPrimitive; initial: MenuSelectView } = $props();

  // svelte-ignore state_referenced_locally
  let view = $state.raw(initial);
  const Popup = $derived(primitive === 'Menu' ? Menu : ContextMenu);

  export function update(next: MenuSelectView): void {
    view = next;
  }
</script>

{#if primitive === 'Menubar'}
  <Menubar.Root {...view.root} items={MENUBAR_SELECT_ITEMS}>
    <Menubar.Menu value="file">
      <Menubar.Trigger value="file">File</Menubar.Trigger>
      <Menubar.Content value="file">
        <Menubar.Item value="copy" onSelect={view.onSelect.copy}>Copy</Menubar.Item>
        <Menubar.Item value="paste" onSelect={view.onSelect.paste}>Paste</Menubar.Item>
        <Menubar.Item value="locked" onSelect={view.onSelect.locked}>Locked</Menubar.Item>
        <Menubar.SubmenuTrigger value="share">Share</Menubar.SubmenuTrigger>
        <Menubar.SubmenuContent value="share">
          <Menubar.Item value="email" onSelect={view.onSelect.email}>Email</Menubar.Item>
        </Menubar.SubmenuContent>
      </Menubar.Content>
    </Menubar.Menu>
  </Menubar.Root>
{:else}
  <Popup.Root {...view.root} items={MENU_SELECT_ITEMS}>
    <Popup.Trigger>Actions</Popup.Trigger>
    <Popup.Content>
      <Popup.Item value="copy" onSelect={view.onSelect.copy}>Copy</Popup.Item>
      <Popup.Item value="paste" onSelect={view.onSelect.paste}>Paste</Popup.Item>
      <Popup.Item value="locked" onSelect={view.onSelect.locked}>Locked</Popup.Item>
      <Popup.SubmenuTrigger value="share">Share</Popup.SubmenuTrigger>
      <Popup.SubmenuContent value="share">
        <Popup.Item value="email" onSelect={view.onSelect.email}>Email</Popup.Item>
      </Popup.SubmenuContent>
    </Popup.Content>
  </Popup.Root>
{/if}
