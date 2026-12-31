import { createSplitterController, type SplitterProps } from '@uifn/core/primitives/splitter';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnSplitterGestureDriver } from '@uifn/dom';

export const SplitterDefinition: SvelteGeneratedDefinition<SplitterProps> = {
  name: 'Splitter',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["sizes","defaultSizes","minSizes","maxSizes","orientation","dir","disabled"],
  contextKey: Symbol('uifn.Splitter'),
  createController: createSplitterController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnSplitterGestureDriver, {"entries":["resizeHandle"],"numericEntryValues":true})],
};
