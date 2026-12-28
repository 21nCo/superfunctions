import { createClipboardController, type ClipboardProps } from '@uifn/core/primitives/clipboard';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const ClipboardDefinition: SvelteGeneratedDefinition<ClipboardProps> = {
  name: 'Clipboard',
  family: 'status-feedback',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","timeout","disabled"],
  contextKey: Symbol('uifn.Clipboard'),
  createController: createClipboardController as never,
  domMount: svelteDomMount,
};
