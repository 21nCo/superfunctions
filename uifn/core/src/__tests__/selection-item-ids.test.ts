import { describe, expect, it, vi } from 'vitest';
import { createUIFnEnvironment, createUIFnSelectionPrimitiveController } from '../index';
import type { UIFnPartEvent, UIFnPartProps } from '../parts';
import {
  createComboboxController,
  createCommandController,
  createListboxController,
  createSelectController,
} from '../primitives';

function press(part: UIFnPartProps, key: string, event: Partial<UIFnPartEvent> = {}) {
  const preventDefault = vi.fn();
  part.on?.keydown?.({ type: 'keydown', key, preventDefault, ...event });
  return preventDefault;
}

it('finds items by typing through the public selection controller', () => {
  let now = 1_000;
  const controller = createUIFnSelectionPrimitiveController({
    primitive: 'Listbox',
    slug: 'listbox',
    anatomy: ['item'],
    itemPart: 'item',
    itemRole: 'option',
    typeahead: true,
  }, { items: ['Apple', 'Banana'] }, { scopeId: 'selection', now: () => now });
  expect(press(controller.parts.item.getProps('Apple'), 'b')).toHaveBeenCalledOnce();
  expect(controller.state.highlightedItem).toBe('Banana');
  now += 1_000;
  expect(controller.actions.handleKeyDown('a')).toBe('Apple');
  expect(controller.state.highlightedItem).toBe('Apple');
  controller.destroy();
});

