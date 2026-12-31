import { createDateInputController, type DateInputProps } from '@uifn/core/primitives/date-input';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const DateInputDefinition: SvelteGeneratedDefinition<DateInputProps> = {
  name: 'DateInput',
  family: 'date-color',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","locale","timeZone","min","max","name","disabled","readOnly"],
  contextKey: Symbol('uifn.DateInput'),
  createController: createDateInputController as never,
  domMount: svelteDomMount,
};
