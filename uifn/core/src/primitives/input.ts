import { createUIFnPartId } from '../algorithms/id';
import type { UIFnPartProps } from '../parts';
import { defineUIFnStaticContract, freezeUIFnParts } from './static-contract';
import { resolveFieldControlInputs, type FieldControlBinding } from './field-control';

export interface InputProps {
  readonly type?: string;
  /** A number can be passed in; an edit always gives text back, also from a `number` field. */
  readonly value?: string | number; readonly defaultValue?: string | number; readonly name?: string;
  readonly disabled?: boolean; readonly readOnly?: boolean; readonly required?: boolean; readonly invalid?: boolean;
  /** The surrounding field's control binding; the input becomes that field's control. */
  readonly field?: FieldControlBinding;
}
export interface InputState { readonly status: 'valid' | 'invalid' | 'disabled'; readonly disabled: boolean; readonly readOnly: boolean; readonly required: boolean; readonly invalid: boolean; }
export interface InputContractParts { readonly root: UIFnPartProps; }

export const InputContract = defineUIFnStaticContract<InputProps, InputState, InputContractParts>({
  kind: 'typed-static-contract', name: 'Input', anatomy: [{ name: 'root', element: 'input', cardinality: 'one' }],
  getState(own) {
    const inputs = resolveFieldControlInputs(own);
    const disabled = Boolean(inputs.disabled); const invalid = Boolean(inputs.invalid);
    return Object.freeze({ disabled, invalid, readOnly: Boolean(inputs.readOnly), required: Boolean(inputs.required), status: disabled ? 'disabled' : invalid ? 'invalid' : 'valid' });
  },
  getParts(own, context) {
    const inputs = resolveFieldControlInputs(own);
    const state = this.getState(own);
    return freezeUIFnParts({ root: {
      id: own.field?.id ?? createUIFnPartId(context.scopeId, 'input', 'root'), disabled: state.disabled,
      attributes: {
        type: inputs.type ?? 'text',
        value: inputs.value,
        defaultValue: inputs.value === undefined ? inputs.defaultValue : undefined,
        name: inputs.name,
        readonly: state.readOnly,
        required: state.required,
      },
      aria: { invalid: state.invalid, describedby: own.field?.describedBy, errormessage: own.field?.errorMessage }, data: { state: state.status },
    } });
  },
});
export type InputContract = typeof InputContract;
