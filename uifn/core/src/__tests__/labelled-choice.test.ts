import { describe, expect, it, vi } from 'vitest';
import { createCheckboxController } from '../primitives/checkbox';
import { createRadioGroupController } from '../primitives/radio-group';

const env = { scopeId: 'test-choice' };
const change = (checked: boolean) => ({ type: 'change', currentTarget: { checked } });

describe('the native input of Checkbox and RadioGroup', () => {
  it('brings its change to the controller, once', () => {
    const onCheckedChange = vi.fn();
    const checkbox = createCheckboxController({ onCheckedChange }, env);
    checkbox.parts.hiddenInput.getProps().on!.change!(change(true));
    checkbox.parts.hiddenInput.getProps().on!.change!(change(true));
    expect(checkbox.getState().checked).toBe(true);
    expect(onCheckedChange.mock.calls).toEqual([[true]]);

    const onValueChange = vi.fn();
    const radio = createRadioGroupController({ items: ['a', 'b'], defaultValue: 'a', onValueChange }, env);
    radio.parts.hiddenInput.getProps('b').on!.change!(change(true));
    expect(radio.getState().value).toBe('b');
    expect(onValueChange.mock.calls).toEqual([['b']]);
  });

  it('unchecks an indeterminate checkbox, as a click on the box does', () => {
    const checkbox = createCheckboxController({ defaultChecked: 'indeterminate' }, env);
    checkbox.parts.hiddenInput.getProps().on!.change!(change(false));
    expect(checkbox.getState().checked).toBe(false);
    checkbox.actions.reset();
    expect(checkbox.getState().checked).toBe('indeterminate');
  });

  it('cancels the click of a read-only control', () => {
    const preventDefault = vi.fn();
    createCheckboxController({}, env).parts.hiddenInput.getProps().on!.click!({ type: 'click', preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    createCheckboxController({ readOnly: true }, env).parts.hiddenInput.getProps().on!.click!({ type: 'click', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('leaves a disabled radio item out of the form and the choice', () => {
    const onValueChange = vi.fn();
    const radio = createRadioGroupController({ items: ['a', { value: 'b', disabled: true }], defaultValue: 'a', nullable: true, onValueChange }, env);
    const [a, b] = ['a', 'b'].map((key) => radio.parts.hiddenInput.getProps(key));
    expect([a!.disabled, b!.disabled]).toEqual([false, true]);
    const preventDefault = vi.fn();
    b!.on!.click!({ type: 'click', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    b!.on!.change!(change(true));
    expect(radio.getState().value).toBe('a');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('reports a reset of a controlled checkbox once', () => {
    const onCheckedChange = vi.fn();
    const checkbox = createCheckboxController({ checked: true, onCheckedChange }, env);
    checkbox.actions.reset();
    expect(onCheckedChange.mock.calls).toEqual([[false]]);
  });
});