describe('selection item ids', () => {
  const idsOf = (keys: readonly string[]) => {
    const controller = createListboxController({ items: keys }, { scopeId: 'ids' });
    const ids = keys.map((key) => controller.parts.item.getProps(key).id);
    controller.destroy();
    return ids;
  };

  it.each([
    ['Cyrillic', ['груша', 'слива']],
    ['Chinese and Japanese', ['苹果', 'りんご', 'item']],
    ['case', ['key', 'KEY', 'Key', 'BANANA', 'banana']],
    ['punctuation', ['a b', 'a-b', 'a/b', 'a_b']],
  ])('distinguishes keys that collide after normalizing %s', (_name, keys) => {
    expect(new Set(idsOf(keys)).size).toBe(keys.length);
  });

  it('preserves the existing ids for unambiguous tokens and canonical keys', () => {
    const keys = ['apple', 'New York', 'груша', 'KEY'];
    const ids = idsOf(keys);
    expect(ids).toEqual(keys.map((key) => idsOf([key])[0]));
    expect(ids[1]).toMatch(/-item-new-york$/);
    expect(ids[2]).toMatch(/-item-item$/);
    expect(idsOf(['key', 'KEY'])[0]).toBe(ids[3]);
  });

  it('updates the active descendant when another item with the same token joins', () => {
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

  it.each([
    ['Alt', false],
    ['AltGraph', true],
    [null, true],
  ] as const)('after %s, treats "/" as typed text: %s', (modifier, typed) => {
    const select = createSelectController({ items }, { scopeId: 'altgr' });
    const trigger = select.parts.trigger.getProps();
    if (modifier) press(trigger, modifier, held);
    expect(press(trigger, '/', held)).toHaveBeenCalledTimes(typed ? 1 : 0);
    expect(select.state.highlightedItem).toBe(typed ? 'slash' : 'home');
    expect(select.state.value).toBe('home');
    select.destroy();
  });

  it.each(['blur', 'Tab', 'AltGraph'] as const)('forgets a plain Alt press after %s', (boundary) => {
    const select = createSelectController({ items }, { scopeId: 'altgr' });
    const trigger = select.parts.trigger.getProps();
    press(trigger, 'Alt', held);
    if (boundary === 'blur') trigger.on?.blur?.({ type: 'blur' });
    else press(trigger, boundary, boundary === 'AltGraph' ? held : {});
    expect(press(trigger, '/', held)).toHaveBeenCalledOnce();
    expect(select.state.highlightedItem).toBe('slash');
    select.destroy();
  });

  it.each([
    [null, 'home'],
    ['Tab', 'slash'],
    ['AltGraph', 'slash'],
  ] as const)('remembers plain Alt in the public keydown action until %s', (boundary, expected) => {
    const select = createSelectController({ items }, { scopeId: 'action-altgr' });
    const preventDefault = vi.fn();
    select.actions.handleKeyDown('Alt', undefined, { type: 'keydown', altKey: true });
    if (boundary) {
      select.actions.handleKeyDown(boundary, undefined, { type: 'keydown', ...(boundary === 'AltGraph' ? held : {}) });
    }
    expect(select.actions.handleKeyDown('/', undefined, { type: 'keydown', preventDefault, ...held })).toBe(expected);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(select.state.highlightedItem).toBe(expected);
    expect(select.state.value).toBe('home');
    select.destroy();
  });
});

const cities = [{ id: 'ankara', textValue: 'Ankara' }, { id: 'isparta', textValue: 'Isparta' }];
const cityEnvironment = { scopeId: 'cities', locale: () => 'tr' };
const resolvedCityEnvironment = createUIFnEnvironment(cityEnvironment);

describe.each([
  ['plain', cityEnvironment],
  ['resolved', resolvedCityEnvironment],
  ['child', resolvedCityEnvironment.child('options')],
] as const)('selection locale with a %s environment', (_kind, env) => {
  it.each([
    [undefined, 'isparta'],
    ['en', 'ankara'],
  ])('uses the environment for typing unless given a component locale (%s)', (locale, highlighted) => {
    const select = createSelectController({ items: cities, locale }, env);
    press(select.parts.trigger.getProps(), 'ı');
    expect(select.state.highlightedItem).toBe(highlighted);
    select.destroy();
  });

  it.each([
    ['Combobox', createComboboxController],
    ['Command', createCommandController],
  ] as const)('%s uses the environment for the initial query and subsequent filtering', (_name, create) => {
    const controller = create({ items: cities, defaultInputValue: 'ı' }, env);
    expect(controller.state.visibleItems).toEqual(['isparta']);
    expect(controller.state.highlightedItem).toBe('isparta');
    controller.actions.setInputValue('a');
    controller.actions.setInputValue('ı');
    expect(controller.state.visibleItems).toEqual(['isparta']);
    controller.destroy();
  });
});

it('uses the environment for typing after an update removes the component locale', () => {
  const select = createSelectController({ items: cities, locale: 'en' }, resolvedCityEnvironment);
  select.update({ placeholder: 'Choose a city' });
  expect(select.state.locale).toBe('en');
  select.update({ locale: undefined });
  expect(select.state.locale).toBe('tr');
  press(select.parts.trigger.getProps(), 'ı');
  expect(select.state.highlightedItem).toBe('isparta');
  select.destroy();
});

it.each([
  ['Combobox', createComboboxController],
  ['Command', createCommandController],
] as const)('%s repairs its filter and focus when an update removes the component locale', (_name, create) => {
  const controller = create({ items: cities, locale: 'tr', defaultInputValue: 'ı' }, { scopeId: 'cities' });
  expect(controller.state.focusedItem).toBe('isparta');
  controller.update({ locale: undefined });
  expect(controller.state.locale).toBe('en');
  expect(controller.state.visibleItems).toEqual([]);
  expect(controller.state.focusedItem).toBeNull();
  expect(controller.state.highlightedItem).toBeNull();
  controller.destroy();
});

it('keeps the selection default when a resolved environment has no configured locale', () => {
  const env = createUIFnEnvironment({ scopeId: 'cities' });
  const select = createSelectController({ items: cities }, env);
  expect(env.getLocale()).toBe('en-US');
  expect(select.state.locale).toBe('en');
  select.destroy();
});

describe('Space during typeahead', () => {
  const items = ['Apple', 'New York', 'New Jersey'];
  const env = { scopeId: 'cities', now: () => 1_000 };
  const shortcuts = [
    ['Control+Shift', { ctrlKey: true, shiftKey: true }],
    ['Alt', { altKey: true }],
    ['Meta', { metaKey: true }],
    ['Control+AltGraph', { ctrlKey: true, altKey: true, altGraph: true }],
  ] as const;
  const createListbox = () => createListboxController({
    multiple: true,
    defaultValue: ['Apple'],
    items,
  }, env);
  const typeNew = (part: () => UIFnPartProps) => {
    for (const key of 'new') press(part(), key);
  };

  it.each([
    ['Control', { ctrlKey: true }, ['Apple', 'New York']],
    ...shortcuts.map(([name, modifier]) => [name, modifier, ['Apple']] as const),
    ['no modifier', {}, ['Apple']],
  ] as const)('Space with %s toggles a Listbox item only with Control alone', (name, modifier, selected) => {
    const listbox = createListbox();
    const item = () => listbox.parts.item.getProps(listbox.state.focusedItem ?? undefined);
    typeNew(item);
    expect(listbox.state.highlightedItem).toBe('New York');
    const prevented = press(item(), ' ', modifier);
    expect(listbox.state.value).toEqual(selected);
    if (name === 'no modifier') {
      expect(prevented).toHaveBeenCalledOnce();
    } else {
      expect(prevented).not.toHaveBeenCalled();
      if (name !== 'Control') expect(press(item(), ' ')).toHaveBeenCalledOnce();
    }
    if (name !== 'Control') {
      press(item(), 'j');
      expect(listbox.state.highlightedItem).toBe('New Jersey');
    }
    listbox.destroy();
  });

  it.each([
    ['Control', { ctrlKey: true }],
    ...shortcuts,
  ] as const)('leaves %s+Space available as a shortcut in an open Select', (_name, modifier) => {
    const select = createSelectController({ items, defaultOpen: true, defaultValue: 'Apple' }, env);
    const trigger = () => select.parts.trigger.getProps();
    typeNew(trigger);
    expect(select.state.highlightedItem).toBe('New York');
    expect(press(trigger(), ' ', modifier)).not.toHaveBeenCalled();
    expect(select.state.open).toBe(true);
    expect(select.state.value).toBe('Apple');
    expect(press(trigger(), ' ')).toHaveBeenCalledOnce();
    press(trigger(), 'j');
    expect(select.state.highlightedItem).toBe('New Jersey');
    select.destroy();
  });
});

describe.each([
  ['nothing typed', ''],
  ['a prefix with no Space continuation', 'b'],
] as const)('modified Space with %s', (_scenario, prefix) => {
  const items = ['Apple', 'Banana'];
  const env = { scopeId: 'space-shortcuts', now: () => 1_000 };
  const modifiers = [
    ['Control', { ctrlKey: true }],
    ['Alt', { altKey: true }],
    ['Meta', { metaKey: true }],
    ['Control+Shift', { ctrlKey: true, shiftKey: true }],
    ['Control+AltGraph', { ctrlKey: true, altKey: true, altGraph: true }],
  ] as const;

  it.each(modifiers)('leaves %s+Space uncancelled without choosing in Select', (_name, modifier) => {
    const select = createSelectController({ items, defaultOpen: true, defaultValue: 'Apple' }, env);
    if (prefix) press(select.parts.trigger.getProps(), prefix);
    for (const part of [select.parts.trigger.getProps(), select.parts.item.getProps('Banana')]) {
      expect(press(part, ' ', modifier)).not.toHaveBeenCalled();
      expect(select.state.value).toBe('Apple');
      expect(select.state.open).toBe(true);
    }
    expect(select.actions.handleKeyDown(' ', 'Banana', { type: 'keydown', ...modifier })).toBe('Banana');
    expect(select.state.value).toBe('Apple');
    expect(select.state.open).toBe(true);
    select.destroy();
  });

  it.each(modifiers)('allows %s+Space to toggle only on a multi-select Listbox item with Control alone', (name, modifier) => {
    for (const multiple of [false, true]) {
      const initialValue = multiple ? ['Apple'] : 'Apple';
      const listbox = createListboxController({ items, multiple, defaultValue: initialValue }, env);
      listbox.actions.highlightItem('Banana');
      if (prefix) press(listbox.parts.item.getProps('Banana'), prefix);
      expect(listbox.actions.handleKeyDown(' ', 'Banana', { type: 'keydown', ...modifier })).toBe('Banana');
      expect(listbox.state.value).toEqual(initialValue);
      expect(press(listbox.parts.item.getProps('Banana'), ' ', modifier)).not.toHaveBeenCalled();
      expect(listbox.state.value).toEqual(multiple && name === 'Control' ? ['Apple', 'Banana'] : initialValue);
      listbox.destroy();
    }
  });
});

it('ignores the native button click from modified Space and still accepts a pointer click', () => {
  const select = createSelectController({ items: ['Apple', 'Banana'], defaultOpen: true }, { scopeId: 'native-select' });
  const currentTarget = { tagName: 'BUTTON' };
  const trigger = select.parts.trigger.getProps();
  expect(press(trigger, ' ', { ctrlKey: true, currentTarget })).not.toHaveBeenCalled();
  trigger.on?.click?.({ type: 'click', currentTarget });
  expect(select.state.open).toBe(true);
  press(trigger, ' ', { altKey: true, currentTarget });
  trigger.on?.pointerdown?.({ type: 'pointerdown', currentTarget });
  trigger.on?.click?.({ type: 'click', currentTarget });
  expect(select.state.open).toBe(false);
  select.destroy();
});

it.each([
  ['BUTTON', 'button'],
  ['INPUT', 'button'],
  ['INPUT', 'submit'],
  ['INPUT', 'reset'],
  ['INPUT', 'image'],
])('toggles a multi-select Listbox %s type=%s once when Ctrl+Space also synthesizes a click', (tagName, type) => {
  const listbox = createListboxController({
    items: ['Apple', 'Banana'], multiple: true, defaultValue: ['Apple'],
  }, { scopeId: 'native-listbox' });
  const currentTarget = { tagName, type };
  const item = listbox.parts.item.getProps('Banana');
  expect(press(item, ' ', { ctrlKey: true, currentTarget })).not.toHaveBeenCalled();
  item.on?.click?.({ type: 'click', currentTarget });
  expect(listbox.state.value).toEqual(['Apple', 'Banana']);
  listbox.destroy();
});

it.each([
  { ctrlKey: true },
  { altKey: true },
  { metaKey: true },
  { ctrlKey: true, shiftKey: true },
])('ignores a native input button click from modified Space in a single-select Listbox (%o)', (modifier) => {
  const listbox = createListboxController({ items: ['Apple', 'Banana'], defaultValue: 'Apple' }, { scopeId: 'input-listbox' });
  const currentTarget = { tagName: 'INPUT', type: 'button' };
  const item = listbox.parts.item.getProps('Banana');
  expect(press(item, ' ', { ...modifier, currentTarget })).not.toHaveBeenCalled();
  item.on?.click?.({ type: 'click', currentTarget });
  expect(listbox.state.value).toBe('Apple');
  listbox.destroy();
});
