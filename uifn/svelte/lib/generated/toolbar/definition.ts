import { createToolbarController, type ToolbarProps } from '@uifn/core/primitives/toolbar';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const ToolbarDefinition: SvelteGeneratedDefinition<ToolbarProps> = {
  name: 'Toolbar',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["orientation","loop","dir","disabled","items"],
  contextKey: Symbol('uifn.Toolbar'),
  createController: createToolbarController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["button","link"],"collectionParts":["button","link"]})],
};
