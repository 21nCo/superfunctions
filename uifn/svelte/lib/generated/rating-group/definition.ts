import { createRatingGroupController, type RatingGroupProps } from '@uifn/core/primitives/rating-group';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const RatingGroupDefinition: SvelteGeneratedDefinition<RatingGroupProps> = {
  name: 'RatingGroup',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","count","allowHalf","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.RatingGroup'),
  createController: createRatingGroupController as never,
  domMount: svelteDomMount,
};
