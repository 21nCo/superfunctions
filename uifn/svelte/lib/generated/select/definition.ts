import { createSelectController, type SelectProps } from '@uifn/core/primitives/select';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnPopupAdapterBinding } from '@uifn/dom';

export const SelectDefinition: SvelteGeneratedDefinition<SelectProps> = {
  name: 'Select',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","items","multiple","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.Select'),
  createController: createSelectController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnPopupAdapterBinding({"trigger":"trigger","reference":["control","input","trigger"],"matchReferenceWidth":true,"highlight":{"stateKey":"highlightedItem","part":"item"}})],
};
