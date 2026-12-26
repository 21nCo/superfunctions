import { Combobox, Dialog, Menu, Popover, Select, Tooltip } from '@uifn/solid';
import { PORTAL_ITEMS, type PortalScenarioOptions } from '../portal-containers';

const style = { color: 'var(--app-accent)' };

export function PortalContainersScenario(props: PortalScenarioOptions) {
  return (
    <>
      <Menu.Root environment={props.environment}>
        <Menu.Trigger>Open menu</Menu.Trigger>
        <Menu.Content container={props.container} data-portaled="menu" {...props.marker} style={style}><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
      </Menu.Root>
      <Popover.Root environment={props.environment}>
        <Popover.Trigger>Open popover</Popover.Trigger>
        <Popover.Content container={props.container} data-portaled="popover" {...props.marker} aria-label="Popover" style={style}>Popover text</Popover.Content>
      </Popover.Root>
      <Tooltip.Root environment={props.environment}>
        <Tooltip.Trigger>Open tooltip</Tooltip.Trigger>
        <Tooltip.Content container={props.container} data-portaled="tooltip" {...props.marker} style={style}>Tooltip text</Tooltip.Content>
      </Tooltip.Root>
      <Select.Root items={PORTAL_ITEMS} environment={props.environment}>
        <Select.Trigger>Open select</Select.Trigger>
        <Select.Content container={props.container} data-portaled="select" {...props.marker} aria-label="Options" style={style}>
          <Select.Item value="alpha">Alpha</Select.Item>
        </Select.Content>
      </Select.Root>
      <Combobox.Root items={PORTAL_ITEMS} environment={props.environment}>
        <Combobox.Input aria-label="Combobox" />
        <Combobox.Trigger>Open combobox</Combobox.Trigger>
        <Combobox.Content container={props.container} data-portaled="combobox" {...props.marker} aria-label="Combobox options" style={style}>
          <Combobox.Item value="alpha">Alpha</Combobox.Item>
        </Combobox.Content>
      </Combobox.Root>
      <Dialog.Root environment={props.environment}>
        <Dialog.Trigger>Open dialog</Dialog.Trigger>
        <Dialog.Portal container={props.container} data-portaled="dialog" {...props.marker}>
          <Dialog.Content aria-label="Dialog" style={style}>
            <Dialog.Close>Close dialog</Dialog.Close>
              {props.nestedPopups && <>
                <Select.Root items={PORTAL_ITEMS} environment={props.environment}>
                  <Select.Trigger aria-label="Dialog select"><Select.ValueText /></Select.Trigger>
                  <Select.Positioner container={props.popupContainer} data-portaled="dialog-select">
                    <Select.Content aria-label="Dialog choices"><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
                  </Select.Positioner>
                </Select.Root>
                <Menu.Root items={[{ id: 'alpha' }]} environment={props.environment}>
                  <Menu.Trigger>Dialog menu</Menu.Trigger>
                  <Menu.Content container={props.popupContainer} data-portaled="dialog-menu"><Menu.Item value="alpha">Act</Menu.Item></Menu.Content>
                </Menu.Root>
              </>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
