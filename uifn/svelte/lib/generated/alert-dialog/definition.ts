import { createAlertDialogController, type AlertDialogProps } from '@uifn/core/primitives/alert-dialog';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const AlertDialogDefinition: SvelteGeneratedDefinition<AlertDialogProps> = {
  name: 'AlertDialog',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","initialFocus","restoreFocus"],
  contextKey: Symbol('uifn.AlertDialog'),
  createController: createAlertDialogController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
