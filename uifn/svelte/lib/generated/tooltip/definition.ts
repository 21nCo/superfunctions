import { createTooltipController, type TooltipProps } from '@uifn/core/primitives/tooltip';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const TooltipDefinition: SvelteGeneratedDefinition<TooltipProps> = {
  name: 'Tooltip',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","openDelay","closeDelay","placement","sideOffset","alignOffset","collisionPadding","disabled"],
  contextKey: Symbol('uifn.Tooltip'),
  createController: createTooltipController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
