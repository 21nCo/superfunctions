import { createSegmentGroupController, type SegmentGroupProps } from '@uifn/core/primitives/segment-group';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const SegmentGroupDefinition: SvelteGeneratedDefinition<SegmentGroupProps> = {
  name: 'SegmentGroup',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","name","orientation","disabled","readOnly","required"],
  contextKey: Symbol('uifn.SegmentGroup'),
  createController: createSegmentGroupController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["itemControl","item"]})],
  formResetPart: 'hiddenInput',
};
