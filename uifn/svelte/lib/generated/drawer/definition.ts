import { createDrawerController, type DrawerProps } from '@uifn/core/primitives/drawer';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const DrawerDefinition: SvelteGeneratedDefinition<DrawerProps> = {
  name: 'Drawer',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","side","modal","dismissThreshold"],
  contextKey: Symbol('uifn.Drawer'),
  createController: createDrawerController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
