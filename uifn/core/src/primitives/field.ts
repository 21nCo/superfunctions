import { createUIFnPartId } from '../algorithms/id';
import type { UIFnPartProps } from '../parts';
import { defineUIFnStaticContract, freezeUIFnParts } from './static-contract';

export interface FieldProps {
  readonly name?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly required?: boolean;
  readonly invalid?: boolean;
}

export interface FieldState extends Required<Omit<FieldProps, 'name'>> {
  readonly status: 'valid' | 'invalid' | 'disabled';
}

export interface FieldContractParts {
  readonly root: UIFnPartProps;
  readonly label: UIFnPartProps;
  readonly control: UIFnPartProps;
  readonly description: UIFnPartProps;
  readonly error: UIFnPartProps;
  readonly requiredIndicator: UIFnPartProps;
}

export const FieldContract = defineUIFnStaticContract<FieldProps, FieldState, FieldContractParts>({
  kind: 'typed-static-contract', name: 'Field',
  anatomy: [
    { name: 'root', element: 'div', cardinality: 'one' },
    { name: 'label', element: 'label', cardinality: 'one' },
    { name: 'control', element: 'div', cardinality: 'one' },
    { name: 'description', element: 'div', cardinality: 'one' },
    { name: 'error', element: 'div', cardinality: 'one' },
    { name: 'requiredIndicator', element: 'span', cardinality: 'one' },
  ],
  getState(inputs) {
    const disabled = Boolean(inputs.disabled);
    const invalid = Boolean(inputs.invalid);
    return Object.freeze({ disabled, invalid, readOnly: Boolean(inputs.readOnly), required: Boolean(inputs.required), status: disabled ? 'disabled' : invalid ? 'invalid' : 'valid' });
  },
  getParts(inputs, context) {
    const state = this.getState(inputs);
    const controlId = createUIFnPartId(context.scopeId, 'field', 'control');
    const descriptionId = createUIFnPartId(context.scopeId, 'field', 'description');
    const errorId = createUIFnPartId(context.scopeId, 'field', 'error');
    return freezeUIFnParts({
      root: { id: createUIFnPartId(context.scopeId, 'field', 'root'), data: { state: state.status, disabled: state.disabled } },
      label: { id: createUIFnPartId(context.scopeId, 'field', 'label'), attributes: { for: controlId }, data: { disabled: state.disabled } },
      control: {
        id: controlId,
        attributes: { name: inputs.name, readonly: state.readOnly, required: state.required },
        aria: { invalid: state.invalid, describedby: state.invalid ? `${descriptionId} ${errorId}` : descriptionId, errormessage: state.invalid ? errorId : undefined },
        data: { state: state.status }, disabled: state.disabled,
      },
      description: { id: descriptionId },
      error: { id: errorId, role: state.invalid ? 'alert' : undefined, hidden: !state.invalid },
      requiredIndicator: { aria: { hidden: true }, hidden: !state.required },
    });
  },
});

export type FieldContract = typeof FieldContract;

/**
 * What a field gives the control it labels: the control's id, its name, its
 * state and the ids that describe it. A control rendered inside the field
 * (Input or Textarea) adopts it through its `field` input, so the field's
 * label names it and the field's state reaches it without app-written ids.
 */
export interface FieldControlBinding {
  readonly id: string;
  readonly name?: string;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly invalid: boolean;
  /** Ids of the field's description and error, as rendered. */
  readonly describedBy?: string;
  readonly errorMessage?: string;
}

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

/**
 * Read a field's binding from its projected `control` part. Adapters pass the
 * part after their own reference pruning, so `describedBy` and `errorMessage`
 * name only the description and error parts that are rendered.
 */
export function getFieldControlBinding(control: UIFnPartProps): FieldControlBinding {
  const attributes = (control.attributes ?? {}) as Record<string, unknown>;
  const aria = (control.aria ?? {}) as Record<string, unknown>;
  return Object.freeze({
    id: String(control.id),
    name: optionalString(attributes.name),
    disabled: control.disabled === true,
    readOnly: attributes.readonly === true,
    required: attributes.required === true,
    invalid: aria.invalid === true || aria.invalid === 'true',
    describedBy: optionalString(aria.describedby),
    errorMessage: optionalString(aria.errormessage),
  });
}

/** The state inputs a field control shares with its field. */
export interface FieldControlInputs {
  readonly field?: FieldControlBinding;
  readonly name?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly required?: boolean;
  readonly invalid?: boolean;
}

/**
 * A control's own inputs combined with its field's: a flag set on either is
 * set, and the control's own name wins over the field's.
 */
export function resolveFieldControlInputs<TInputs extends FieldControlInputs>(inputs: TInputs): TInputs {
  const field = inputs.field;
  if (!field) return inputs;
  return {
    ...inputs,
    name: inputs.name ?? field.name,
    disabled: Boolean(inputs.disabled) || field.disabled,
    readOnly: Boolean(inputs.readOnly) || field.readOnly,
    required: Boolean(inputs.required) || field.required,
    invalid: Boolean(inputs.invalid) || field.invalid,
  };
}
