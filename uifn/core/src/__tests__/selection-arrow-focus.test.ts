import { describe, expect, it, vi } from 'vitest';
import { getUIFnItemTargets } from '../internal/runtime/focus';
import type { UIFnPartEvent } from '../parts';
import {
  createCheckboxGroupController,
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
function setup(name: GroupName, inputs: Parameters<typeof createListboxController>[0] = {}, nativeDisabled: readonly string[] = []) {
  const { create, part } = GROUPS[name];
  const props = { items: FRUITS, defaultValue: name === 'CheckboxGroup' ? ['apple'] : 'apple', ...inputs };
  const controller = (create as typeof createListboxController)(props, { scopeId: 'arrows' });
  const item = (key: string) => (controller.parts as unknown as Record<string, typeof controller.parts.item>)[part]!.getProps(key);
  const focused: string[] = ['apple'];
  const keys = (props.items as typeof FRUITS).map(({ id }) => id);
  const elements = () => keys.map((key) => ({
    id: item(key).id,
    getAttribute: () => nativeDisabled.includes(key) ? `custom-${key}` : key,
    matches: (selector: string) => selector === ':disabled' && nativeDisabled.includes(key),
    focus: () => { focused.push(key); },
  }));
  const currentTarget = {
    getRootNode: () => ({
      querySelectorAll: () => elements(),
      getElementById: (id: string) => elements().find((element) => element.id === id),
    }),
  };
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

  it('skip natively disabled items for arrows, Home and End', () => {
    const { controller, focused, item, press } = setup(name, {}, ['apple', 'date']);
    press('ArrowDown');
    press('End');
    press('Home');
    expect(focused).toEqual(['apple', 'banana']);
    expect(controller.state.highlightedItem).toBe('banana');
    expect(item('banana').tabIndex).toBe(0);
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
  it.each(['ltr', 'rtl'] as const)('reach the next item with Up and Down in a horizontal %s Listbox', (direction) => {
    const { controller, focused, press } = setup('Listbox', { orientation: 'horizontal', direction });
    expect(press('ArrowDown')).toHaveBeenCalledOnce();
    expect(press('ArrowUp')).toHaveBeenCalledOnce();
    expect(focused).toEqual(['apple', 'banana', 'apple']);
    controller.destroy();
  });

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

  it('reports a return to the committed choice while the previous request is pending', () => {
    const onValueChange = vi.fn();
    const { controller, press } = setup(name, { value: 'apple', onValueChange });
    press('ArrowDown');
    press('ArrowUp');
    expect(onValueChange.mock.calls).toEqual([['banana'], ['apple']]);
    controller.actions.syncValue('banana');
    expect(controller.state.requestedValue).toBe('apple');
    controller.actions.syncValue('apple');
    expect(controller.state.value).toBe('apple');
    expect(controller.state.requestedValue).toBeUndefined();
    controller.destroy();
  });

  it('leaves nothing pending when the app answers a reset that replaced an arrow request', () => {
    const { controller, press } = setup(name, { value: 'apple', defaultValue: 'date' });
    press('ArrowDown');
    controller.actions.reset();
    expect(controller.state.requestedValue).toBe('date');
    controller.actions.syncValue('banana');
    expect(controller.state.value).toBe('banana');
    expect(controller.state.requestedValue).toBeUndefined();
    controller.destroy();
  });

  it('retries a refused controlled choice after Home returns focus to the committed item', () => {
    const onValueChange = vi.fn();
    const { controller, press } = setup(name, { value: 'apple', onValueChange });
    for (const key of ['ArrowDown', 'Home', 'ArrowDown']) press(key);
    expect(onValueChange.mock.calls).toEqual([['banana'], ['banana']]);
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

describe.each(['syncValue', 'items and value', 'items only'] as const)('a radio replaced after an app sends %s', (answer) => {
  it.each([
    { accepts: 'banana', presses: 1, moveOutside: false },
    { accepts: 'banana', presses: 1, moveOutside: true },
    { accepts: 'banana', presses: 2, moveOutside: false },
  ])('keeps focus on the reached radio unless focus left (%o)', async ({ accepts, presses, moveOutside }) => {
    const body = {};
    const outside = {};
    const root = { activeElement: body as unknown, body, querySelectorAll: () => radios };
    const controlled = answer !== 'items only';
    const { controller, item, press } = setup('RadioGroup', controlled ? { value: 'apple' } : {});
    const newRadios = () => FRUITS.map(({ id }) => ({
      id: item(id).id,
      isConnected: true,
      getAttribute: () => id,
      focus() { root.activeElement = this; },
    }));
    let radios = newRadios();
    const currentTarget = { getRootNode: () => root, ownerDocument: root };
    press('ArrowDown', { currentTarget });
    if (presses === 2) item('banana').on?.keydown?.({ type: 'keydown', key: 'ArrowDown', currentTarget, preventDefault() {} });
    const reachedKey = presses === 2 ? 'date' : 'banana';
    expect(root.activeElement).toBe(radios.find((radio) => radio.getAttribute() === reachedKey));
    if (moveOutside) root.activeElement = outside;

    const published = vi.fn();
    controller.subscribe(published, { emitInitial: false });
    if (answer === 'syncValue') controller.actions.syncValue(accepts);
    else controller.update({ items: FRUITS.map((fruit) => ({ ...fruit })), value: controlled ? accepts : undefined });
    // The framework renders new buttons for the new items, and the browser drops focus to the body.
    for (const radio of radios) radio.isConnected = false;
    radios = newRadios();
    if (!moveOutside) root.activeElement = body;
    await Promise.resolve();

    expect(published).toHaveBeenCalledOnce();
    expect(controller.state.value).toBe(controlled ? accepts : reachedKey);
    expect(controller.state.requestedValue).toBe(controlled && presses === 2 ? 'date' : undefined);
    expect(root.activeElement).toBe(moveOutside ? outside : radios.find((radio) => radio.getAttribute() === reachedKey));
    controller.destroy();
  });
});

it('finds a replacement by id in the original shadow root after the event target disconnects', () => {
  const body = {};
  const ownerDocument = { body, activeElement: body as unknown };
  const root = { activeElement: null as unknown, getElementById: () => radio };
  const newRadio = () => ({
    isConnected: true,
    getRootNode() { return this.isConnected ? root : this; },
    ownerDocument,
    focus() { root.activeElement = this; ownerDocument.activeElement = root; },
  });
  const origin = newRadio();
  let radio = origin;
  const focus = getUIFnItemTargets({ type: 'keydown', currentTarget: origin }).focus('radio-id', 'customized-value');
  origin.isConnected = false;
  ownerDocument.activeElement = body;
  root.activeElement = null;
  radio = newRadio();

  focus.restore();

  expect(root.activeElement).toBe(radio);
});

it('keeps focus when the app sends its answer again with a sequence and replaces the radio', async () => {
  const body = {};
  const root = { activeElement: body as unknown, body, querySelectorAll: () => [radio] };
  const { controller, item, press } = setup('RadioGroup', { value: 'apple' });
  const newRadio = () => ({
    id: item('banana').id,
    isConnected: true,
    getAttribute: () => 'banana',
    focus() { root.activeElement = this; },
  });
  let radio = newRadio();
  press('ArrowDown', { currentTarget: { getRootNode: () => root, ownerDocument: root } });
  controller.actions.syncValue('banana');
  await Promise.resolve();
  controller.actions.syncValue('banana', controller.state.pendingSequence);
  radio.isConnected = false;
  radio = newRadio();
  root.activeElement = body;
  await Promise.resolve();
  expect(root.activeElement).toBe(radio);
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

it.each(['ArrowDown', 'b'])('%s focuses the reached item when a disabled item shares its id', (key) => {
  const { controller, focused, item, press } = setup('Listbox', {
    items: [FRUITS[0], { id: 'BANANA', textValue: 'Other', disabled: true }, FRUITS[1]],
  }, ['BANANA']);
  expect(item('BANANA').id).toBe(item('banana').id);
  press(key);
  expect(focused).toEqual(['apple', 'banana']);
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
