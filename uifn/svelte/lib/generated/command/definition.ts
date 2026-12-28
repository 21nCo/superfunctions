import { createCommandController, type CommandProps } from '@uifn/core/primitives/command';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const CommandDefinition: SvelteGeneratedDefinition<CommandProps> = {
  name: 'Command',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","inputValue","defaultInputValue","items","multiple","loop","name","disabled","readOnly","required","placeholder"],
  contextKey: Symbol('uifn.Command'),
  createController: createCommandController as never,
  domMount: svelteDomMount,
};
