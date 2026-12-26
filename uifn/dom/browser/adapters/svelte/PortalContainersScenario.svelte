<script lang="ts">
  import { Combobox, Dialog, Menu, Popover, Select, Tooltip } from '@uifn/svelte';
  import { PORTAL_CONTENT_CSS, PORTAL_ITEMS, type PortalScenarioOptions } from '../portal-containers';

  let { container, environment, marker, nestedPopups, popupContainer }: PortalScenarioOptions = $props();
</script>

<Menu.Root {environment}>
  <Menu.Trigger>Open menu</Menu.Trigger>
  <Menu.Content {container} data-portaled="menu" {...marker} style={PORTAL_CONTENT_CSS}><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
</Menu.Root>
<Popover.Root {environment}>
  <Popover.Trigger>Open popover</Popover.Trigger>
  <Popover.Content {container} data-portaled="popover" {...marker} aria-label="Popover" style={PORTAL_CONTENT_CSS}>Popover text</Popover.Content>
</Popover.Root>
<Tooltip.Root {environment}>
  <Tooltip.Trigger>Open tooltip</Tooltip.Trigger>
  <Tooltip.Content {container} data-portaled="tooltip" {...marker} style={PORTAL_CONTENT_CSS}>Tooltip text</Tooltip.Content>
</Tooltip.Root>
<Select.Root items={PORTAL_ITEMS} {environment}>
  <Select.Trigger>Open select</Select.Trigger>
  <Select.Content {container} data-portaled="select" {...marker} aria-label="Options" style={PORTAL_CONTENT_CSS}>
    <Select.Item value="alpha">Alpha</Select.Item>
  </Select.Content>
</Select.Root>
<Combobox.Root items={PORTAL_ITEMS} {environment}>
  <Combobox.Input aria-label="Combobox" />
  <Combobox.Trigger>Open combobox</Combobox.Trigger>
  <Combobox.Content {container} data-portaled="combobox" {...marker} aria-label="Combobox options" style={PORTAL_CONTENT_CSS}>
    <Combobox.Item value="alpha">Alpha</Combobox.Item>
  </Combobox.Content>
</Combobox.Root>
<Dialog.Root {environment}>
  <Dialog.Trigger>Open dialog</Dialog.Trigger>
  <Dialog.Portal {container} data-portaled="dialog" {...marker}>
    <Dialog.Content aria-label="Dialog" style={PORTAL_CONTENT_CSS}>
      <Dialog.Close>Close dialog</Dialog.Close>
        {#if nestedPopups}
          <Select.Root items={PORTAL_ITEMS} {environment}>
            <Select.Trigger aria-label="Dialog select"><Select.ValueText /></Select.Trigger>
            <Select.Positioner container={popupContainer} data-portaled="dialog-select">
              <Select.Content aria-label="Dialog choices"><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
            </Select.Positioner>
          </Select.Root>
          <Menu.Root items={[{ id: 'alpha' }]} {environment}>
            <Menu.Trigger>Dialog menu</Menu.Trigger>
            <Menu.Content container={popupContainer} data-portaled="dialog-menu"><Menu.Item value="alpha">Act</Menu.Item></Menu.Content>
          </Menu.Root>
        {/if}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
