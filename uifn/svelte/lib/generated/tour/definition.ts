import { createTourController, type TourProps } from '@uifn/core/primitives/tour';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnTourOverlayAdapterBinding } from '@uifn/dom';

export const TourDefinition: SvelteGeneratedDefinition<TourProps> = {
  name: 'Tour',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","step","defaultStep","steps","modal"],
  contextKey: Symbol('uifn.Tour'),
  createController: createTourController as never,
  domMount: svelteDomMount,
  domBindings: [uifnTourOverlayAdapterBinding],
};
