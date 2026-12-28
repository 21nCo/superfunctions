import { createEditableController, type EditableProps } from '@uifn/core/primitives/editable';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding, uifnEditableRovingTarget } from '@uifn/dom';

export const EditableDefinition: SvelteGeneratedDefinition<EditableProps> = {
  name: 'Editable',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","editing","defaultEditing","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.Editable'),
  createController: createEditableController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding(uifnEditableRovingTarget)],
};
