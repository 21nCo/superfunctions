import { createTabsController, type TabsProps } from '@uifn/core/primitives/tabs';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding } from '@uifn/dom';

export const TabsDefinition: SvelteGeneratedDefinition<TabsProps> = {
  name: 'Tabs',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","activationMode","orientation","loop","dir"],
  contextKey: Symbol('uifn.Tabs'),
  createController: createTabsController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding({"stateKey":"focusedItem","parts":["trigger"]})],
};
