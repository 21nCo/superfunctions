import { describe, expect, it, vi } from 'vitest';
import type { UIFnPartEvent } from '../parts';
import {
  createCheckboxGroupController,
  createComboboxController,
  createListboxController,
  createRadioGroupController,
  createSegmentGroupController,
  createSelectController,
  createToggleGroupController,
} from '../primitives';

const FRUITS = [
  { id: 'apple', textValue: 'Apple' },
  { id: 'banana', textValue: 'Banana' },
  { id: 'cherry', textValue: 'Cherry', disabled: true },
  { id: 'date', textValue: 'Date' },
];

const GROUPS = {
  Listbox: { create: createListboxController, part: 'item' },
  CheckboxGroup: { create: createCheckboxGroupController, part: 'itemControl' },
  ToggleGroup: { create: createToggleGroupController, part: 'item' },
  RadioGroup: { create: createRadioGroupController, part: 'itemControl' },
  SegmentGroup: { create: createSegmentGroupController, part: 'item' },
} as const;
type GroupName = keyof typeof GROUPS;

/** A group whose items record focus. Keys go to the item that has focus, as in a browser. */
function setup(name: GroupName, inputs: Parameters<typeof createListboxController>[0] = {}) {
  const { create, part } = GROUPS[name];
  const props = { items: FRUITS, defaultValue: name === 'CheckboxGroup' ? ['apple'] : 'apple', ...inputs };
  const controller = (create as typeof createListboxController)(props, { scopeId: 'arrows' });
  const item = (key: string) => (controller.parts as unknown as Record<string, typeof controller.parts.item>)[part]!.getProps(key);
  const focused: string[] = ['apple'];
  const keys = (props.items as typeof FRUITS).map(({ id }) => id);
  const elements = () => keys.map((key) => ({ id: item(key).id, getAttribute: () => key, focus: () => { focused.push(key); } }));
  const currentTarget = { getRootNode: () => ({ querySelectorAll: (selector: string) => selector === '[data-value]' ? elements() : [] }) };
  return {
    controller,
    item,
    focused,
    press(key: string, event: Partial<UIFnPartEvent> = {}) {
      const preventDefault = vi.fn();
      item(focused.at(-1)!).on?.keydown?.({ type: 'keydown', key, currentTarget, preventDefault, ...event });
      return preventDefault;
    },
  };
}

describe.each(Object.keys(GROUPS) as GroupName[])('%s arrow keys', (name) => {
  it('move focus and the Tab stop, skip disabled items and wrap', () => {
    const { controller, focused, item, press } = setup(name);
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp']) expect(press(key)).toHaveBeenCalledOnce();
    expect(focused).toEqual(['apple', 'banana', 'date', 'apple', 'date']);
    expect(controller.state.highlightedItem).toBe('date');
    expect(item('date').tabIndex).toBe(0);
    controller.destroy();
  });

  it('reach the ends with Home and End without choosing', () => {
    const { controller, focused, press } = setup(name);
    const { value } = controller.state;
    press('End');
    press('Home');
    expect(focused).toEqual(['apple', 'date', 'apple']);
    expect(controller.state.value).toEqual(value);
    controller.destroy();
  });

  it('follow the direction of a horizontal group', () => {
    const { controller, focused, press } = setup(name, { orientation: 'horizontal' });
    press('ArrowRight');
    press('ArrowLeft');
    controller.destroy();
    expect(focused).toEqual(['apple', 'banana', 'apple']);

    const rtl = setup(name, { orientation: 'horizontal', direction: 'rtl' });
    rtl.press('ArrowLeft');
    rtl.press('ArrowRight');
    expect(rtl.focused).toEqual(['apple', 'banana', 'apple']);
    rtl.controller.destroy();
  });

  it.each([{ altKey: true }, { ctrlKey: true }, { metaKey: true }])('leave a shortcut with %o alone', (modifier) => {
    const { controller, focused, press } = setup(name);
    expect(press('ArrowDown', modifier)).not.toHaveBeenCalled();
    expect(focused).toEqual(['apple']);
    expect(controller.state.highlightedItem).toBe('apple');
    controller.destroy();
  });

  it('keep focus when a subscriber disables or destroys the group', () => {
    const disabled = setup(name);
    disabled.controller.subscribe((state) => {
      if (state.highlightedItem === 'banana' && !state.disabled) disabled.controller.update({ disabled: true });
    }, { emitInitial: false });
    disabled.press('ArrowDown');
    expect(disabled.focused).toEqual(['apple']);
    expect(disabled.controller.state.value).toEqual(name === 'CheckboxGroup' ? ['apple'] : 'apple');
    disabled.controller.destroy();

    const destroyed = setup(name);
    destroyed.controller.subscribe(() => destroyed.controller.destroy(), { emitInitial: false });
    destroyed.press('ArrowDown');
    expect(destroyed.focused).toEqual(['apple']);
  });
});

