import { createSwitchController, type SwitchProps } from '@uifn/core/primitives/switch';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const SwitchDefinition: SvelteGeneratedDefinition<SwitchProps> = {
  name: 'Switch',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["checked","defaultChecked","name","value","disabled","readOnly","required"],
  contextKey: Symbol('uifn.Switch'),
  createController: createSwitchController as never,
  domMount: svelteDomMount,
};
