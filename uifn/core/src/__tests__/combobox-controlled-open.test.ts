import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComboboxController } from '../primitives';

const items = [{ value: 'apple', label: 'Apple' }, { value: 'banana', label: 'Banana' }];

describe('Combobox with a controlled open state', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('asks the owner to close once when several handlers of one event close it', () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const combobox = createComboboxController({ items, open: true, onOpenChange }, { scopeId: 'test-combobox' });
    combobox.actions.setOpen(false);
    combobox.actions.handleKeyDown('Escape');
    expect(onOpenChange.mock.calls).toEqual([[false]]);
    combobox.destroy();
  });

  it('asks again on a later event when the owner kept it open', () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const combobox = createComboboxController({ items, open: true, onOpenChange }, { scopeId: 'test-combobox' });
    combobox.actions.setOpen(false);
    vi.runAllTimers();
    combobox.actions.handleKeyDown('Escape');
    expect(onOpenChange.mock.calls).toEqual([[false], [false]]);
    combobox.destroy();
  });

  it('asks again once the owner syncs its state', () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const combobox = createComboboxController({ items, open: true, onOpenChange }, { scopeId: 'test-combobox' });
    combobox.actions.setOpen(false);
    combobox.actions.syncOpen(true);
    combobox.actions.setOpen(false);
    expect(onOpenChange.mock.calls).toEqual([[false], [false]]);
    combobox.destroy();
  });
});
