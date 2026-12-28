import { createTreeViewController, type TreeViewProps } from '@uifn/core/primitives/tree-view';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const TreeViewDefinition: SvelteGeneratedDefinition<TreeViewProps> = {
  name: 'TreeView',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["expanded","defaultExpanded","selection","defaultSelection","items","selectionMode","dir"],
  contextKey: Symbol('uifn.TreeView'),
  createController: createTreeViewController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["item"]})],
};
