import { createDatePickerController, type DatePickerProps } from '@uifn/core/primitives/date-picker';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnPopupAdapterBinding } from '@uifn/dom';

export const DatePickerDefinition: SvelteGeneratedDefinition<DatePickerProps> = {
  name: 'DatePicker',
  family: 'date-color',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","open","defaultOpen","locale","timeZone","min","max","unavailable","name","disabled","readOnly"],
  contextKey: Symbol('uifn.DatePicker'),
  createController: createDatePickerController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnPopupAdapterBinding({"trigger":"trigger","reference":["input","trigger"]})],
};
