import { createMenuItemSelectHandlers, createMenuController, type MenuProps } from '@uifn/core/primitives/menu';
import type { SveltePrimitiveDefinition } from '../../internal/compound.js';
import { uifnMenuAdapterBinding } from '@uifn/dom';

export const MenuDefinition: SveltePrimitiveDefinition<MenuProps> = {
  name: 'Menu',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","orientation","loop","dir","closeOnSelect"],
  contextKey: Symbol('uifn.Menu'),
  createController: createMenuController as never,
  itemSelect: createMenuItemSelectHandlers,
  domBindings: [uifnMenuAdapterBinding],
};
