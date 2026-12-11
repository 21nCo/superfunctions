import { describe, expect, it, vi } from 'vitest';
import { resolveUIFnDefaultPartContent, type UIFnSelectOptionsContent } from '../parts';
import { createSelectController } from './select';

const durations = [
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '60', label: '1 hour', disabled: true },
];

function nativeSelect(values: readonly string[], selected: readonly string[]) {
  const options = values.map((value) => ({ value, selected: selected.includes(value) }));
  return { options };
}

/** Options as the adapters render them: each carries its item key. */
function keyedSelect(entries: ReadonlyArray<readonly [key: string | undefined, value: string]>, selected: readonly (string | undefined)[]) {
  const options = entries.map(([key, value]) => ({
    value,
    selected: selected.includes(key),
    getAttribute: (name: string) => (name === 'data-uifn-key' ? key ?? null : null),
  }));
  return { options };
}

function changeEvent(target: ReturnType<typeof nativeSelect>) {
  return { type: 'change', currentTarget: target };
}

function optionsOf(controller: ReturnType<typeof createSelectController>): UIFnSelectOptionsContent {
  return resolveUIFnDefaultPartContent('Select', 'native', controller.getState()) as UIFnSelectOptionsContent;
}

describe('Select native part', () => {
  it('projects a labelled single select with the form attributes', () => {
    const select = createSelectController({ items: durations, name: 'duration', value: '30' }, { scopeId: 'sel-a' });
    const props = select.parts.native.getProps();
    const state = select.getState();
    expect(props.id).toBe(state.ids.native);
    expect(props.attributes).toMatchObject({ name: 'duration', required: false });
    expect(props.attributes?.multiple).toBe(false);
    expect(props.aria).toMatchObject({ labelledby: state.ids.label, invalid: false });
    expect(props.disabled).toBe(false);
  });

  it('projects multiple, disabled, required and invalid states', () => {
    // A required select with nothing chosen is invalid.
    const select = createSelectController({ items: durations, multiple: true, disabled: true, required: true, nullable: true }, { scopeId: 'sel-b' });
    const props = select.parts.native.getProps();
    expect(props.attributes).toMatchObject({ multiple: true, required: true });
    expect(props.disabled).toBe(true);
    expect(props.aria?.invalid).toBe(true);
  });

  it('selects the chosen option and calls onValueChange', () => {
    const onValueChange = vi.fn();
    const select = createSelectController({ items: durations, onValueChange }, { scopeId: 'sel-c' });
    const target = nativeSelect(['', '15', '30', '60'], ['30']);
    select.parts.native.getProps().on?.change?.(changeEvent(target) as never);
    expect(select.getState().selectedKeys).toEqual(['30']);
    expect(onValueChange).toHaveBeenCalledWith('30');

    // Choosing the empty option clears a nullable select.
    select.parts.native.getProps().on?.change?.(changeEvent(nativeSelect(['', '15', '30', '60'], [''])) as never);
    expect(select.getState().selectedKeys).toEqual([]);
  });

  it('selects every chosen option in multiple mode', () => {
    const onValueChange = vi.fn();
    const select = createSelectController({ items: durations, multiple: true, onValueChange }, { scopeId: 'sel-d' });
    const target = nativeSelect(['15', '30', '60'], ['15', '30']);
    select.parts.native.getProps().on?.change?.(changeEvent(target) as never);
    expect(select.getState().selectedKeys).toEqual(['15', '30']);
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });

  it('keeps the element on the committed value when the select is read-only', () => {
    const onValueChange = vi.fn();
    const select = createSelectController({ items: durations, value: '15', readOnly: true, onValueChange }, { scopeId: 'sel-e' });
    const target = nativeSelect(['15', '30', '60'], ['30']);
    select.parts.native.getProps().on?.change?.(changeEvent(target) as never);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(target.options.map((option) => option.selected)).toEqual([true, false, false]);
  });

  it('leaves the choice on the element until the change event ends while a controlled value is pending', async () => {
    vi.useFakeTimers();
    try {
      const onValueChange = vi.fn();
      const select = createSelectController({ items: durations, value: '15', onValueChange }, { scopeId: 'sel-p' });
      const target = nativeSelect(['15', '30', '60'], ['30']);
      select.parts.native.getProps().on?.change?.(changeEvent(target) as never);
      expect(onValueChange).toHaveBeenCalledWith('30');
      expect(target.options.map((option) => option.selected)).toEqual([false, true, false]);
      vi.runAllTimers();
      // The app kept its value: the element goes back to it.
      expect(target.options.map((option) => option.selected)).toEqual([true, false, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the hold on the element when an app callback throws during a controlled change', () => {
    vi.useFakeTimers();
    try {
      const select = createSelectController({ items: durations, value: '15', onValueChange: () => { throw new Error('app failure'); } }, { scopeId: 'sel-t' });
      const target = nativeSelect(['15', '30', '60'], ['30']);
      expect(() => select.parts.native.getProps().on?.change?.(changeEvent(target) as never)).toThrow('app failure');
      vi.runAllTimers();
      expect(target.options.map((option) => option.selected)).toEqual([true, false, false]);
      // Later syncs reach the element again.
      expect((target as unknown as Record<symbol, unknown>)[Symbol.for('uifn.nativeSelect.inChange')]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists one option per item, an optgroup per group and an empty option while nothing is chosen', () => {
    const select = createSelectController({
      groups: [
        { label: 'Short', options: [{ value: '15', label: '15 minutes' }] },
        { label: 'Long', options: [{ value: '60', label: '1 hour', disabled: true }] },
      ],
      nullable: true,
    }, { scopeId: 'sel-f' });
    expect(optionsOf(select)).toEqual({
      kind: 'select-options',
      options: [
        { kind: 'option', value: '', label: '', disabled: false, selected: true },
        { kind: 'optgroup', label: 'Short', options: [{ kind: 'option', key: '15', value: '15', label: '15 minutes', disabled: false, selected: false }] },
        { kind: 'optgroup', label: 'Long', options: [{ kind: 'option', key: '60', value: '60', label: '1 hour', disabled: true, selected: false }] },
      ],
    });
  });

  it('marks the selected options and leaves out the empty option when a chosen value cannot be cleared', () => {
    const nullable = createSelectController({ items: durations, value: '30' }, { scopeId: 'sel-n' });
    expect(optionsOf(nullable).options[0]).toMatchObject({ kind: 'option', value: '', selected: false });

    const single = createSelectController({ items: durations, value: '30', nullable: false }, { scopeId: 'sel-g' });
    const singleOptions = optionsOf(single).options;
    expect(singleOptions.map((option) => option.kind === 'option' && option.value)).toEqual(['15', '30', '60']);
    expect(singleOptions.filter((option) => option.kind === 'option' && option.selected)).toHaveLength(1);

    const multiple = createSelectController({ items: durations, multiple: true, value: ['15', '60'] }, { scopeId: 'sel-h' });
    expect(optionsOf(multiple).options.map((option) => option.kind === 'option' && option.selected)).toEqual([true, false, true]);
  });

  it('maps a change through the item key, so an item serialized as empty is not the empty option', () => {
    const items = [
      { value: 'none', serializedValue: '', label: 'None' },
      { value: 'a', serializedValue: 'first', label: 'A' },
      { value: 'b', serializedValue: 'second', label: 'B' },
    ];
    const select = createSelectController({ items, nullable: true }, { scopeId: 'sel-k' });
    const entries = [[undefined, ''], ['none', ''], ['a', 'first'], ['b', 'second']] as const;
    select.parts.native.getProps().on?.change?.(changeEvent(keyedSelect(entries, ['b'])) as never);
    expect(select.getState().selectedKeys).toEqual(['b']);
    select.parts.native.getProps().on?.change?.(changeEvent(keyedSelect(entries, ['none'])) as never);
    expect(select.getState().selectedKeys).toEqual(['none']);
    expect(optionsOf(select).options.map((option) => option.kind === 'option' && option.key)).toEqual([undefined, 'none', 'a', 'b']);
  });

  it('leads with a chosen empty option while the value matches no listed item', () => {
    const select = createSelectController({ items: durations, value: 'removed', nullable: false }, { scopeId: 'sel-r' });
    const [first] = optionsOf(select).options;
    expect(first).toMatchObject({ kind: 'option', value: '', selected: true });
  });

  it('keeps a value that cannot be cleared when the empty option is chosen', () => {
    const onValueChange = vi.fn();
    const select = createSelectController({ items: durations, value: '15', nullable: false, onValueChange }, { scopeId: 'sel-x' });
    const entries = [[undefined, ''], ['15', '15'], ['30', '30'], ['60', '60']] as const;
    const target = keyedSelect(entries, [undefined]);
    select.parts.native.getProps().on?.change?.(changeEvent(target) as never);
    expect(select.getState().selectedKeys).toEqual(['15']);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(target.options.map((option) => option.selected)).toEqual([false, true, false, false]);
  });
});
