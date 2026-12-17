import type { UIFnPartProps } from '../parts';

// Side-effect free: controls import these helpers without pulling in the Field contract.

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

/** A control's inputs after combining them with its field's: the shared state is widened to what either side may set. */
export type ResolvedFieldControlInputs<TInputs extends FieldControlInputs> =
  Omit<TInputs, 'name' | 'disabled' | 'readOnly' | 'required' | 'invalid'> & Omit<FieldControlInputs, 'field'>;

/**
 * A control's own inputs combined with its field's: a flag set on either is
 * set, and the control's own name wins over the field's.
 */
export function resolveFieldControlInputs<TInputs extends FieldControlInputs>(inputs: TInputs): ResolvedFieldControlInputs<TInputs> {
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
