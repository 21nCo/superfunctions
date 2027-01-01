import { createScrollAreaController, type ScrollAreaProps } from '@uifn/core/primitives/scroll-area';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, createUIFnScrollViewportAdapterBinding, uifnScrollAreaGestureDriver } from '@uifn/dom';

export const ScrollAreaDefinition: SvelteGeneratedDefinition<ScrollAreaProps> = {
  name: 'ScrollArea',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["type","scrollHideDelay","orientation","dir"],
  contextKey: Symbol('uifn.ScrollArea'),
  createController: createScrollAreaController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnScrollAreaGestureDriver, {"entries":["thumb"]}), /* @__PURE__ */ createUIFnScrollViewportAdapterBinding({"viewport":"viewport","scrollbar":"scrollbar"})],
};
