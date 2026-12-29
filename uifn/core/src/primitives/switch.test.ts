import { describe, expect, it, vi } from 'vitest';
import { createSwitchController } from './controllers';
import { createSwitchRuntime } from './switch';

describe('switch primitive', () => {
  it('toggles checked state and serializes form values', () => {
    const machine = createSwitchRuntime({
      name: 'alerts',
      defaultChecked: false,
      value: 'on',
    });

    machine.actions.toggle();
    expect(machine.state.checked).toBe(true);
    expect(machine.state.ariaChecked).toBe('true');
    expect(machine.state.pressed).toBe(true);
    expect(machine.actions.getFormValue()).toEqual({ alerts: 'on' });
  });

  it('ignores disabled interactions', () => {
    const machine = createSwitchRuntime({
      disabled: true,
      defaultChecked: false,
    });

    machine.actions.toggle();
    expect(machine.state.checked).toBe(false);
    expect(machine.state.lastError?.code).toBe('UIFN_ERR_DISABLED_INTERACTION');
  });

  it('keeps controlled checked state stable until syncChecked is applied', () => {
    const onCheckedChange = vi.fn();
    const machine = createSwitchRuntime({
      checked: false,
      name: 'alerts',
      onCheckedChange,
    });

    machine.actions.toggle();
    expect(onCheckedChange).toHaveBeenCalledWith(true);
    expect(machine.state.checked).toBe(false);
    expect(machine.actions.getFormValue()).toEqual({});

    machine.actions.syncChecked(true);
    expect(machine.state.checked).toBe(true);
    expect(machine.state.ariaChecked).toBe('true');
    expect(machine.state.pressed).toBe(true);
  });

  it('names the control with the label part, which renders as a span and has no for', () => {
    const { control, label } = createSwitchController({}, { scopeId: 'alerts' }).parts;
    const labelProps = label.getProps();

    expect(labelProps.id).toBeTruthy();
    expect(control.getProps().aria?.labelledby).toBe(labelProps.id);
    expect(labelProps.attributes?.for).toBeUndefined();
    expect(control.getProps({ aria: { labelledby: 'app-heading' } }).aria?.labelledby).toBe('app-heading');
  });

  it.each([
    ['an aria group label', { aria: { label: 'Email alerts' } }],
    ['a flat aria-label', { 'aria-label': 'Email alerts' }],
    ['a flat aria-labelledby', { 'aria-labelledby': 'app-heading' }],
    ['an aria-label in attributes', { attributes: { 'aria-label': 'Email alerts' } }],
    ['an aria-labelledby in attributes', { attributes: { 'aria-labelledby': 'app-heading' } }],
  ])('leaves the generated reference out for %s', (_source, userProps) => {
    const { control } = createSwitchController({}, { scopeId: 'alerts' }).parts;
    expect(control.getProps(userProps).aria).not.toHaveProperty('labelledby');
  });

  it.each([
    ['blank in the aria group', { aria: { label: ' ' } }],
    ['blank in a flat prop', { 'aria-label': ' ' }],
    ['blank in attributes', { attributes: { 'aria-label': ' ' } }],
    ['undefined', { 'aria-label': undefined, 'aria-labelledby': undefined }],
  ])('keeps the generated reference for a name that is %s', (_source, userProps) => {
    const { control, label } = createSwitchController({}, { scopeId: 'alerts' }).parts;
    expect(control.getProps(userProps).aria?.labelledby).toBe(label.getProps().id);
  });
});
