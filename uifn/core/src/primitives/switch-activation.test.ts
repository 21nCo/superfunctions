import { describe, expect, it, vi } from 'vitest';
import { createSwitchController } from './controllers';

describe('Switch button activation', () => {
  it('uses the latest readOnly setting for user input', () => {
    const onCheckedChange = vi.fn();
    const controller = createSwitchController({ onCheckedChange }, { scopeId: 'test-switch' });
    controller.update({ readOnly: true });
    controller.parts.control.getProps().on?.click?.({ type: 'click' });
    expect(controller.getState().checked).toBe(false);
    controller.update({ readOnly: false });
    controller.parts.control.getProps().on?.click?.({ type: 'click' });
    expect(onCheckedChange.mock.calls).toEqual([[true]]);
    controller.destroy();
  });

  it.each([' ', 'Enter'])('changes once for %j including the native click', (key) => {
    const onCheckedChange = vi.fn();
    const controller = createSwitchController({ onCheckedChange }, { scopeId: 'test-switch' });
    const control = controller.parts.control;
    expect(control.getProps().attributes?.type).toBe('button');
    const preventDefault = vi.fn();
    control.getProps().on?.keydown?.({ type: 'keydown', key, preventDefault, currentTarget: { tagName: 'BUTTON' } });
    // A button clicks on Enter or on release of Space unless keydown was cancelled.
    if (!preventDefault.mock.calls.length) control.getProps().on?.click?.({ type: 'click' });
    expect(onCheckedChange.mock.calls).toEqual([[true]]);
    expect(controller.getState().checked).toBe(true);
    controller.destroy();
  });

  it('activates a focusable non-button on Space with no native click', () => {
    const onCheckedChange = vi.fn();
    const controller = createSwitchController({ onCheckedChange }, { scopeId: 'test-switch' });
    const preventDefault = vi.fn();
    controller.parts.control.getProps().on?.keydown?.({
      type: 'keydown', key: ' ', preventDefault, currentTarget: { tagName: 'DIV' },
    });
    expect(onCheckedChange.mock.calls).toEqual([[true]]);
    expect(preventDefault).toHaveBeenCalledOnce();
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
