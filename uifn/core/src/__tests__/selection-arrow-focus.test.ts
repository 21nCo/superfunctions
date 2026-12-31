import { JSDOM } from 'jsdom';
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
function setup(
  name: GroupName,
  inputs: Parameters<typeof createListboxController>[0] = {},
  nativeDisabled: readonly string[] = [],
  sharedId?: readonly [alternate: string, original: string],
) {
  const { create, part } = GROUPS[name];
  const props = { items: FRUITS, defaultValue: name === 'CheckboxGroup' ? ['apple'] : 'apple', ...inputs };
  const controller = (create as typeof createListboxController)(props, { scopeId: 'arrows' });
  const item = (key: string) => (controller.parts as unknown as Record<string, typeof controller.parts.item>)[part]!.getProps(key);
  const focused: string[] = ['apple'];
  const keys = (props.items as typeof FRUITS).map(({ id }) => id);
  const elements = () => keys.map((key) => ({
    id: item(sharedId?.[0] === key ? sharedId[1] : key).id,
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
    elements,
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

  it('keeps the newest choice pending when an older answer has the same value', () => {
    const onValueChange = vi.fn();
    const { controller, press } = setup(name, { value: 'apple', onValueChange });
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) press(key);
    controller.actions.syncValue('banana');
    expect(controller.state.requestedValue).toBe('banana');
    controller.actions.syncValue('date');
    expect(controller.state.requestedValue).toBe('banana');

    press('ArrowDown');
    expect(onValueChange.mock.calls).toEqual([['banana'], ['date'], ['banana'], ['date']]);
    controller.actions.syncValue('banana');
    expect(controller.state.requestedValue).toBe('date');
    controller.actions.syncValue('date');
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

describe.each(['syncValue', 'items and value', 'items only', 'item repair'] as const)('a radio replaced after an app sends %s', (answer) => {
  it.each([
    { nextKey: null, departure: null },
    { nextKey: null, departure: 'outside' },
    { nextKey: 'ArrowDown', departure: null },
    { nextKey: 'End', departure: null },
    { nextKey: null, departure: 'blur' },
  ])('keeps focus on the reached radio unless focus left (%o)', async ({ nextKey, departure }) => {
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
    if (nextKey) item('banana').on?.keydown?.({ type: 'keydown', key: nextKey, currentTarget, preventDefault() {} });
    const reachedKey = nextKey ? 'date' : 'banana';
    const reachedRadio = radios.find((radio) => radio.getAttribute() === reachedKey);
    expect(root.activeElement).toBe(reachedRadio);
    if (departure === 'outside') root.activeElement = outside;

    const published = vi.fn();
    controller.subscribe(published, { emitInitial: false });
    if (answer === 'syncValue') controller.actions.syncValue('banana');
    else controller.update({
      items: FRUITS.map((fruit) => ({
        ...fruit,
        textValue: `${fruit.textValue} updated`,
        disabled: fruit.disabled || (answer === 'item repair' && fruit.id === 'apple'),
      })),
      value: answer === 'items and value' ? 'banana' : undefined,
    });
    // The framework renders new buttons for the new items, and the browser drops focus to the body.
    for (const radio of radios) radio.isConnected = false;
    radios = newRadios();
    if (departure !== 'outside') root.activeElement = body;
    if (departure === 'blur') {
      // An app's blur handler can render the replacement before the core handler receives the same blur.
      item(reachedKey).on?.blur?.({ type: 'blur', currentTarget: reachedRadio });
    }
    await Promise.resolve();

    expect(published).toHaveBeenCalledOnce();
    expect(controller.state.value).toBe(answer === 'item repair' ? 'apple' : controlled || nextKey === 'End' ? 'banana' : reachedKey);
    expect(controller.state.requestedValue).toBe(answer === 'item repair' ? 'banana' : controlled && nextKey === 'ArrowDown' ? 'date' : undefined);
    const expectedFocus = departure === 'outside' ? outside
      : departure === 'blur' ? body : radios.find((radio) => radio.getAttribute() === reachedKey);
    expect(root.activeElement).toBe(expectedFocus);
    controller.destroy();
  });
});

it('finds a replacement by id in the original shadow root after the event target disconnects', () => {
  const dom = new JSDOM('<div></div>');
  try {
    const root = dom.window.document.body.firstElementChild!.attachShadow({ mode: 'open' });
    const radio = '<button id="banana" data-value="custom-banana">Banana</button>';
    root.innerHTML = '<button>Apple</button>' + radio;
    const focus = getUIFnItemTargets({ type: 'keydown', currentTarget: root.firstElementChild }).focus('banana', 'banana');
    expect(focus.restore()).toBe(true);

    root.innerHTML = radio;
    focus.restore();

    expect(root.activeElement?.id).toBe('banana');
  } finally {
    dom.window.close();
  }
});

it.each([false, true])('keeps focus across a sequenced answer and new items (same update: %s)', async (together) => {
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
  const syncSequence = controller.state.pendingSequence;
  if (together) controller.update({ items: FRUITS, value: 'apple', syncSequence });
  else {
    controller.actions.syncValue('banana', syncSequence);
    await Promise.resolve();
    controller.update({ items: FRUITS });
  }
  radio.isConnected = false;
  radio = newRadio();
  root.activeElement = body;
  await Promise.resolve();
  expect(controller.state.requestedValue).toBeUndefined();
  expect(root.activeElement).toBe(radio);
  controller.destroy();
});

it('settles a different controlled value after focus left the radio group', () => {
  const onValueChange = vi.fn();
  const { controller, item, press } = setup('RadioGroup', { value: 'apple', onValueChange });
  const outside = {};
  const root = { activeElement: outside as unknown, querySelectorAll: () => [radio] };
  const radio = { id: item('banana').id, getAttribute: () => 'banana', focus() { root.activeElement = this; } };
  press('ArrowDown', { currentTarget: { getRootNode: () => root } });
  root.activeElement = outside;
  item('banana').on?.blur?.({ type: 'blur', currentTarget: radio, relatedTarget: outside });
  controller.actions.syncValue('date');
  expect(controller.state.requestedValue).toBeUndefined();
  expect(onValueChange.mock.calls).toEqual([['banana']]);
  controller.destroy();
});

it.each(['Tab entry', 'arrow movement'])('keeps the reached radio as the Tab stop until departure after %s', async (entry) => {
  const dom = new JSDOM('<button>Apple</button><button>Banana</button><button>Outside</button>');
  const { controller, item, press } = setup('RadioGroup', { value: 'apple' });
  const [apple, banana, outside] = Array.from(dom.window.document.querySelectorAll('button'));
  try {
    for (const [key, button] of [['apple', apple!], ['banana', banana!]] as const) {
      button.id = item(key).id!;
      button.dataset.value = key;
      button.addEventListener('focus', (event) => item(key).on?.focus?.(event));
      button.addEventListener('blur', (event) => item(key).on?.blur?.(event));
    }
    apple!.focus();
    if (entry === 'arrow movement') press('ArrowDown', { currentTarget: apple });
    controller.update({ value: 'date' });
    expect(item(entry === 'Tab entry' ? 'apple' : 'banana').tabIndex).toBe(0);
    expect(item('date').tabIndex).toBe(-1);

    outside!.focus();
    await Promise.resolve();
    expect(item('date').tabIndex).toBe(0);
    expect(dom.window.document.activeElement).toBe(outside);
  } finally {
    controller.destroy();
    dom.window.close();
  }
});

it('settles an unrelated value after a single arrow request while focus remains in the group', () => {
  const onValueChange = vi.fn();
  const { controller, press } = setup('RadioGroup', { value: 'apple', onValueChange });
  press('ArrowDown');
  controller.actions.syncValue('date');
  expect(controller.state.requestedValue).toBeUndefined();
  press('ArrowDown');
  expect(onValueChange.mock.calls).toEqual([['banana']]);
  controller.destroy();
});

it.each(['Enter', ' '])('reports one controlled segment choice when %j activates a focused button', (key) => {
  const onValueChange = vi.fn();
  const { controller, item, press } = setup('SegmentGroup', { value: 'apple', onValueChange });
  press('End');
  // An uncancelled button activation also produces a native click.
  if (!press(key).mock.calls.length) item('date').on?.click?.({ type: 'click' });
  expect(onValueChange.mock.calls).toEqual([['date']]);
  controller.destroy();
});

it('chooses the reached radio when its focus handler synchronously replaces its button', () => {
  const dom = new JSDOM('<button>Apple</button><button>Banana</button>');
  const onValueChange = vi.fn();
  const { controller, item, press } = setup('RadioGroup', { onValueChange });
  try {
    const [apple, original] = Array.from(dom.window.document.querySelectorAll('button'));
    original!.id = item('banana').id!;
    const replacement = original!.cloneNode(true);
    original!.addEventListener('focus', () => {
      original!.replaceWith(replacement);
      controller.update({ items: FRUITS.map((fruit) => ({ ...fruit })) });
    }, { once: true });

    press('ArrowDown', { currentTarget: apple });

    expect(controller.state.value).toBe('banana');
    expect(dom.window.document.activeElement === replacement).toBe(true);
    expect(onValueChange.mock.calls).toEqual([['banana']]);
  } finally {
    controller.destroy();
    dom.window.close();
  }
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
  const { controller, elements, focused, press } = setup('Listbox', {
    items: [FRUITS[0], { id: 'BANANA', textValue: 'Other', disabled: true }, FRUITS[1]],
  }, ['BANANA'], ['BANANA', 'banana']);
  const [, disabled, target] = elements();
  expect(disabled!.id).toBe(target!.id);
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
