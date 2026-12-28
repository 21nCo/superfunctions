import { createTimerController, type TimerProps } from '@uifn/core/primitives/timer';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const TimerDefinition: SvelteGeneratedDefinition<TimerProps> = {
  name: 'Timer',
  family: 'status-feedback',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["duration","remaining","defaultRemaining","direction","autoStart","announceInterval"],
  contextKey: Symbol('uifn.Timer'),
  createController: createTimerController as never,
  domMount: svelteDomMount,
};
