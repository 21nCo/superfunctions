import { createMenuItemSelectHandlers, createMenuController, type MenuProps } from '@uifn/core/primitives/menu';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnMenuAdapterBinding } from '@uifn/dom';

export const MenuDefinition: SvelteGeneratedDefinition<MenuProps> = {
  name: 'Menu',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","orientation","loop","dir","closeOnSelect"],
  contextKey: Symbol('uifn.Menu'),
  createController: createMenuController as never,
  itemSelect: createMenuItemSelectHandlers,
  domMount: svelteDomMount,
  domBindings: [uifnMenuAdapterBinding],
};
