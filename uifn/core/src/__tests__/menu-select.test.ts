import { describe, expect, it, vi } from 'vitest';
import type { UIFnPartEvent, UIFnPartProps } from '../parts';
import {
  createContextMenuController,
  createMenuController,
  createMenubarController,
  type MenuItemSelectEvent,
  type MenuSelectProps,
} from '../primitives';

const env = { scopeId: 'menu-select' };
const items = [
  { id: 'copy' },
  { id: 'locked', disabled: true },
  { id: 'share' },
  { id: 'email', parentId: 'share' },
  { id: 'more', parentId: 'share' },
  { id: 'delete', parentId: 'more' },
  { id: 'c++' },
  { id: 'c#' },
];

interface Harness {
  readonly controller: {
    readonly actions: {
      focusItem(id: string | null): void;
      openSubmenu(id: string): string | null;
      selectItem(id: string): boolean;
    };
    readonly parts: Record<'item' | 'submenuTrigger' | 'submenuContent', { getProps(value: string, userProps?: UIFnPartProps): UIFnPartProps }>;
    update(inputs: MenuSelectProps): void;
    destroy(): void;
  };
  isOpen(): boolean;
  content(): UIFnPartProps;
  trigger(): UIFnPartProps;
}

function popup(
  create: typeof createMenuController | typeof createContextMenuController,
): (props: MenuSelectProps) => Harness {
  return (props) => {
    const controller = create({ defaultOpen: true, items, ...props }, env);
    return {
      controller,
      isOpen: () => controller.state.open,
      content: () => controller.parts.content.getProps(),
      trigger: () => controller.parts.trigger.getProps(),
    };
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
    }, env);
    return {
      controller,
      isOpen: () => controller.state.value === 'file',
      content: () => controller.parts.content.getProps('file'),
      trigger: () => controller.parts.trigger.getProps('file'),
    };
  }],
];

interface NativeItem {
  readonly tagName: string;
  readonly href?: string;
  readonly type?: string;
  readonly isContentEditable?: boolean;
  readonly part: UIFnPartProps;
  readonly onClick: () => void;
}

/**
 * Runs the keydown handlers from the inside out, sharing the event's cancellation as in the DOM. The native item has
 * focus, and gets the browser's own click when nothing cancels the press.
 */
