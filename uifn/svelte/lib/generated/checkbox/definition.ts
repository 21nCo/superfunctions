import { createCheckboxController, type CheckboxProps } from '@uifn/core/primitives/checkbox';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const CheckboxDefinition: SvelteGeneratedDefinition<CheckboxProps> = {
  name: 'Checkbox',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["checked","defaultChecked","name","value","disabled","readOnly","required"],
  contextKey: Symbol('uifn.Checkbox'),
  createController: createCheckboxController as never,
  domMount: svelteDomMount,
};