describe('the keys across a list', () => {
  it.each(['Listbox', 'CheckboxGroup', 'ToggleGroup'] as const)('do nothing in a %s', (name) => {
    const { controller, focused, press } = setup(name);
    expect(press('ArrowRight')).not.toHaveBeenCalled();
    expect(focused).toEqual(['apple']);
    controller.destroy();
  });

  it.each(['RadioGroup', 'SegmentGroup'] as const)('move in a %s, as in a native radio group', (name) => {
    const keysThatGoOnAndBack = [
      [{}, 'ArrowRight', 'ArrowLeft'],
      [{ direction: 'rtl' }, 'ArrowLeft', 'ArrowRight'],
      [{ orientation: 'horizontal' }, 'ArrowDown', 'ArrowUp'],
      [{ orientation: 'horizontal', direction: 'rtl' }, 'ArrowDown', 'ArrowUp'],
    ] as const;
    for (const [inputs, on, back] of keysThatGoOnAndBack) {
      const { controller, focused, press } = setup(name, inputs);
      press(on);
      press(back);
      expect(focused).toEqual(['apple', 'banana', 'apple']);
      controller.destroy();
    }
  });
});

describe.each(['RadioGroup', 'SegmentGroup'] as const)('%s arrow keys and the choice', (name) => {
  it('choose the item they reach and report it once', () => {
    const onValueChange = vi.fn();
    const { controller, press } = setup(name, { onValueChange });
    press('ArrowDown');
    press('ArrowDown');
    expect(controller.state.value).toBe('date');
    expect(onValueChange.mock.calls).toEqual([['banana'], ['date']]);
    controller.destroy();
  });

  it('move focus only while read-only', () => {
    const onValueChange = vi.fn();
    const { controller, focused, press } = setup(name, { readOnly: true, onValueChange });
    press('ArrowDown');
    expect(focused).toEqual(['apple', 'banana']);
    expect(controller.state.value).toBe('apple');
    expect(onValueChange).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('ask a controlled app for the choice', () => {
    const onValueChange = vi.fn();
    const { controller, focused, press } = setup(name, { value: 'apple', onValueChange });
    press('ArrowDown');
    expect(focused).toEqual(['apple', 'banana']);
    expect(controller.state.value).toBe('apple');
    expect(onValueChange.mock.calls).toEqual([['banana']]);
    controller.destroy();
  });
});

it.each([
  { deferred: false, detachFirst: false, moveOutside: false, replaceOnRequest: false },
  { deferred: false, detachFirst: false, moveOutside: true, replaceOnRequest: false },
  { deferred: true, detachFirst: false, moveOutside: false, replaceOnRequest: true },
  { deferred: true, detachFirst: true, moveOutside: false, replaceOnRequest: false },
  { deferred: true, detachFirst: true, moveOutside: true, replaceOnRequest: false },
])('restores a replaced radio depending on focus ownership (%o)', async ({ deferred, detachFirst, moveOutside, replaceOnRequest }) => {
  const body = {};
  const outside = {};
  const root = { activeElement: body, body, querySelectorAll: (selector: string) => selector === '[data-value]' ? [radio] : [] };
  const detach = () => {
    radio.isConnected = false;
    radio = newRadio();
    if (!moveOutside) root.activeElement = body;
  };
  const accept = () => {
    if (moveOutside) {
      root.activeElement = outside;
      item('banana').on?.blur?.({ type: 'blur', currentTarget: radio, relatedTarget: outside });
    }
    if (detachFirst) detach();
    controller.actions.syncValue('banana');
    if (!detachFirst) detach();
  };
  const onValueChange = () => { if (!deferred) accept(); };
  const { controller, item, press } = setup('RadioGroup', { value: 'apple', onValueChange });
  const newRadio = () => ({
    id: item('banana').id,
    isConnected: true,
    getAttribute: () => 'banana',
    focus() { root.activeElement = this; },
  });
  let radio = newRadio();
  if (replaceOnRequest) {
    controller.subscribe((state) => { if (state.requestedValue === 'banana') detach(); }, { emitInitial: false });
  }
  press('ArrowDown', { currentTarget: { getRootNode: () => root, ownerDocument: root } });
  if (deferred) accept();
  await Promise.resolve();
  expect(root.activeElement).toBe(moveOutside ? outside : radio);
  controller.destroy();
});

it('keeps Select option arrows on the headless navigation path', () => {
  const select = createSelectController({ items: FRUITS, defaultOpen: true, multiple: true }, { scopeId: 'select-arrows' });
  const focus = vi.fn();
  const target = { id: select.parts.item.getProps('banana').id, focus };
  const preventDefault = vi.fn();
  select.parts.item.getProps('apple').on?.keydown?.({
    type: 'keydown', key: 'ArrowDown', preventDefault,
    currentTarget: { getRootNode: () => ({ getElementById: () => target }) },
  });
  expect(select.state.highlightedItem).toBe('banana');
  expect(preventDefault).not.toHaveBeenCalled();
  expect(focus).not.toHaveBeenCalled();
  select.destroy();
});

it.each(['Listbox', 'ToggleGroup', 'CheckboxGroup'] as const)('the arrow keys choose nothing in a %s', (name) => {
  const onValueChange = vi.fn();
  const { controller, press } = setup(name, { onValueChange });
  press('ArrowDown');
  expect(onValueChange).not.toHaveBeenCalled();
  controller.destroy();
});

it.each(['ArrowDown', 'b'])('%s focuses the item with the reached key when another element has its id', (key) => {
  const { controller, item } = setup('Listbox');
  const focused: string[] = [];
  const elements = ['date', 'banana'].map((value) => ({
    id: item('banana').id, getAttribute: () => value, focus: () => { focused.push(value); },
  }));
  item('apple').on?.keydown?.({
    type: 'keydown', key, preventDefault: vi.fn(), currentTarget: { getRootNode: () => ({ querySelectorAll: () => elements }) },
  });
  expect(focused).toEqual(['banana']);
  controller.destroy();
});

describe('typing in a Listbox', () => {
  it.each(['disables', 'destroys'])('keeps focus when a subscriber %s the list', (effect) => {
    const { controller, focused, press } = setup('Listbox');
    controller.subscribe((state) => {
      if (state.highlightedItem !== 'banana' || state.disabled) return;
      if (effect === 'disables') controller.update({ disabled: true });
      else controller.destroy();
    }, { emitInitial: false });
    press('b');
    expect(focused).toEqual(['apple']);
    if (effect === 'disables') controller.destroy();
  });
});

describe('item ids', () => {
  const idsOf = (keys: readonly string[]) => {
    const controller = createListboxController({ items: keys }, { scopeId: 'ids' });
    const ids = keys.map((key) => controller.parts.item.getProps(key).id!);
    controller.destroy();
    return ids;
  };
  const plain = (key: string) => idsOf([key])[0]!;

  it.each([
    ['Cyrillic keys', ['груша', 'слива']],
    ['Chinese and Japanese keys', ['苹果', 'りんご', 'item']],
    ['keys that differ in case', ['key', 'KEY', 'Key']],
    ['keys that differ in punctuation', ['a b', 'a-b', 'a/b', 'a_b']],
  ])('are unique for %s', (_name, keys) => {
    expect(new Set(idsOf(keys)).size).toBe(keys.length);
  });

  it('stay as they were for keys that no other key looks like', () => {
    const keys = ['apple', 'New York', 'груша', 'KEY'];
    expect(idsOf(keys)).toEqual(keys.map(plain));
    expect(plain('New York')).toMatch(/-item-new-york$/);
    expect(plain('груша')).toMatch(/-item-item$/);
    // The key that is its own id token keeps it when a look-alike joins the list.
    expect(idsOf(['key', 'KEY'])[0]).toBe(plain('key'));
  });

  it('follow the items, and the active option of a Select and a Combobox names its own', () => {
    const items = ['груша', 'слива'];
    const select = createSelectController({ items: ['груша'], defaultOpen: true }, { scopeId: 'select' });
    const combobox = createComboboxController({ items, defaultOpen: true }, { scopeId: 'combobox' });
    select.actions.setItems(items);
    for (const [controller, part] of [[select, select.parts.trigger], [combobox, combobox.parts.input]] as const) {
      controller.actions.highlightItem('слива');
      const active = part.getProps().aria?.activedescendant;
      expect(active).toBe(controller.parts.item.getProps('слива').id);
      expect(active).not.toBe(controller.parts.item.getProps('груша').id);
      controller.destroy();
    }
  });
});

describe('Control, Alt and punctuation reported as AltGr', () => {
  const items = [{ id: 'home', textValue: 'Home' }, { id: 'slash', textValue: '/etc' }];
  const held = { ctrlKey: true, altKey: true, altGraph: true };

  // [the Alt key whose own keydown came first, whether the character is then typed text]
  it.each([
    ['Alt', false],
    ['AltGraph', true],
    [null, true],
  ] as const)('after a keydown of %s, "/" is text: %s', (modifier, text) => {
    const select = createSelectController({ items, defaultValue: 'home' }, { scopeId: 'altgr' });
    const press = (key: string) => {
      const preventDefault = vi.fn();
      select.parts.trigger.getProps().on?.keydown?.({ type: 'keydown', key, preventDefault, ...held });
      return preventDefault;
    };
    if (modifier) press(modifier);
    expect(press('/')).toHaveBeenCalledTimes(text ? 1 : 0);
    expect(select.state.highlightedItem).toBe(text ? 'slash' : 'home');
    // The next press of AltGr is text again.
    press('AltGraph');
    press('/');
    expect(select.state.highlightedItem).toBe('slash');
    select.destroy();
  });

  it.each(['blur', 'unmodified keydown'] as const)('forgets a plain Alt press after %s', (boundary) => {
    const select = createSelectController({ items, defaultValue: 'home' }, { scopeId: 'altgr' });
    const { on } = select.parts.trigger.getProps();
    on?.keydown?.({ type: 'keydown', key: 'Alt', ...held });
    if (boundary === 'blur') on?.blur?.({ type: 'blur' });
    else on?.keydown?.({ type: 'keydown', key: 'Shift' });
    const preventDefault = vi.fn();
    on?.keydown?.({ type: 'keydown', key: '/', preventDefault, ...held });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(select.state.highlightedItem).toBe('slash');
    select.destroy();
  });
});
