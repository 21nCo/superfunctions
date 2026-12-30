import { createPopoverController, type PopoverProps } from '@uifn/core/primitives/popover';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const PopoverDefinition: SvelteGeneratedDefinition<PopoverProps> = {
  name: 'Popover',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","modal","placement","sideOffset","alignOffset","collisionPadding","closeOnEscape","closeOnInteractOutside"],
  contextKey: Symbol('uifn.Popover'),
  createController: createPopoverController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
