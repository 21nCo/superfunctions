import { describe, expect, it, vi } from 'vitest';
import {
  createCheckboxGroupController,
  createComboboxController,
  createListboxController,
  createRadioGroupController,
  createSegmentGroupController,
  createSelectController,
  type UIFnSelectionValue,
} from '../primitives';

const single = [
  ['Select', createSelectController],
  ['Combobox', createComboboxController],
  ['RadioGroup', createRadioGroupController],
] as const;

describe.each(single)('%s: new items and a new value in one update', (name, create) => {
  const start = (nullable: boolean, value: UIFnSelectionValue = 'berlin') => {
    const onValueChange = vi.fn();
    const controller = create(
      { items: ['berlin', 'munich'], value, nullable, onValueChange },
      { scopeId: `items-and-value-${name}` },
    );
    return { controller, onValueChange };
  };

  it.each([true, false])('keeps the value the app supplies when the old choice is gone (nullable: %s)', (nullable) => {
    const { controller, onValueChange } = start(nullable);
    const seen: UIFnSelectionValue[] = [];
    controller.subscribe((state) => seen.push(state.value));
    seen.length = 0; // subscribe() reports the current state first
    controller.update({ items: ['paris', 'lyon'], value: 'lyon' });
    expect(controller.state).toMatchObject({ value: 'lyon', visibleItems: ['paris', 'lyon'] });
    expect(controller.state.requestedValue).toBeUndefined();
    expect(new Set(seen)).toEqual(new Set(['lyon']));
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('keeps a disabled item the app supplies, as a value on its own does', () => {
    const { controller, onValueChange } = start(true);
    controller.update({ items: ['paris', { value: 'lyon', disabled: true }], value: 'lyon' });
    expect(controller.state.value).toBe('lyon');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('reports nothing when the app clears a nullable value together with new items', () => {
    const { controller, onValueChange } = start(true);
    controller.update({ items: ['paris', 'lyon'], value: null });
    expect(controller.state.value).toBeNull();
    expect(controller.state.requestedValue).toBeUndefined();
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it.each([
    { nullable: true, repaired: null },
    { nullable: false, repaired: 'paris' },
  ])('repairs a missing choice when no value is supplied (nullable: $nullable)', ({ nullable, repaired }) => {
    const { controller, onValueChange } = start(nullable);
    controller.update({ items: ['paris', 'lyon'] });
    expect(onValueChange.mock.calls).toEqual([[repaired]]);
    expect(controller.state).toMatchObject({ value: 'berlin', requestedValue: repaired });
  });

  it.each([
    { nullable: true, value: 'rome', repaired: null },
    { nullable: false, value: 'rome', repaired: 'paris' },
    { nullable: false, value: null, repaired: 'paris' },
  ])('repairs the old choice when $value cannot be chosen (nullable: $nullable)', ({ nullable, value, repaired }) => {
    const { controller, onValueChange } = start(nullable);
    controller.update({ items: ['paris', 'lyon'], value });
    expect(onValueChange.mock.calls).toEqual([[repaired]]);
    expect(controller.state).toMatchObject({ value, pendingSequence: 1, settledSequence: 1 });
    expect(controller.state.requestedValue).toBeUndefined();
  });

  it('reports nothing for an unknown value while the old choice is still there', () => {
    const { controller, onValueChange } = start(true);
    controller.update({ items: ['berlin', 'paris'], value: 'rome' });
    expect(controller.state.value).toBe('rome');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('keeps what the user picked through a later update without a value', () => {
    const { controller, onValueChange } = start(true);
    controller.actions.select('munich');
    expect(onValueChange.mock.calls).toEqual([['munich']]);
    controller.update({ items: ['munich', 'paris'], value: 'munich' });
    controller.update({ items: ['paris', 'munich', 'lyon'] });
    controller.update({ disabled: true });
    expect(controller.state.value).toBe('munich');
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });

  it.each([
    { from: false, to: true, reported: [] },
    { from: true, to: false, reported: [[null]] },
  ])('reads an empty value by the nullable of the same update ($from to $to)', ({ from, to, reported }) => {
    const { controller, onValueChange } = start(from);
    controller.update({ items: ['paris', 'lyon'], value: null, nullable: to });
    expect(controller.state.value).toBeNull();
    expect(onValueChange.mock.calls).toEqual(reported);
  });

  it('never publishes an empty value beside the old nullable', () => {
    const { controller } = start(false);
    const seen: unknown[] = [];
    controller.subscribe((state) => seen.push([state.value, state.nullable]));
    controller.update({ items: ['paris', 'lyon'], value: null, nullable: true });
    expect(seen[0]).toEqual(['berlin', false]);
    expect(seen).not.toContainEqual([null, false]);
    expect(seen.at(-1)).toEqual([null, true]);
  });

  it('publishes items and value once, so a value a subscriber supplies in answer stays', () => {
    const { controller, onValueChange } = start(true);
    const seen: UIFnSelectionValue[] = [];
    controller.subscribe((state) => {
      seen.push(state.value);
      if (state.value === 'paris') controller.update({ value: 'lyon' });
    });
    controller.update({ items: ['paris', 'lyon'], value: 'paris' });
    expect(seen).toEqual(['berlin', 'paris', 'lyon']);
    expect(controller.state.value).toBe('lyon');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it.each([
    { from: false, supplied: null, to: true, answer: { value: 'paris', nullable: false }, end: false },
    { from: true, supplied: 'paris', to: false, answer: { nullable: true }, end: true },
  ])('keeps the nullable a subscriber supplies in answer to $supplied (nullable: $from to $to)', (
    { from, supplied, to, answer, end },
  ) => {
    const { controller, onValueChange } = start(from);
    let answered = false;
    controller.subscribe((state) => {
      if (answered || state.value !== supplied || state.nullable !== to) return;
      answered = true;
      controller.update(answer);
    });
    controller.update({ items: ['paris', 'lyon'], value: supplied, nullable: to });
    expect(answered).toBe(true);
    expect(controller.state).toMatchObject({ value: 'paris', nullable: end });
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('ignores a value older than the last request and repairs the missing choice', () => {
    const { controller, onValueChange } = start(true);
    controller.actions.select('munich');
    controller.update({ items: ['paris', 'lyon'], value: 'lyon', syncSequence: 0 });
    expect(onValueChange.mock.calls).toEqual([['munich'], [null]]);
    expect(controller.state).toMatchObject({ value: 'berlin', staleSyncCount: 1 });
  });

  it('accepts a value that answers the last request', () => {
    const { controller, onValueChange } = start(true);
    controller.actions.select('munich');
    controller.update({ items: ['paris', 'lyon'], value: 'lyon', syncSequence: 1 });
    expect(controller.state).toMatchObject({ value: 'lyon', settledSequence: 1, staleSyncCount: 0 });
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });
});

describe('a list with several choices', () => {
  it.each([
    ['Listbox', createListboxController],
    ['CheckboxGroup', createCheckboxGroupController],
  ] as const)('%s keeps the values supplied with new items', (name, create) => {
    const onValueChange = vi.fn();
    const controller = create(
      { items: ['a', 'b'], multiple: true, value: ['a'], onValueChange },
      { scopeId: `items-and-values-${name}` },
    );
    controller.update({ items: ['c', 'd'], value: ['c', 'd'] });
    expect(controller.state.selectedKeys).toEqual(['c', 'd']);
    // One of the supplied values is in the list, so it stands and the missing one stays as supplied.
    controller.update({ items: ['e', 'f'], value: ['e', 'later'] });
    expect(controller.state.selectedKeys).toEqual(['e', 'later']);
    controller.update({ items: ['g'], value: [] });
    expect(controller.state.selectedKeys).toEqual([]);
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

describe('a Combobox filter that makes a request while the new items are read', () => {
  it('makes a value with the earlier sequence stale', () => {
    let request = false;
    const controller = createComboboxController({
      items: ['berlin', 'munich'],
      value: 'berlin',
      inputValue: 'x',
      onValueChange: () => {},
      filter: () => {
        if (request) {
          request = false;
          controller.actions.setValue('lyon');
        }
        return true;
      },
    }, { scopeId: 'items-and-value-filter' });
    request = true;
    controller.update({ items: ['berlin', 'paris', 'lyon'], value: 'paris', syncSequence: 0 });
    expect(controller.state).toMatchObject({ value: 'berlin', requestedValue: 'lyon', staleSyncCount: 1 });
  });

  it('keeps a request made while the accepted value is about to be published', () => {
    const onValueChange = vi.fn();
    let passes = 0;
    let requestOnPass = -1;
    const controller = createComboboxController({
      items: ['berlin'],
      value: 'berlin',
      inputValue: 'x',
      onValueChange,
      filter: (item) => {
        // The first item starts a new pass over the list.
        if (item.id === 'paris') passes += 1;
        if (passes === requestOnPass) {
          requestOnPass = -1;
          controller.actions.setValue('lyon');
        }
        return true;
      },
    }, { scopeId: 'items-and-value-second-pass' });
    requestOnPass = 2;
    controller.update({ items: ['paris', 'lyon'], value: 'paris', syncSequence: 0 });
    expect(requestOnPass).toBe(-1);
    expect(controller.state).toMatchObject({ value: 'berlin', requestedValue: 'lyon', pendingSequence: 1, staleSyncCount: 1 });
    expect(onValueChange.mock.calls).toEqual([['lyon']]);
  });
});

describe('an uncontrolled control', () => {
  it('takes a value supplied with new items', () => {
    const onValueChange = vi.fn();
    const controller = createSelectController(
      { items: ['berlin'], defaultValue: 'berlin', onValueChange },
      { scopeId: 'items-and-value-uncontrolled' },
    );
    controller.update({ items: ['paris', 'lyon'], value: 'lyon' });
    expect(controller.state.value).toBe('lyon');
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

describe.each([
  ['RadioGroup', createRadioGroupController, 'itemControl'],
  ['SegmentGroup', createSegmentGroupController, 'item'],
] as const)('%s with a value the app sets', (_name, create, part) => {
  const cities = (...keys: string[]) => keys.map((value) => ({ value, label: value }));

  it('has its Tab stop on that choice', () => {
    const controller = create({ items: cities('berlin', 'paris'), value: 'berlin' }, { scopeId: 'cities' });
    const parts = controller.parts as unknown as Record<string, { getProps(key: string): { tabIndex?: number } }>;
    const stops = () => controller.state.items.map((item) => item.id).filter((key) => parts[part]!.getProps(key).tabIndex === 0);
    expect(stops()).toEqual(['berlin']);

    controller.update({ value: 'paris' });
    expect(stops()).toEqual(['paris']);

    controller.update({ items: cities('paris', 'lyon', 'nice'), value: 'lyon' });
    expect(stops()).toEqual(['lyon']);

    controller.update({ value: 'nice' });
    expect(stops()).toEqual(['nice']);
    controller.destroy();
  });
});
