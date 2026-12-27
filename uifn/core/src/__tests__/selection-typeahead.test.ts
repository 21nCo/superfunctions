import { describe, expect, it, vi } from 'vitest';
import type { UIFnPartEvent } from '../parts';
import { createComboboxController, createListboxController, createRadioGroupController, createSelectController } from '../primitives';

const FRUITS = [
  { id: 'apple', textValue: 'Apple' },
  { id: 'banana', textValue: 'Banana' },
  { id: 'cantaloupe', textValue: 'Cantaloupe' },
  { id: 'chayote', textValue: 'Chayote', disabled: true },
  { id: 'cherry', textValue: 'Cherry' },
  // The label is not what is matched when the item names its own text.
  { id: 'date', label: 'Cedar', textValue: 'Date' },
];

/** A controller on a clock the test moves, with the keydown a user would send to the part that has focus. */
function setup(primitive: 'Select' | 'Listbox', inputs: Parameters<typeof createListboxController>[0] = {}) {
  let time = 1_000;
  const props = { items: FRUITS, defaultValue: 'apple', ...inputs };
  const env = { scopeId: 'typeahead', now: () => time };
  const controller = primitive === 'Select'
    ? createSelectController(props as Parameters<typeof createSelectController>[0], env)
    : createListboxController(props, env);
  const press = (key: string, event: Partial<UIFnPartEvent> = {}) => {
    const preventDefault = vi.fn();
    const props = 'trigger' in controller.parts
      ? controller.parts.trigger.getProps()
      : controller.parts.item.getProps(controller.state.focusedItem ?? undefined);
    props.on?.keydown?.({ type: 'keydown', key, preventDefault, ...event });
    return preventDefault;
  };
  return {
    controller,
    press,
    type: (text: string) => { for (const key of text) press(key); },
    wait: (ms: number) => { time += ms; },
    highlighted: () => {
      expect(controller.state.focusedItem).toBe(controller.state.highlightedItem);
      return controller.state.highlightedItem;
    },
  };
}

