import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComboboxController, createCommandController, createSelectController } from '../primitives';
import type { UIFnPartEvent } from '../parts';

const items = [{ value: 'apple', label: 'Apple' }, { value: 'banana', label: 'Banana' }];

afterEach(() => { vi.useRealTimers(); });

const factories = [
  ['Command', (props: Parameters<typeof createCommandController>[0]) => createCommandController(props, { scopeId: 'test-command' })],
  ['Combobox', (props: Parameters<typeof createComboboxController>[0]) => createComboboxController(props, { scopeId: 'test-combobox' })],
] as const;

function keydown(key: string): UIFnPartEvent & { readonly preventDefault: ReturnType<typeof vi.fn> } {
  return { key, preventDefault: vi.fn() } as unknown as UIFnPartEvent & { readonly preventDefault: ReturnType<typeof vi.fn> };
}

describe.each(factories)('editable %s keyboard', (name, create) => {
  it('selects nothing at creation when nullable is unset', () => {
    const controller = create({ items });
    expect(controller.getState().value).toBeNull();
    expect(controller.getState().highlightedItem).toBe('apple');
    controller.destroy();
  });

  it('still selects the first item at creation when nullable is false', () => {
    const controller = create({ items, nullable: false });
    expect(controller.getState().value).toBe('apple');
    controller.destroy();
  });

  it('types Space in the input instead of choosing the highlighted item', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, onValueChange });
    const event = keydown(' ');
    controller.parts.input.getProps().on?.keydown?.(event);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(controller.getState().value).toBeNull();
    expect(event.preventDefault).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('chooses the highlighted item on Enter and cancels the key', () => {
    const controller = create({ items, open: true });
    const event = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(event);
    expect(controller.getState().value).toBe('apple');
    expect(event.preventDefault).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('leaves Enter uncancelled when nothing is highlighted', () => {
    const controller = create({ items: [] });
    const event = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('keeps options out of the Tab order and marks the highlighted one', () => {
    const controller = create({ items });
    const apple = controller.parts.item.getProps('apple');
    const banana = controller.parts.item.getProps('banana');
    expect([apple.tabIndex, banana.tabIndex]).toEqual([-1, -1]);
    expect([apple.data?.highlighted, banana.data?.highlighted]).toEqual([true, false]);
    controller.actions.handleKeyDown('ArrowDown');
    expect(controller.parts.item.getProps('banana').data?.highlighted).toBe(true);
    expect(controller.parts.item.getProps('apple').data?.highlighted).toBe(false);
    controller.destroy();
  });

  it('leaves Enter uncancelled when the focused option is filtered out, the control is read-only or IME is composing', () => {
    const filtered = create({ items, open: true, defaultInputValue: 'zzz' });
    const hidden = keydown('Enter');
    filtered.parts.input.getProps().on?.keydown?.(hidden);
    expect(hidden.preventDefault).not.toHaveBeenCalled();
    filtered.destroy();
    const readOnly = create({ items, open: true, readOnly: true });
    const locked = keydown('Enter');
    readOnly.parts.input.getProps().on?.keydown?.(locked);
    expect(locked.preventDefault).not.toHaveBeenCalled();
    readOnly.destroy();
    const composing = create({ items, open: true });
    const ime = { ...keydown('Enter'), isComposing: true } as ReturnType<typeof keydown>;
    composing.parts.input.getProps().on?.keydown?.(ime);
    expect(ime.preventDefault).not.toHaveBeenCalled();
    composing.destroy();
  });

  it('starts the highlight on an option its initial query shows', () => {
    const controller = create({ items, open: true, defaultInputValue: 'ban' });
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('puts the owner value back when a controlled edit is not synced by the end of the task', () => {
    vi.useFakeTimers();
    const controller = create({ items, inputValue: 'ap', onInputValueChange: vi.fn() });
    controller.actions.setInputValue('apx');
    expect(controller.parts.input.getProps().attributes?.value).toBe('apx');
    vi.runAllTimers();
    expect(controller.parts.input.getProps().attributes?.value).toBe('ap');
    controller.destroy();
  });

  it('schedules no rollback when a subscriber destroys the controller during a controlled edit', () => {
    vi.useFakeTimers();
    // Open already, so the edit makes no further state change after the subscriber has destroyed the controller.
    const controller = create({ items, defaultOpen: true, inputValue: 'ap', onInputValueChange: vi.fn() });
    let armed = false;
    controller.subscribe(() => { if (armed) controller.destroy(); });
    armed = true;
    controller.actions.setInputValue('apx');
    expect(() => vi.runAllTimers()).not.toThrow();
  });

  it('moves focus onto a shown option when the query changes', () => {
    const controller = create({ items, open: true, defaultInputValue: 'zzz' });
    expect(controller.getState().highlightedItem).toBeNull();
    controller.actions.setInputValue('ban');
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('repairs focus in the same update as the query, so a subscriber may destroy the controller on it', () => {
    const controller = create({ items, defaultOpen: true });
    let armed = false;
    controller.subscribe(() => { if (armed) controller.destroy(); });
    armed = true;
    expect(() => controller.actions.setInputValue('banana')).not.toThrow();
  });

  it('cancels Enter on the option already chosen only when it closes a popup', () => {
    const controller = create({ items, open: true, defaultValue: 'apple', defaultInputValue: 'Apple' });
    const event = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(event);
    // A Command keeps its list open, so the key does nothing there; a Combobox closes its popup.
    expect(event.preventDefault).toHaveBeenCalledTimes(name === 'Command' ? 0 : 1);
    controller.destroy();
  });

  it('selects nothing on an Enter that belongs to an IME composition', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, open: true, onValueChange });
    const ime = { ...keydown('Enter'), isComposing: true } as ReturnType<typeof keydown>;
    controller.parts.input.getProps().on?.keydown?.(ime);
    expect(onValueChange).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('names an active option only while the list is shown', () => {
    const controller = create({ items });
    const named = controller.parts.input.getProps().aria?.activedescendant;
    expect(Boolean(named)).toBe(controller.getState().open);
    controller.destroy();
  });

  it('keeps the typed text in a controlled input until the owner syncs it', () => {
    const onInputValueChange = vi.fn();
    const controller = create({ items, inputValue: 'ap', onInputValueChange });
    controller.actions.setInputValue('apx');
    expect(onInputValueChange).toHaveBeenCalledWith('apx');
    expect(controller.parts.input.getProps().attributes?.value).toBe('apx');
    controller.actions.syncInputValue('apx');
    expect(controller.parts.input.getProps().attributes?.value).toBe('apx');
    controller.actions.syncInputValue('owner');
    expect(controller.parts.input.getProps().attributes?.value).toBe('owner');
    controller.destroy();
  });

  it('chooses nothing on Enter while a controlled edit waits for its owner', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, inputValue: 'apple', defaultOpen: true, onValueChange });
    controller.actions.setInputValue('banana');
    const event = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(event);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    controller.actions.syncInputValue('banana');
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('keeps focus on a shown option when items arrive, the filter changes or the query resets', () => {
    const controller = create({ items: [], defaultInputValue: 'ban', defaultOpen: true });
    controller.actions.setItems(items);
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.update({ filter: (item) => item.id === 'apple' });
    expect(controller.getState().highlightedItem).toBe('apple');
    controller.update({ filter: undefined });
    controller.actions.setInputValue('zzz');
    expect(controller.getState().highlightedItem).toBeNull();
    controller.actions.reset();
    expect(controller.getState().inputValue).toBe('ban');
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('keeps an input value synced from a subscriber together with a new filter', () => {
    const controller = create({ items, inputValue: 'apple', defaultOpen: true });
    let armed = false;
    controller.subscribe(() => {
      if (!armed) return;
      armed = false;
      controller.update({ inputValue: 'banana', filter: (item) => item.id === 'banana' });
    });
    armed = true;
    controller.actions.setOpen(false);
    expect(controller.getState().inputValue).toBe('banana');
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('stops a value and filter update once a subscriber destroys the controller', () => {
    const controller = create({ items, value: null, defaultOpen: true });
    let armed = false;
    controller.subscribe(() => { if (armed) controller.destroy(); });
    armed = true;
    expect(() => controller.update({ value: 'banana', filter: (item) => item.id === 'banana' })).not.toThrow();
  });

  it('leaves Enter to the form when a non-nullable multi-select cannot remove its last option', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, multiple: true, nullable: false, defaultValue: ['apple'], open: true, onValueChange });
    expect(controller.getState().highlightedItem).toBe('apple');
    const last = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(last);
    expect(controller.getState().value).toEqual(['apple']);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(last.preventDefault).not.toHaveBeenCalled();
    // Adding another option still chooses it and cancels the key, and the first can then be toggled off.
    controller.actions.focusItem('banana');
    const add = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(add);
    expect(controller.getState().value).toEqual(['apple', 'banana']);
    expect(add.preventDefault).toHaveBeenCalledOnce();
    controller.actions.focusItem('apple');
    const remove = keydown('Enter');
    controller.parts.input.getProps().on?.keydown?.(remove);
    expect(controller.getState().value).toEqual(['banana']);
    expect(remove.preventDefault).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('runs no filter for the focus repair once a subscriber destroys the controller during an update', () => {
    const controller = create({ items, value: null, defaultInputValue: 'a', defaultOpen: true });
    let armed = false;
    let destroyed = false;
    controller.subscribe(() => { if (armed && !destroyed) { destroyed = true; controller.destroy(); } });
    armed = true;
    // The value sync filters the list before it publishes; only calls after the subscriber's teardown are counted.
    let callsAfterTeardown = 0;
    const filter = vi.fn(() => { if (destroyed) callsAfterTeardown += 1; return true; });
    expect(() => controller.update({ value: 'banana', filter })).not.toThrow();
    expect(destroyed).toBe(true);
    expect(callsAfterTeardown).toBe(0);
  });

  it('stops an update whose filter destroys the controller during the focus repair', () => {
    const controller = create({ items, defaultInputValue: 'a', defaultOpen: true });
    let destroyed = false;
    const filter = vi.fn(() => {
      if (!destroyed) { destroyed = true; controller.destroy(); }
      return true;
    });
    expect(() => controller.update({ locale: 'fr', filter })).not.toThrow();
    expect(destroyed).toBe(true);
  });

  it('stops an update that changes items and value once a subscriber destroys the controller on the items', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, value: null, defaultInputValue: 'a', defaultOpen: true, onValueChange });
    let armed = false;
    let destroyed = false;
    controller.subscribe(() => { if (armed && !destroyed) { destroyed = true; controller.destroy(); } });
    armed = true;
    let callsAfterTeardown = 0;
    const filter = vi.fn(() => { if (destroyed) callsAfterTeardown += 1; return true; });
    const cherry = [...items, { value: 'cherry', label: 'Cherry' }];
    // The new items publish first; the value sync and the focus repair after them must not run on the destroyed controller.
    expect(() => controller.update({ items: cherry, value: 'banana', inputValue: 'b', filter })).not.toThrow();
    expect(destroyed).toBe(true);
    expect(callsAfterTeardown).toBe(0);
    expect(onValueChange).not.toHaveBeenCalled();
    // A call made after the teardown is still refused.
    expect(() => controller.update({ value: 'apple' })).toThrow(/destroyed/);
  });

  it('calls the filter no more once it destroys the controller during the focus repair', () => {
    const controller = create({ items, defaultInputValue: 'a', defaultOpen: true });
    let destroyed = false;
    let callsAfterTeardown = 0;
    const filter = vi.fn(() => {
      if (destroyed) callsAfterTeardown += 1;
      else { destroyed = true; controller.destroy(); }
      return true;
    });
    expect(() => controller.update({ locale: 'fr', filter })).not.toThrow();
    expect(destroyed).toBe(true);
    expect(callsAfterTeardown).toBe(0);
  });

  it('reports no selection once the filter destroys the controller while the chosen label is matched', () => {
    const onValueChange = vi.fn();
    const onInputValueChange = vi.fn();
    let armed = false;
    let destroyed = false;
    let callsAfterTeardown = 0;
    const filter = vi.fn(() => {
      if (destroyed) callsAfterTeardown += 1;
      else if (armed) { destroyed = true; controller.destroy(); }
      return true;
    });
    const controller = create({ items, open: true, filter, onValueChange, onInputValueChange });
    armed = true;
    expect(() => controller.actions.select('banana')).not.toThrow();
    expect(destroyed).toBe(true);
    expect(callsAfterTeardown).toBe(0);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onInputValueChange).not.toHaveBeenCalled();
  });

  it('publishes no typed query once the filter destroys the controller while matching it', () => {
    const onInputValueChange = vi.fn();
    let armed = false;
    let destroyed = false;
    let callsAfterTeardown = 0;
    const filter = vi.fn(() => {
      if (destroyed) callsAfterTeardown += 1;
      else if (armed) { destroyed = true; controller.destroy(); }
      return true;
    });
    const controller = create({ items, open: true, filter, onInputValueChange });
    armed = true;
    expect(() => controller.actions.setInputValue('b')).not.toThrow();
    expect(destroyed).toBe(true);
    expect(callsAfterTeardown).toBe(0);
    expect(onInputValueChange).not.toHaveBeenCalled();
    expect(() => controller.actions.setInputValue('c')).toThrow(/destroyed/);
  });

  it('reports no opening once a subscriber destroys the controller as it opens', () => {
    const onOpenChange = vi.fn();
    const controller = create({ items, defaultOpen: false, onOpenChange });
    expect(controller.getState().open).toBe(false);
    let destroyedOpen = false;
    controller.subscribe((state) => {
      if (state.open && !destroyedOpen) { destroyedOpen = true; controller.destroy(); }
    }, { emitInitial: false });
    expect(() => controller.actions.setInputValue('b')).not.toThrow();
    expect(destroyedOpen).toBe(true);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('reports nothing more once onValueChange destroys the controller', () => {
    const onAnnouncement = vi.fn();
    const onInputValueChange = vi.fn();
    const controller = create({ items, open: true, onAnnouncement, onInputValueChange, onValueChange: () => controller.destroy() });
    expect(() => controller.actions.select('banana')).not.toThrow();
    expect(onAnnouncement).not.toHaveBeenCalled();
    expect(onInputValueChange).not.toHaveBeenCalled();
  });

  it('requests no reset value once a subscriber destroys the controller on the reset', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, value: 'banana', defaultValue: 'apple', onValueChange });
    let armed = false;
    controller.subscribe(() => { if (armed) controller.destroy(); });
    armed = true;
    expect(() => controller.actions.reset()).not.toThrow();
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('matches nothing more once a subscriber destroys the controller as a composition ends', () => {
    // No filter and a locale the collator rejects, so a built-in match after teardown would throw.
    const controller = create({ items, locale: 'en_US', defaultOpen: true });
    controller.actions.compositionStart();
    let destroyed = false;
    controller.subscribe((state) => {
      if (!state.composing && !destroyed) { destroyed = true; controller.destroy(); }
    }, { emitInitial: false });
    expect(() => controller.actions.compositionEnd('b')).not.toThrow();
    expect(destroyed).toBe(true);
  });

  it('reports no selection once a subscriber destroys the controller on its update', () => {
    const onValueChange = vi.fn();
    const onAnnouncement = vi.fn();
    const onInputValueChange = vi.fn();
    const controller = create({ items, open: true, onValueChange, onAnnouncement, onInputValueChange });
    let armed = false;
    controller.subscribe(() => { if (armed) controller.destroy(); });
    armed = true;
    expect(() => controller.actions.select('banana')).not.toThrow();
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onAnnouncement).not.toHaveBeenCalled();
    expect(onInputValueChange).not.toHaveBeenCalled();
  });

  it('moves focus to the next shown option when the focused one is removed', () => {
    const fruit = ['pear', 'plum', 'apple-one', 'apple-two', 'apple-three'].map((value) => ({ value, label: value }));
    const controller = create({ items: fruit, defaultInputValue: 'apple', defaultOpen: true });
    expect(controller.getState().highlightedItem).toBe('apple-one');
    controller.actions.setItems(fruit.filter((item) => item.value !== 'apple-one'));
    expect(controller.getState().highlightedItem).toBe('apple-two');
    controller.destroy();
  });

  it('moves focus onto the chosen option when its label becomes the query', () => {
    const controller = create({ items, defaultOpen: true });
    expect(controller.getState().highlightedItem).toBe('apple');
    controller.actions.select('banana');
    expect(controller.getState().inputValue).toBe('Banana');
    expect(controller.getState().highlightedItem).toBe('banana');
    controller.destroy();
  });

  it('leaves the Enter that confirms a WebKit composition to the IME', () => {
    const onValueChange = vi.fn();
    const controller = create({ items, defaultOpen: true, onValueChange });
    const event = { key: 'Enter', keyCode: 229, preventDefault: vi.fn() } as unknown as UIFnPartEvent & { readonly preventDefault: ReturnType<typeof vi.fn> };
    controller.parts.input.getProps().on?.keydown?.(event);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    controller.destroy();
  });
});

describe('closed Combobox destroyed by a subscriber during an edit', () => {
  it('opens nothing and reports nothing afterwards', () => {
    const onOpenChange = vi.fn();
    const onInputValueChange = vi.fn();
    const combobox = createComboboxController({ items, onOpenChange, onInputValueChange }, { scopeId: 'test-combobox' });
    let armed = false;
    combobox.subscribe(() => { if (armed) combobox.destroy(); });
    armed = true;
    expect(() => combobox.actions.setInputValue('apx')).not.toThrow();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onInputValueChange).not.toHaveBeenCalled();
  });
});

describe('non-editable selection defaults', () => {
  it('still starts a Select with items on its first enabled item', () => {
    const select = createSelectController({ items }, { scopeId: 'test-select' });
    expect(select.getState().value).toBe('apple');
    select.destroy();
  });
});

describe('closed Combobox', () => {
  it('chooses nothing on Enter while its list is hidden and leaves the key to the form', () => {
    const onValueChange = vi.fn();
    const combobox = createComboboxController({ items, onValueChange }, { scopeId: 'test-combobox' });
    const event = keydown('Enter');
    combobox.parts.input.getProps().on?.keydown?.(event);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    combobox.destroy();
  });
});

describe('TagsInput chips', () => {
  it('read the shown draft of a controlled field for Backspace and commit keys', async () => {
    const { createTagsInputController } = await import('../primitives');
    const tags = createTagsInputController({ defaultValue: ['red'], inputValue: '', onInputValueChange: vi.fn() } as never, { scopeId: 'test-tags-input' });
    tags.actions.setInputValue('written');
    tags.parts.input.getProps().on?.keydown?.(keydown('Backspace'));
    expect(tags.getState().selectedKeys).toEqual(['red']);
    tags.destroy();
  });

  it('leave unfinished IME text to the IME', async () => {
    const { createTagsInputController } = await import('../primitives');
    const tags = createTagsInputController({ defaultValue: ['red'] } as never, { scopeId: 'test-tags-input' });
    tags.actions.compositionStart();
    tags.actions.compositionUpdate('wri');
    const enter = { ...keydown('Enter'), isComposing: true } as ReturnType<typeof keydown>;
    tags.parts.input.getProps().on?.keydown?.(enter);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    expect(tags.getState().selectedKeys).toEqual(['red']);
    tags.destroy();
  });

  it('keep a roving tab stop after an initial query that matched none of them', async () => {
    const { createTagsInputController } = await import('../primitives');
    const tags = createTagsInputController({ defaultValue: ['red', 'blue'], defaultInputValue: 'zzz' } as never, { scopeId: 'test-tags-input' });
    const keys = tags.getState().items.map((item) => item.id);
    expect(keys.map((key) => tags.parts.item.getProps(key).tabIndex)).toContain(0);
    tags.destroy();
  });

  it('keep their roving tab stop', async () => {
    const { createTagsInputController } = await import('../primitives');
    const tags = createTagsInputController({ defaultValue: ['one', 'two'] } as never, { scopeId: 'test-tags-input' });
    const keys = tags.getState().items.map((item) => item.id);
    expect(keys.map((key) => tags.parts.item.getProps(key).tabIndex)).toContain(0);
    tags.destroy();
  });
});

// A Combobox reads its inputs live (a Command copies them when it is created).
describe('Combobox live inputs', () => {
  it('reads no filter once a locale getter destroys the controller during an update', () => {
    let destroyed = false;
    let readsAfterTeardown = 0;
    const filter = () => true;
    // Adapters pass live inputs, so the filter is read again on each recompute.
    const inputs = {
      items,
      defaultInputValue: 'a',
      defaultOpen: true,
      get filter() { if (destroyed) readsAfterTeardown += 1; return filter; },
    };
    const controller = createComboboxController(inputs, { scopeId: 'test-combobox' });
    const next = {
      get locale() {
        if (!destroyed) { destroyed = true; controller.destroy(); }
        return 'fr';
      },
    };
    expect(() => controller.update(next)).not.toThrow();
    expect(destroyed).toBe(true);
    expect(readsAfterTeardown).toBe(0);
  });

  it('reads no default input once its filter destroys the controller during a reset', () => {
    let destroyed = false;
    let armed = false;
    let readsAfterTeardown = 0;
    const inputs = {
      items,
      defaultValue: 'apple',
      defaultOpen: true,
      get defaultInputValue() { if (destroyed) readsAfterTeardown += 1; return ''; },
      filter: () => {
        if (armed && !destroyed) { destroyed = true; controller.destroy(); }
        return true;
      },
    };
    const controller = createComboboxController(inputs, { scopeId: 'test-combobox' });
    controller.actions.setInputValue('a');
    armed = true;
    expect(() => controller.actions.reset()).not.toThrow();
    expect(destroyed).toBe(true);
    expect(readsAfterTeardown).toBe(0);
  });
});
