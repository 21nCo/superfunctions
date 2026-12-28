import { createToastController, type ToastProps } from '@uifn/core/primitives/toast';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const ToastDefinition: SvelteGeneratedDefinition<ToastProps> = {
  name: 'Toast',
  family: 'status-feedback',
  kind: 'interactive-controller',
  rootPart: 'viewport',
  inputNames: ["toasts","limit","duration","placement","pauseOnHover","pauseOnFocus","duplicatePolicy","messages","onDismiss","onRemove","onAnnounce"],
  contextKey: Symbol('uifn.Toast'),
  createController: createToastController as never,
  domMount: svelteDomMount,
};