describe.each(['Select', 'Listbox'] as const)('%s typeahead', (primitive) => {
  it('moves the highlight to the item a printable character starts, without choosing it', () => {
    const { controller, press, highlighted } = setup(primitive);
    const prevented = press('b');
    expect(highlighted()).toBe('banana');
    expect(controller.state.value).toBe('apple');
    expect(prevented).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('cycles through the matches while one character repeats, also after the timeout', () => {
    const { controller, press, wait, highlighted } = setup(primitive);
    const seen = [];
    for (const pause of [0, 100, 100, 2_000, 2_000]) {
      wait(pause);
      press('c');
      seen.push(highlighted());
    }
    expect(seen).toEqual(['cantaloupe', 'cherry', 'cantaloupe', 'cherry', 'cantaloupe']);
    press('h');
    expect(highlighted()).toBe('cherry');
    controller.destroy();
  });

  it('matches a prefix typed within the timeout and starts again after it', () => {
    const { controller, type, press, wait, highlighted } = setup(primitive);
    press('c');
    wait(500);
    press('h');
    expect(highlighted()).toBe('cherry');
    wait(501);
    type('b');
    expect(highlighted()).toBe('banana');
    controller.destroy();
  });

  it('matches the text value whatever the case', () => {
    const { controller, type, press, wait, highlighted } = setup(primitive);
    type('CH');
    expect(highlighted()).toBe('cherry');
    wait(1_000);
    press('C');
    expect(highlighted()).toBe('cherry');
    press('c');
    expect(highlighted()).toBe('cantaloupe');
    wait(1_000);
    press('d');
    expect(highlighted()).toBe('date');
    wait(1_000);
    type('ce');
    expect(highlighted()).not.toBe('date');
    controller.destroy();
  });

  it('skips disabled items and keeps the highlight when nothing matches', () => {
    const { controller, type, wait, highlighted } = setup(primitive);
    type('cha');
    expect(highlighted()).toBe('cherry');
    wait(1_000);
    type('z');
    expect(highlighted()).toBe('cherry');
    controller.destroy();
  });

  it('searches the whole list when the arrow keys do not wrap', () => {
    const { controller, type, highlighted } = setup(primitive, { loop: false, defaultValue: 'date' });
    type('b');
    expect(highlighted()).toBe('banana');
    controller.destroy();
  });

  it('starts a new search after another key moves the highlight', () => {
    const { controller, press, highlighted } = setup(primitive);
    press('c');
    press('Home');
    press('b');
    expect(highlighted()).toBe('banana');
    controller.destroy();
  });

  it('keeps the typed prefix across a Shift press', () => {
    const { controller, press, highlighted } = setup(primitive);
    press('c');
    press('Shift');
    press('H');
    expect(highlighted()).toBe('cherry');
    controller.destroy();
  });

  it.each([
    ['Control', { ctrlKey: true }],
    ['Meta', { metaKey: true }],
    ['Alt', { altKey: true }],
    ['a composition', { isComposing: true }],
    ['Control and Alt, which some browsers report as AltGr', { ctrlKey: true, altKey: true, altGraph: true }],
  ])('leaves a character pressed with %s alone', (_name, event) => {
    const { controller, press, highlighted } = setup(primitive);
    expect(press('b', event)).not.toHaveBeenCalled();
    expect(highlighted()).toBe('apple');
    controller.destroy();
  });

  it('takes a letter typed with AltGr, also when it is reported as Control and Alt', () => {
    const cities = [{ id: 'warsaw', textValue: 'Warszawa' }, { id: 'lodz', textValue: 'Łódź' }];
    const { controller, press, highlighted } = setup(primitive, { items: cities, defaultValue: 'warsaw' });
    expect(press('ł', { ctrlKey: true, altKey: true })).not.toHaveBeenCalled();
    expect(highlighted()).toBe('warsaw');
    expect(press('ł', { ctrlKey: true, altKey: true, altGraph: true })).toHaveBeenCalledOnce();
    expect(highlighted()).toBe('lodz');
    controller.destroy();
  });

  it('ignores typing while disabled', () => {
    const { controller, press, highlighted } = setup(primitive, { disabled: true });
    expect(press('b')).not.toHaveBeenCalled();
    expect(highlighted()).toBe('apple');
    controller.destroy();
  });
});

describe('Listbox typeahead when focus and highlight differ', () => {
  // The item that has DOM focus receives the key, wherever the highlight is.
  const pressAt = (controller: ReturnType<typeof setup>['controller'], item: string, key: string) =>
    controller.parts.item.getProps(item).on?.keydown?.({ type: 'keydown', key });

  it('highlights the match when the key was typed at it, and keeps the highlight when nothing matches', () => {
    const { controller, highlighted } = setup('Listbox');
    pressAt(controller, 'apple', 'ArrowDown');
    pressAt(controller, 'apple', 'z');
    expect(highlighted()).toBe('banana');
    controller.destroy();

    const other = setup('Listbox');
    pressAt(other.controller, 'apple', 'ArrowDown');
    pressAt(other.controller, 'apple', 'a');
    expect(other.highlighted()).toBe('apple');
    other.controller.destroy();
  });

  it('focuses the match at once, also when it is highlighted already or its key looks like another in an id', () => {
    const { controller, highlighted } = setup('Listbox', { items: [
      { id: 'apple', textValue: 'Apple' }, { id: 'груша', textValue: 'Pear' }, { id: 'слива', textValue: 'Red plum' },
    ] });
    const focused: string[] = [];
    const elements = ['apple', 'груша', 'слива'].map((key) => ({
      id: controller.parts.item.getProps(key).id, getAttribute: () => key, focus: () => focused.push(key),
    }));
    expect(elements[1]!.id).not.toBe(elements[2]!.id);
    const currentTarget = { getRootNode: () => ({ querySelectorAll: () => elements }) };
    const highlights: unknown[] = [];
    controller.subscribe((state) => highlights.push(state.highlightedItem), { emitInitial: false });
    const type = (item: string, key: string) =>
      controller.parts.item.getProps(item).on?.keydown?.({ type: 'keydown', key, currentTarget });
    type('apple', 'r');
    expect(focused).toEqual(['слива']);
    controller.parts.item.getProps('apple').on?.click?.({ type: 'click' });
    type('apple', 'r');
    expect(focused).toEqual(['слива', 'слива']);
    expect(highlighted()).toBe('слива');
    expect(highlights).toEqual(['слива']);
    type('слива', 'z');
    expect(focused).toHaveLength(2);
    controller.destroy();
  });

  it('focuses the match by its id when the app replaced its data-value', () => {
    const { controller, press } = setup('Listbox');
    const banana = { id: controller.parts.item.getProps('banana').id, getAttribute: () => 'fruit-banana', focus: vi.fn() };
    const root = { querySelectorAll: () => [banana], getElementById: (id: string) => (id === banana.id ? banana : null) };
    press('b', { currentTarget: { getRootNode: () => root } });
    expect(banana.focus).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('focuses nothing when a subscriber disables the match as it is highlighted', () => {
    const { controller, press, highlighted } = setup('Listbox');
    const focus = vi.fn();
    const id = controller.parts.item.getProps('banana').id;
    const root = { getElementById: () => ({ focus }), querySelectorAll: () => [{ id, getAttribute: () => 'banana', focus }] };
    controller.subscribe((state) => {
      if (state.highlightedItem === 'banana') controller.actions.setItemDisabled('banana', true);
    }, { emitInitial: false });
    press('b', { currentTarget: { getRootNode: () => root } });
    expect(highlighted()).not.toBe('banana');
    expect(focus).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('starts a new search after an item is clicked', () => {
    const { controller, press, highlighted } = setup('Listbox');
    press('c');
    controller.parts.item.getProps('apple').on?.click?.({ type: 'click' });
    pressAt(controller, 'apple', 'b');
    expect(highlighted()).toBe('banana');
    controller.destroy();
  });
});

describe.each(['Select', 'Listbox'] as const)('%s typeahead with spaces and special letters', (primitive) => {
  const cities = ['Amsterdam', 'New Mexico', 'New York', 'İzmir', 'İstanbul'].map((label) => ({ id: label, textValue: label }));

  it('takes a space into the prefix only while an item matches it', () => {
    const { controller, type, press, wait, highlighted } = setup(primitive, { items: cities, defaultValue: 'Amsterdam' });
    if (primitive === 'Select') controller.actions.setOpen(true);
    type('new y');
    expect(highlighted()).toBe('New York');
    expect(controller.state.value).toBe('Amsterdam');
    press(' ');
    expect(controller.state.value).toBe('New York');
    wait(1_000);
    if (primitive === 'Select') controller.actions.setOpen(true);
    type('new');
    wait(501);
    press(' ');
    expect(controller.state.value).toBe('New York');
    controller.destroy();
  });

  it('cycles on a letter whose lower case is two characters', () => {
    const { controller, type, highlighted } = setup(primitive, { items: cities, defaultValue: 'Amsterdam' });
    type('İ');
    expect(highlighted()).toBe('İzmir');
    type('İ');
    expect(highlighted()).toBe('İstanbul');
    controller.destroy();
  });
});

describe('Select typeahead and the popup', () => {
  it('moves the highlight of a closed Select without opening or choosing', () => {
    const onOpenChange = vi.fn();
    const onValueChange = vi.fn();
    const { controller, type, press, highlighted } = setup('Select', { onOpenChange, onValueChange });
    type('ch');
    expect(controller.state.open).toBe(false);
    expect(highlighted()).toBe('cherry');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onValueChange).not.toHaveBeenCalled();

    controller.actions.setOpen(true);
    expect(controller.parts.trigger.getProps().aria?.activedescendant).toBe(controller.parts.item.getProps('cherry').id);
    press('Enter');
    expect(controller.state).toMatchObject({ value: 'cherry', open: false });
    controller.destroy();
  });

  it('starts a new search once the popup closes', () => {
    const { controller, press, highlighted } = setup('Select', { defaultOpen: true });
    press('c');
    press('Escape');
    press('b');
    expect(highlighted()).toBe('banana');
    controller.destroy();
  });
});

describe('other selection primitives', () => {
  it('leaves characters typed at a Combobox input or a radio item alone', () => {
    const combobox = createComboboxController({ items: FRUITS }, { scopeId: 'combobox' });
    const radios = createRadioGroupController({ items: FRUITS, defaultValue: 'apple' }, { scopeId: 'radios' });
    const preventDefault = vi.fn();
    const event = { type: 'keydown', key: 'b', preventDefault };
    combobox.parts.input.getProps().on?.keydown?.(event);
    radios.parts.itemControl.getProps('apple').on?.keydown?.(event);
    expect(combobox.state.highlightedItem).toBe('apple');
    expect(radios.state.focusedItem).toBe('apple');
    expect(preventDefault).not.toHaveBeenCalled();
    combobox.destroy();
    radios.destroy();
  });
});
