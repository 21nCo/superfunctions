import { createSliderController, type SliderProps } from '@uifn/core/primitives/slider';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnSliderGestureDriver } from '@uifn/dom';

export const SliderDefinition: SvelteGeneratedDefinition<SliderProps> = {
  name: 'Slider',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","min","max","step","minStepsBetweenThumbs","orientation","dir","name","disabled","readOnly"],
  contextKey: Symbol('uifn.Slider'),
  createController: createSliderController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnSliderGestureDriver, {"parts":["control"]})],
};
