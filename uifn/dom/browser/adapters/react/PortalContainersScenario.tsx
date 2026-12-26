import React from 'react';
import { Combobox, Dialog, Menu, Popover, Select, Tooltip } from '@uifn/react';
import { PORTAL_ITEMS, type PortalScenarioOptions } from '../portal-containers';

const style = { color: 'var(--app-accent)' };

export function PortalContainersScenario({ container, environment, marker, nestedPopups, popupContainer }: PortalScenarioOptions) {
  return (
    <>
      <Menu environment={environment}>
        <Menu.Trigger>Open menu</Menu.Trigger>
        <Menu.Content container={container} data-portaled="menu" {...marker} style={style}><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
      </Menu>
      <Popover environment={environment}>
        <Popover.Trigger>Open popover</Popover.Trigger>
        <Popover.Content container={container} data-portaled="popover" {...marker} aria-label="Popover" style={style}>Popover text</Popover.Content>
      </Popover>
      <Tooltip environment={environment}>
        <Tooltip.Trigger>Open tooltip</Tooltip.Trigger>
        <Tooltip.Content container={container} data-portaled="tooltip" {...marker} style={style}>Tooltip text</Tooltip.Content>
      </Tooltip>
      <Select items={PORTAL_ITEMS} environment={environment}>
        <Select.Trigger>Open select</Select.Trigger>
        <Select.Content container={container} data-portaled="select" {...marker} aria-label="Options" style={style}>
          <Select.Item value="alpha">Alpha</Select.Item>
        </Select.Content>
      </Select>
      <Combobox items={PORTAL_ITEMS} environment={environment}>
        <Combobox.Input aria-label="Combobox" />
        <Combobox.Trigger>Open combobox</Combobox.Trigger>
        <Combobox.Content container={container} data-portaled="combobox" {...marker} aria-label="Combobox options" style={style}>
          <Combobox.Item value="alpha">Alpha</Combobox.Item>
        </Combobox.Content>
      </Combobox>
      <Dialog environment={environment}>
        <Dialog.Trigger>Open dialog</Dialog.Trigger>
        <Dialog.Portal container={container} data-portaled="dialog" {...marker}>
          <Dialog.Content aria-label="Dialog" style={style}>
            <Dialog.Close>Close dialog</Dialog.Close>
              {nestedPopups && <>
                <Select items={PORTAL_ITEMS} environment={environment}>
                  <Select.Trigger aria-label="Dialog select"><Select.ValueText /></Select.Trigger>
                  <Select.Positioner container={popupContainer} data-portaled="dialog-select">
                    <Select.Content aria-label="Dialog choices"><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
                  </Select.Positioner>
                </Select>
                <Menu items={[{ id: 'alpha' }]} environment={environment}>
                  <Menu.Trigger>Dialog menu</Menu.Trigger>
                  <Menu.Content container={popupContainer} data-portaled="dialog-menu"><Menu.Item value="alpha">Act</Menu.Item></Menu.Content>
                </Menu>
              </>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog>
    </>
  );
}
