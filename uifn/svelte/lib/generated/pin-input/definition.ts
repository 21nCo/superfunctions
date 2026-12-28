import { createPinInputController, type PinInputProps } from '@uifn/core/primitives/pin-input';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding, uifnPinInputRovingTarget } from '@uifn/dom';

export const PinInputDefinition: SvelteGeneratedDefinition<PinInputProps> = {
  name: 'PinInput',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","length","mask","otp","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.PinInput'),
  createController: createPinInputController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding(uifnPinInputRovingTarget)],
};
