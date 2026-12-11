import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  FieldContract,
  getFieldControlBinding,
  InputContract,
  resolveFieldControlInputs,
  TextareaContract,
  type FieldControlBinding,
} from './index';

const context = { scopeId: 'field-a' };

describe('field control binding', () => {
  it('reads the control id, name, state and describing ids from the field control part', () => {
    const control = FieldContract.getParts({ name: 'email', invalid: true, required: true, readOnly: true, disabled: true }, context).control;
    expect(getFieldControlBinding(control)).toEqual({
      id: 'field-a-field-control',
      name: 'email',
      disabled: true,
      readOnly: true,
      required: true,
      invalid: true,
      describedBy: 'field-a-field-description field-a-field-error',
      errorMessage: 'field-a-field-error',
    });
  });

  it('reports no describing ids once an adapter has pruned them', () => {
    const control = FieldContract.getParts({ invalid: true }, context).control;
    expect(control.aria).toMatchObject({ describedby: expect.any(String), errormessage: expect.any(String) });
    const binding = getFieldControlBinding({ ...control, aria: { ...control.aria, describedby: undefined, errormessage: undefined } });
    expect(binding.describedBy).toBeUndefined();
    expect(binding.errorMessage).toBeUndefined();
    expect(getFieldControlBinding(FieldContract.getParts({}, context).control))
      .toMatchObject({ invalid: false, required: false, readOnly: false, disabled: false });
    expect(Object.isFrozen(binding)).toBe(true);
  });

  it('combines a control’s own state with its field’s, keeping the control’s own name', () => {
    const field: FieldControlBinding = {
      id: 'f', name: 'field-name', disabled: false, readOnly: true, required: false, invalid: true,
    };
    expect(resolveFieldControlInputs({ field, name: 'own', required: true })).toMatchObject({
      name: 'own', disabled: false, readOnly: true, required: true, invalid: true,
    });
    expect(resolveFieldControlInputs({ field }).name).toBe('field-name');
    const own = { invalid: true };
    expect(resolveFieldControlInputs(own)).toBe(own);
    // A literal the field can overwrite is widened in the result type.
    const resolved = resolveFieldControlInputs({ field, disabled: false as const, rows: 3 });
    expectTypeOf(resolved.disabled).toEqualTypeOf<boolean | undefined>();
    expectTypeOf(resolved.rows).toEqualTypeOf<number>();
  });

  it.each([
    ['Input', InputContract],
    ['Textarea', TextareaContract],
  ] as const)('%s adopts the field binding as its control props', (_name, contract) => {
    const field: FieldControlBinding = {
      id: 'field-a-field-control',
      name: 'email',
      disabled: true,
      readOnly: true,
      required: true,
      invalid: true,
      describedBy: 'field-a-field-error',
      errorMessage: 'field-a-field-error',
    };
    const root = contract.getParts({ field }, { scopeId: 'control-a' }).root;
    expect(root.id).toBe('field-a-field-control');
    expect(root.aria).toMatchObject({ invalid: true, describedby: 'field-a-field-error', errormessage: 'field-a-field-error' });
    expect(root.attributes).toMatchObject({ name: 'email', required: true, readonly: true });
    expect(root.disabled).toBe(true);
    expect(contract.getState({ field })).toMatchObject({ disabled: true, readOnly: true, required: true, invalid: true });

    const standalone = contract.getParts({}, { scopeId: 'control-a' }).root;
    expect(standalone.id).toContain('control-a');
    expect(standalone.aria).toMatchObject({ invalid: false });
    expect((standalone.aria as Record<string, unknown>).describedby).toBeUndefined();
  });
});
