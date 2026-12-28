import { createToggleGroupController, type ToggleGroupProps } from '@uifn/core/primitives/toggle-group';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const ToggleGroupDefinition: SvelteGeneratedDefinition<ToggleGroupProps> = {
  name: 'ToggleGroup',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","type","orientation","loop","disabled"],
  contextKey: Symbol('uifn.ToggleGroup'),
  createController: createToggleGroupController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["itemControl","item"]})],
};
