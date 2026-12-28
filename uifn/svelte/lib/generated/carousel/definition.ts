import { createCarouselController, type CarouselProps } from '@uifn/core/primitives/carousel';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnCarouselGestureDriver } from '@uifn/dom';

export const CarouselDefinition: SvelteGeneratedDefinition<CarouselProps> = {
  name: 'Carousel',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["index","defaultIndex","itemCount","loop","orientation","autoplayDelay","dir"],
  contextKey: Symbol('uifn.Carousel'),
  createController: createCarouselController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnCarouselGestureDriver, {"parts":["viewport"]})],
};
