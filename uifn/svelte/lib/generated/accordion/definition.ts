import { createAccordionController, type AccordionProps } from '@uifn/core/primitives/accordion';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const AccordionDefinition: SvelteGeneratedDefinition<AccordionProps> = {
  name: 'Accordion',
  family: 'disclosure',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","multiple","collapsible","disabled","type"],
  contextKey: Symbol('uifn.Accordion'),
  createController: createAccordionController as never,
  domMount: svelteDomMount,
};
