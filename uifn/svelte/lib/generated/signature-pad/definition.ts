import { createSignaturePadController, type SignaturePadProps } from '@uifn/core/primitives/signature-pad';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnSignaturePadGestureDriver } from '@uifn/dom';

export const SignaturePadDefinition: SvelteGeneratedDefinition<SignaturePadProps> = {
  name: 'SignaturePad',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.SignaturePad'),
  createController: createSignaturePadController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnSignaturePadGestureDriver, {"parts":["canvas"]})],
};
