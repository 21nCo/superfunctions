import { createHoverCardController, type CreateHoverCardProps } from '@uifn/core/primitives/hover-card';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const HoverCardDefinition: SvelteGeneratedDefinition<CreateHoverCardProps> = {
  name: 'HoverCard',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","openDelay","closeDelay","placement","sideOffset","alignOffset","collisionPadding"],
  contextKey: Symbol('uifn.HoverCard'),
  createController: createHoverCardController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