function press(
  key: string,
  path: readonly UIFnPartProps[],
  native?: NativeItem,
  init: Pick<UIFnPartEvent, 'altKey' | 'ctrlKey' | 'isComposing' | 'keyCode' | 'metaKey' | 'shiftKey'> = {},
): UIFnPartEvent {
  let prevented = false;
  const click = () => { native?.onClick(); native?.part.on?.click?.({ type: 'click' }); };
  const root = {
    activeElement: native && {
      ...native,
      id: native.part.id,
      click,
      getAttribute: (name: string) => {
        const { role, data } = native.part;
        const value = { role, 'data-value': data?.value }[name];
        return value === undefined || value === null ? null : String(value);
      },
    },
  };
  const event: UIFnPartEvent = {
    type: 'keydown',
    key,
    ...init,
    currentTarget: { getRootNode: () => root },
    get defaultPrevented() { return prevented; },
    preventDefault() { prevented = true; },
  };
  path.forEach((part) => part.on?.keydown?.(event));
  if (!prevented) click();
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
      press(activation, [menu.content()]);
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

  it.each(['Enter', ' '])('opens a submenu inside a submenu with %j without choosing its first item', (key) => {
    const { menu, onItemSelect } = setup();
    const { actions, parts } = menu.controller;
    actions.openSubmenu('share');
    actions.focusItem('more');
    press(key, [parts.submenuContent.getProps('share'), menu.content()]);
    expect(parts.submenuContent.getProps('more').hidden).toBe(false);
    expect(onItemSelect).not.toHaveBeenCalled();
    expect(menu.isOpen()).toBe(true);
    menu.controller.destroy();
  });

  describe.each([
    ['button', { tagName: 'BUTTON' }],
    ['link', { tagName: 'A', href: '/copy' }],
    ['button input', { tagName: 'INPUT', type: 'button' }],
  ])('rendered as a native %s', (_element, element) => {
    it.each([['Enter', true], [' ', true], ['Enter', false], [' ', false]])(
      'gets one click and emits once for %j with closeOnSelect %j',
      (key, closeOnSelect) => {
        const { menu, values } = setup({ closeOnSelect });
        const onClick = vi.fn();
        menu.controller.actions.focusItem('copy');
        press(key, [menu.content()], { ...element, part: menu.controller.parts.item.getProps('copy'), onClick });
        expect(onClick).toHaveBeenCalledOnce();
        expect(values()).toEqual(['copy']);
        expect(menu.isOpen()).toBe(!closeOnSelect);
        menu.controller.destroy();
      },
    );

    it('chooses the focused item among values that share a generated id', () => {
      const { menu, values } = setup();
      const { actions, parts } = menu.controller;
      expect(parts.item.getProps('c++').id).toBe(parts.item.getProps('c#').id);
      actions.focusItem('c#');
      press('Enter', [menu.content()], { ...element, part: parts.item.getProps('c#'), onClick: vi.fn() });
      expect(values()).toEqual(['c#']);
      menu.controller.destroy();
    });

    it('is not clicked in place of the highlighted item that shares its generated id', () => {
      const { menu, values } = setup();
      const { actions, parts } = menu.controller;
      const onClick = vi.fn();
      actions.focusItem('c#');
      const part = parts.item.getProps('c++', { data: { value: 'custom' } });
      press('Enter', [menu.content()], { ...element, part, onClick });
      expect(onClick).not.toHaveBeenCalled();
      expect(values()).toEqual(['c#']);
      menu.controller.destroy();
    });

    it.each(['Enter', ' '])('gets its click for %j when the app overrides its data-value', (key) => {
      const { menu, values } = setup();
      const onClick = vi.fn();
      menu.controller.actions.focusItem('copy');
      const part = menu.controller.parts.item.getProps('copy', { data: { value: 'custom' } });
      expect(part.data?.value).toBe('custom');
      press(key, [menu.content()], { ...element, part, onClick });
      expect(onClick).toHaveBeenCalledOnce();
      expect(values()).toEqual(['copy']);
      menu.controller.destroy();
    });

    it.each(['Enter', ' '])('gets one click for %j as a submenu trigger and opens its submenu', (key) => {
      const { menu, onItemSelect } = setup();
      const { actions, parts } = menu.controller;
      const onClick = vi.fn();
      actions.focusItem('share');
      press(key, [menu.content()], { ...element, part: parts.submenuTrigger.getProps('share'), onClick });
      expect(onClick).toHaveBeenCalledOnce();
      expect(parts.submenuContent.getProps('share').hidden).toBe(false);
      expect(onItemSelect).not.toHaveBeenCalled();
      menu.controller.destroy();
    });
  });

  it.each([
    { tagName: 'INPUT', type: 'text' },
    { tagName: 'BUTTON' },
    { tagName: 'A', href: '/help' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'DIV', part: { role: 'switch' } },
    { tagName: 'DIV', part: { role: 'tree' } },
    { tagName: 'DIV', part: { role: 'grid' } },
    { tagName: 'FILTER-INPUT' },
  ])('leaves Enter and Space to another focused control: %j', (control) => {
    const { menu, onItemSelect } = setup();
    const { actions, parts } = menu.controller;
    const onClick = vi.fn();
    const native = { part: {}, ...control, onClick };
    for (const key of ['Enter', ' ']) {
      actions.focusItem('copy');
      expect(press(key, [menu.content()], native).defaultPrevented).toBe(false);
      actions.openSubmenu('share');
      const nested = [parts.submenuContent.getProps('share'), menu.content()];
      expect(press(key, nested, native).defaultPrevented).toBe(false);
    }
    // Each press reached the control's own click handler, as the browser would have sent it.
    expect(onClick).toHaveBeenCalledTimes(4);
    expect(onItemSelect).not.toHaveBeenCalled();
    expect(menu.isOpen()).toBe(true);
    menu.controller.destroy();
  });

  it.each([
    ['the content', () => ({ tagName: 'DIV', part: { role: 'menu' } })],
    ['the trigger', (menu: Harness) => ({ tagName: 'BUTTON', part: menu.trigger() })],
  ])('chooses the highlighted item while %s has focus', (_name, focused) => {
    const { menu, values } = setup();
    const onClick = vi.fn();
    menu.controller.actions.focusItem('copy');
    press('Enter', [menu.content()], { ...focused(menu), onClick });
    expect(onClick).not.toHaveBeenCalled();
    expect(values()).toEqual(['copy']);
    menu.controller.destroy();
  });

  it.each(['ctrlKey', 'metaKey', 'shiftKey', 'altKey'])('leaves Enter with %s on a link item to the browser', (modifier) => {
    const { menu, values } = setup();
    const { actions, parts } = menu.controller;
    const onClick = vi.fn();
    actions.openSubmenu('share');
    const link = { tagName: 'A', href: '/email', part: parts.item.getProps('email'), onClick };
    const path = [parts.submenuContent.getProps('share'), menu.content()];
    expect(press('Enter', path, link, { [modifier]: true }).defaultPrevented).toBe(false);
    expect(onClick).toHaveBeenCalledOnce();
    expect(values()).toEqual(['email']);
    menu.controller.destroy();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('chooses nothing for a press during text composition (%o)', (init) => {
    const { menu, values } = setup();
    menu.controller.actions.focusItem('copy');
    for (const key of ['Enter', ' ']) {
      expect(press(key, [menu.content()], undefined, init).defaultPrevented).toBe(false);
    }
    expect(values()).toEqual([]);
    expect(menu.isOpen()).toBe(true);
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

  it('calls the handler of the last update that has one, and none once it is unset', () => {
    const [first, second] = [vi.fn(), vi.fn()];
    const menu = create({ closeOnSelect: false, onItemSelect: first });
    menu.controller.update({ onItemSelect: second });
    menu.controller.actions.selectItem('copy');
    menu.controller.update({ closeOnSelect: undefined });
    menu.controller.update({ closeOnSelect: false });
    menu.controller.actions.selectItem('copy');
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 2]);
    menu.controller.update({ onItemSelect: undefined });
    expect(menu.controller.actions.selectItem('copy')).toBe(true);
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 2]);
    menu.controller.destroy();
  });

  it('stops after a handler that destroys the controller', () => {
    const { menu, values } = setup({ onItemSelect: () => menu.controller.destroy() });
    expect(menu.controller.actions.selectItem('copy')).toBe(true);
    expect(values()).toEqual(['copy']);
  });
});

it('reads a handler of live props at each choice, as an adapter passes them', () => {
  const [first, second] = [vi.fn(), vi.fn()];
  let current = first;
  const menu = createMenuController({ defaultOpen: true, items, closeOnSelect: false, get onItemSelect() { return current; } }, env);
  current = second;
  menu.actions.selectItem('copy');
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 1]);
  menu.destroy();
});
