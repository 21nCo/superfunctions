import { createPopoverController, type PopoverProps } from '@uifn/core/primitives/popover';
import type { SveltePrimitiveDefinition } from '../../internal/compound.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const PopoverDefinition: SveltePrimitiveDefinition<PopoverProps> = {
  name: 'Popover',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","modal","placement","sideOffset","alignOffset","collisionPadding","closeOnEscape","closeOnInteractOutside"],
  contextKey: Symbol('uifn.Popover'),
  createController: createPopoverController as never,
  domBindings: [uifnOverlayAdapterBinding],
};
