import { createPasswordInputController, type PasswordInputProps } from '@uifn/core/primitives/password-input';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const PasswordInputDefinition: SvelteGeneratedDefinition<PasswordInputProps> = {
  name: 'PasswordInput',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","visible","name","autocomplete","disabled","readOnly","required"],
  contextKey: Symbol('uifn.PasswordInput'),
  createController: createPasswordInputController as never,
  domMount: svelteDomMount,
};
