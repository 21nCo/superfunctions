import { createNumberInputController, type NumberInputProps } from '@uifn/core/primitives/number-input';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const NumberInputDefinition: SvelteGeneratedDefinition<NumberInputProps> = {
  name: 'NumberInput',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","min","max","step","locale","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.NumberInput'),
  createController: createNumberInputController as never,
  domMount: svelteDomMount,
};
