import React from 'react';
import { Combobox, Dialog, Menu, Popover, Select, Tooltip } from '@uifn/react';
import { PORTAL_ITEMS, type PortalScenarioOptions } from '../portal-containers';

const style = { color: 'var(--app-accent)' };

export function PortalContainersScenario({ container, environment }: PortalScenarioOptions) {
  return (
    <>
      <Menu environment={environment}>
        <Menu.Trigger>Open menu</Menu.Trigger>
        <Menu.Content container={container} data-portaled="menu" style={style}><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
      </Menu>
      <Popover environment={environment}>
        <Popover.Trigger>Open popover</Popover.Trigger>
        <Popover.Content container={container} data-portaled="popover" aria-label="Popover" style={style}>Popover text</Popover.Content>
      </Popover>
      <Tooltip environment={environment}>
        <Tooltip.Trigger>Open tooltip</Tooltip.Trigger>
        <Tooltip.Content container={container} data-portaled="tooltip" style={style}>Tooltip text</Tooltip.Content>
      </Tooltip>
      <Select items={PORTAL_ITEMS} environment={environment}>
        <Select.Trigger>Open select</Select.Trigger>
        <Select.Content container={container} data-portaled="select" aria-label="Options" style={style}>
          <Select.Item value="alpha">Alpha</Select.Item>
        </Select.Content>
      </Select>
      <Combobox items={PORTAL_ITEMS} environment={environment}>
        <Combobox.Input aria-label="Combobox" />
        <Combobox.Trigger>Open combobox</Combobox.Trigger>
        <Combobox.Content container={container} data-portaled="combobox" aria-label="Combobox options" style={style}>
          <Combobox.Item value="alpha">Alpha</Combobox.Item>
        </Combobox.Content>
      </Combobox>
      <Dialog environment={environment}>
        <Dialog.Trigger>Open dialog</Dialog.Trigger>
        <Dialog.Portal container={container} data-portaled="dialog">
          <Dialog.Content aria-label="Dialog" style={style}><Dialog.Close>Close dialog</Dialog.Close></Dialog.Content>
        </Dialog.Portal>
      </Dialog>
    </>
  );
}
