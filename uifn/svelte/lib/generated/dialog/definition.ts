import { createDialogController, type DialogProps } from '@uifn/core/primitives/dialog';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const DialogDefinition: SvelteGeneratedDefinition<DialogProps> = {
  name: 'Dialog',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","modal","initialFocus","restoreFocus"],
  contextKey: Symbol('uifn.Dialog'),
  createController: createDialogController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
