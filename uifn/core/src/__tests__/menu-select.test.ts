import { describe, expect, it, vi } from 'vitest';
import type { UIFnPartEvent, UIFnPartProps } from '../parts';
import {
  createContextMenuController,
  createMenuController,
  createMenubarController,
  type MenuItemSelectEvent,
  type MenuSelectProps,
} from '../primitives';

const items = [
  { id: 'copy' },
  { id: 'locked', disabled: true },
  { id: 'share' },
  { id: 'email', parentId: 'share' },
];

interface Harness {
  readonly controller: {
    readonly actions: {
      focusItem(id: string | null): void;
      openSubmenu(id: string): string | null;
      selectItem(id: string): boolean;
    };
    readonly parts: Record<'item' | 'submenuTrigger' | 'submenuContent', { getProps(value: string): UIFnPartProps }>;
    update(inputs: MenuSelectProps): void;
    destroy(): void;
  };
  isOpen(): boolean;
  content(): UIFnPartProps;
}

function popup(
  create: typeof createMenuController | typeof createContextMenuController,
): (props: MenuSelectProps) => Harness {
  return (props) => {
    const controller = create({ defaultOpen: true, items, ...props });
    return { controller, isOpen: () => controller.state.open, content: () => controller.parts.content.getProps() };
  };
}

const primitives: ReadonlyArray<readonly [string, (props: MenuSelectProps) => Harness]> = [
  ['Menu', popup(createMenuController)],
  ['ContextMenu', popup(createContextMenuController)],
  ['Menubar', (props) => {
    const controller = createMenubarController({
      defaultValue: 'file',
      items: [{ id: 'file' }, ...items.map((item) => ({ parentId: 'file', ...item }))],
      ...props,
    });
    return {
      controller,
      isOpen: () => controller.state.value === 'file',
      content: () => controller.parts.content.getProps('file'),
    };
  }],
];

/** A key event whose cancellation the next handler on its path can read, as in the DOM. */
function keydown(key: string): UIFnPartEvent {
  let prevented = false;
  return { type: 'keydown', key, get defaultPrevented() { return prevented; }, preventDefault() { prevented = true; } };
}

/** Runs the keydown handlers from the inside out, then the click a native button gets from an uncancelled press. */
function press(key: string, path: readonly UIFnPartProps[], button?: UIFnPartProps): UIFnPartEvent {
  const event = keydown(key);
  path.forEach((part) => part.on?.keydown?.(event));
  if (button && !event.defaultPrevented) button.on?.click?.({ type: 'click' });
  return event;
}

const activations: ReadonlyArray<readonly [string, (menu: Harness, id: string) => void]> = [
  ['click', (menu, id) => menu.controller.parts.item.getProps(id).on?.click?.({ type: 'click' })],
  ['Enter', (menu, id) => { menu.controller.actions.focusItem(id); press('Enter', [menu.content()]); }],
  ['Space', (menu, id) => { menu.controller.actions.focusItem(id); press(' ', [menu.content()]); }],
];

describe.each(primitives)('%s item select event', (_name, create) => {
  function setup(props: MenuSelectProps = {}) {
    const onItemSelect = vi.fn<(event: MenuItemSelectEvent) => void>(props.onItemSelect);
    const menu = create({ ...props, onItemSelect });
    return { menu, onItemSelect, values: () => onItemSelect.mock.calls.map(([event]) => event.value) };
  }

  describe.each(activations)('by %s', (_activation, activate) => {
    it('emits one event with the item value while the menu is open, then closes it', () => {
      const openDuringSelect: boolean[] = [];
      const { menu, onItemSelect, values } = setup({ onItemSelect: () => { openDuringSelect.push(menu.isOpen()); } });
      activate(menu, 'copy');
      expect(values()).toEqual(['copy']);
      expect(onItemSelect.mock.calls[0]?.[0].type).toBe('select');
      expect(openDuringSelect).toEqual([true]);
      expect(menu.isOpen()).toBe(false);
      menu.controller.destroy();
    });

    it('stays open when the event is prevented', () => {
      const { menu, onItemSelect, values } = setup({ onItemSelect: (event) => event.preventDefault() });
      activate(menu, 'copy');
      expect(values()).toEqual(['copy']);
      expect(onItemSelect.mock.calls[0]?.[0].defaultPrevented).toBe(true);
      expect(menu.isOpen()).toBe(true);
      menu.controller.destroy();
    });

    it('stays open with closeOnSelect false and emits once per activation', () => {
      const { menu, values } = setup({ closeOnSelect: false });
      activate(menu, 'copy');
      expect(menu.isOpen()).toBe(true);
      activate(menu, 'copy');
      expect(values()).toEqual(['copy', 'copy']);
      menu.controller.destroy();
    });
  });

  it('emits nothing for a disabled item', () => {
    const { menu, onItemSelect } = setup();
    menu.controller.parts.item.getProps('locked').on?.click?.({ type: 'click' });
    expect(menu.controller.actions.selectItem('locked')).toBe(false);
    expect(onItemSelect).not.toHaveBeenCalled();
    expect(menu.isOpen()).toBe(true);
    menu.controller.destroy();
  });

  it.each(['click', 'Enter', ' '])('emits nothing for a submenu trigger activated by %j', (activation) => {
    const { menu, onItemSelect } = setup();
    if (activation === 'click') {
      menu.controller.parts.submenuTrigger.getProps('share').on?.click?.({ type: 'click' });
    } else {
      menu.controller.actions.focusItem('share');
      expect(press(activation, [menu.content()]).defaultPrevented).toBe(false);
    }
    expect(menu.controller.parts.submenuContent.getProps('share').hidden).toBe(false);
    expect(onItemSelect).not.toHaveBeenCalled();
    menu.controller.destroy();
  });

  it.each(['Enter', ' '])('emits once when %j bubbles from submenu content that stays open', (key) => {
    const { menu, values } = setup({ closeOnSelect: false });
    menu.controller.actions.openSubmenu('share');
    press(key, [menu.controller.parts.submenuContent.getProps('share'), menu.content()]);
    expect(values()).toEqual(['email']);
    expect(menu.isOpen()).toBe(true);
    menu.controller.destroy();
  });

  it.each(['Enter', ' '])('emits once when %j activates a native button item that stays open', (key) => {
    const { menu, values } = setup({ closeOnSelect: false });
    menu.controller.actions.focusItem('copy');
    press(key, [menu.content()], menu.controller.parts.item.getProps('copy'));
    expect(values()).toEqual(['copy']);
    menu.controller.destroy();
  });

  it('leaves other keys uncancelled', () => {
    const { menu } = setup();
    for (const key of ['ArrowDown', 'Home', 'Tab', 'Escape']) {
      expect(press(key, [menu.content()]).defaultPrevented).toBe(false);
    }
    menu.controller.destroy();
  });

  it('applies closeOnSelect updates and returns to the default when it is unset', () => {
    const { menu } = setup();
    menu.controller.update({ closeOnSelect: false });
    menu.controller.actions.selectItem('copy');
    expect(menu.isOpen()).toBe(true);
    menu.controller.update({ closeOnSelect: undefined });
    menu.controller.actions.selectItem('copy');
    expect(menu.isOpen()).toBe(false);
    menu.controller.destroy();
  });

  it('stops after a handler that destroys the controller', () => {
    const { menu, values } = setup({ onItemSelect: () => menu.controller.destroy() });
    expect(menu.controller.actions.selectItem('copy')).toBe(true);
    expect(values()).toEqual(['copy']);
  });
});
