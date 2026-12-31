import { createMenuItemSelectHandlers, createMenubarController, type MenubarProps } from '@uifn/core/primitives/menubar';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRovingFocusAdapterBinding, uifnMenubarRovingTarget } from '@uifn/dom';
import { svelteMenubarCommitFocus } from '../../internal/menubar-commit-focus.js';

export const MenubarDefinition: SvelteGeneratedDefinition<MenubarProps> = {
  name: 'Menubar',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","loop","dir","closeOnSelect"],
  contextKey: Symbol('uifn.Menubar'),
  createController: createMenubarController as never,
  itemSelect: createMenuItemSelectHandlers,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRovingFocusAdapterBinding(uifnMenubarRovingTarget)],
  commitFocus: svelteMenubarCommitFocus,
};
