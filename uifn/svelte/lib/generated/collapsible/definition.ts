import { createCollapsibleController, type CollapsibleProps } from '@uifn/core/primitives/collapsible';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const CollapsibleDefinition: SvelteGeneratedDefinition<CollapsibleProps> = {
  name: 'Collapsible',
  family: 'disclosure',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","disabled"],
  contextKey: Symbol('uifn.Collapsible'),
  createController: createCollapsibleController as never,
  domMount: svelteDomMount,
};
