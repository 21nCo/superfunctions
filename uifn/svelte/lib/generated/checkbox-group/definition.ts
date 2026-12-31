import { createCheckboxGroupController, type CheckboxGroupProps } from '@uifn/core/primitives/checkbox-group';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const CheckboxGroupDefinition: SvelteGeneratedDefinition<CheckboxGroupProps> = {
  name: 'CheckboxGroup',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.CheckboxGroup'),
  createController: createCheckboxGroupController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["itemControl","item"]})],
};
