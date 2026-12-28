import { describe, expect, it, vi } from 'vitest';
import { createSwitchController } from './controllers';

describe('Switch button activation', () => {
  it.each([' ', 'Enter'])('changes once for %j including the native click', (key) => {
    const onCheckedChange = vi.fn();
    const controller = createSwitchController({ onCheckedChange }, { scopeId: 'test-switch' });
    const control = controller.parts.control;
    expect(control.getProps().attributes?.type).toBe('button');
    const preventDefault = vi.fn();
    control.getProps().on?.keydown?.({ type: 'keydown', key, preventDefault });
    // A button clicks on Enter or on release of Space unless keydown was cancelled.
    if (!preventDefault.mock.calls.length) control.getProps().on?.click?.({ type: 'click' });
    expect(onCheckedChange.mock.calls).toEqual([[true]]);
    expect(controller.getState().checked).toBe(true);
    controller.destroy();
  });

  it('blocks changes while read-only and still accepts the app’s checked state', () => {
    const onCheckedChange = vi.fn();
    const controller = createSwitchController({ checked: false, readOnly: true, onCheckedChange }, { scopeId: 'test-switch' });
    const { control, hiddenInput } = controller.parts;
    control.getProps().on?.keydown?.({ type: 'keydown', key: ' ' });
    control.getProps().on?.click?.({ type: 'click' });
    hiddenInput.getProps().on?.change?.({ type: 'change' });
    controller.actions.setChecked(true);
    expect(controller.getState().checked).toBe(false);
    controller.update({ checked: true });
    expect(control.getProps().aria?.checked).toBe('true');
    expect(onCheckedChange).not.toHaveBeenCalled();
    controller.destroy();
  });
});
