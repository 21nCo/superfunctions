import { createFloatingPanelController, type FloatingPanelProps } from '@uifn/core/primitives/floating-panel';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { uifnOverlayAdapterBinding } from '@uifn/dom';

export const FloatingPanelDefinition: SvelteGeneratedDefinition<FloatingPanelProps> = {
  name: 'FloatingPanel',
  family: 'modal-overlay',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["open","defaultOpen","modal","placement","draggable","resizable"],
  contextKey: Symbol('uifn.FloatingPanel'),
  createController: createFloatingPanelController as never,
  domMount: svelteDomMount,
  domBindings: [uifnOverlayAdapterBinding],
};
