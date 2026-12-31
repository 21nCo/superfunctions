import { createMenuItemSelectHandlers, createContextMenuController, type ContextMenuProps } from '@uifn/core/primitives/context-menu';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnMenuAdapterBinding } from '@uifn/dom';

export const ContextMenuDefinition: SvelteGeneratedDefinition<ContextMenuProps> = {
  name: 'ContextMenu',
  family: 'menu-navigation',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","dir","loop","closeOnSelect"],
  contextKey: Symbol('uifn.ContextMenu'),
  createController: createContextMenuController as never,
  itemSelect: createMenuItemSelectHandlers,
  domMount: svelteDomMount,
  domBindings: [uifnMenuAdapterBinding],
};
