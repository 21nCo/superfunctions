import { createRadioGroupController, type RadioGroupProps } from '@uifn/core/primitives/radio-group';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const RadioGroupDefinition: SvelteGeneratedDefinition<RadioGroupProps> = {
  name: 'RadioGroup',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","name","orientation","loop","disabled","readOnly","required"],
  contextKey: Symbol('uifn.RadioGroup'),
  createController: createRadioGroupController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["itemControl","item"]})],
};
