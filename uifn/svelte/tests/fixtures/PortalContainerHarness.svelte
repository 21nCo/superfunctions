<script lang="ts">
  import type { UIFnEnvironment } from '@uifn/core/environment';
  import type { UIFnPortalTarget } from '@uifn/dom';
  import { Dialog, Menu, Popover, Select, Tooltip } from '../../lib/index.js';

  interface Props {
    primitive: string;
    container?: UIFnPortalTarget;
    environment?: UIFnEnvironment;
    triggerTitle?: string;
  }

  let { primitive, container, environment, triggerTitle }: Props = $props();
</script>

{#if primitive === 'Menu'}
  <Menu.Root defaultOpen {environment}>
    <Menu.Trigger data-testid="trigger" title={triggerTitle}>Open</Menu.Trigger>
    <Menu.Content {container} data-testid="portaled"><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
  </Menu.Root>
{:else if primitive === 'Popover'}
  <Popover.Root defaultOpen {environment}>
    <Popover.Trigger data-testid="trigger" title={triggerTitle}>Open</Popover.Trigger>
    <Popover.Content {container} aria-label="Popover" data-testid="portaled">Popover text</Popover.Content>
  </Popover.Root>
{:else if primitive === 'Tooltip'}
  <Tooltip.Root defaultOpen {environment}>
    <Tooltip.Trigger data-testid="trigger" title={triggerTitle}>Open</Tooltip.Trigger>
    <Tooltip.Content {container} data-testid="portaled">Tooltip text</Tooltip.Content>
  </Tooltip.Root>
{:else if primitive === 'Select'}
  <Select.Root defaultOpen items={[{ value: 'alpha', label: 'Alpha' }]} {environment}>
    <Select.Trigger data-testid="trigger" title={triggerTitle}>Open</Select.Trigger>
    <Select.Positioner {container} data-testid="portaled">
      <Select.Content><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
    </Select.Positioner>
  </Select.Root>
{:else}
  <Dialog.Root defaultOpen {environment}>
    <Dialog.Trigger data-testid="trigger" title={triggerTitle}>Open</Dialog.Trigger>
    <Dialog.Portal {container} data-testid="portaled">
      <Dialog.Content aria-label="Dialog">Dialog text <Dialog.Close>Close</Dialog.Close></Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
{/if}
