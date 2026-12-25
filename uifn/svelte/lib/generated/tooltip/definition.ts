import { createTooltipController, type TooltipProps } from '@uifn/core/primitives/tooltip';
import type { SveltePrimitiveDefinition } from '../../internal/compound.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const TooltipDefinition: SveltePrimitiveDefinition<TooltipProps> = {
  name: 'Tooltip',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","openDelay","closeDelay","placement","sideOffset","alignOffset","collisionPadding","disabled"],
  contextKey: Symbol('uifn.Tooltip'),
  createController: createTooltipController as never,
  domBindings: [uifnOverlayAdapterBinding],
};
