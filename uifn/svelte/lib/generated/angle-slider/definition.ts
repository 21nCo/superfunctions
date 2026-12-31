import { createAngleSliderController, type AngleSliderProps } from '@uifn/core/primitives/angle-slider';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnAngleSliderGestureDriver } from '@uifn/dom';

export const AngleSliderDefinition: SvelteGeneratedDefinition<AngleSliderProps> = {
  name: 'AngleSlider',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","min","max","step","disabled","readOnly","name"],
  contextKey: Symbol('uifn.AngleSlider'),
  createController: createAngleSliderController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnAngleSliderGestureDriver, {"parts":["track"]})],
};
