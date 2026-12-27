import { createHoverCardController, type CreateHoverCardProps } from '@uifn/core/primitives/hover-card';
import type { SveltePrimitiveDefinition } from '../../internal/compound.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const HoverCardDefinition: SveltePrimitiveDefinition<CreateHoverCardProps> = {
  name: 'HoverCard',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","openDelay","closeDelay","placement","sideOffset","alignOffset","collisionPadding"],
  contextKey: Symbol('uifn.HoverCard'),
  createController: createHoverCardController as never,
  domBindings: [uifnOverlayAdapterBinding],
};
