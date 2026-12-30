import { createToggleController, type ToggleProps } from '@uifn/core/primitives/toggle';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const ToggleDefinition: SvelteGeneratedDefinition<ToggleProps> = {
  name: 'Toggle',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["pressed","defaultPressed","disabled"],
  contextKey: Symbol('uifn.Toggle'),
  createController: createToggleController as never,
  domMount: svelteDomMount,
};
