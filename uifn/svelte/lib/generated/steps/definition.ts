import { createStepsController, type StepsProps } from '@uifn/core/primitives/steps';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const StepsDefinition: SvelteGeneratedDefinition<StepsProps> = {
  name: 'Steps',
  family: 'status-feedback',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["step","defaultStep","count","orientation","linear"],
  contextKey: Symbol('uifn.Steps'),
  createController: createStepsController as never,
  domMount: svelteDomMount,
};
