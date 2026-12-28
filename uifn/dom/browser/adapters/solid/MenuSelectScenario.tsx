import { createSignal } from 'solid-js';
import { Menu } from '@uifn/solid';
import { MENU_SELECT_ITEMS } from '../menu-select';

export function MenuSelectScenario() {
  const [count, setCount] = createSignal(0);
  return (
    <>
      <Menu.Root items={MENU_SELECT_ITEMS}>
        <Menu.Trigger>Actions</Menu.Trigger>
        <Menu.Positioner>
          <Menu.Content aria-label="Actions">
            <Menu.Item value="add" onSelect={() => setCount((current) => current + 1)}>Add one</Menu.Item>
            <Menu.Item value="other">Other</Menu.Item>
          </Menu.Content>
        </Menu.Positioner>
      </Menu.Root>
      <output data-scenario-value>{count()}</output>
    </>
  );
}
