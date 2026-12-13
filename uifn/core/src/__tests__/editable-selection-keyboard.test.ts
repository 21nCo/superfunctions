import { describe, expect, it, vi } from 'vitest';
import { createComboboxController, createCommandController } from '../primitives';
import type { UIFnPartEvent } from '../parts';

const items = [{ value: 'apple', label: 'Apple' }, { value: 'banana', label: 'Banana' }];

const factories = [
  ['Command', createCommandController],
  ['Combobox', createComboboxController],
] as const;

function keydown(key: string): UIFnPartEvent & { readonly preventDefault: ReturnType<typeof vi.fn> } {
  return { key, preventDefault: vi.fn() } as unknown as UIFnPartEvent & { readonly preventDefault: ReturnType<typeof vi.fn> };
}

describe.each(factories)('editable %s keyboard', (_name, create) => {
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
    const controller = create({ items });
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
});
