import { createAutocompleteController, type AutocompleteProps } from '@uifn/core/primitives/autocomplete';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnPopupAdapterBinding } from '@uifn/dom';

export const AutocompleteDefinition: SvelteGeneratedDefinition<AutocompleteProps> = {
  name: 'Autocomplete',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","items","filter","disabled","readOnly"],
  contextKey: Symbol('uifn.Autocomplete'),
  createController: createAutocompleteController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnPopupAdapterBinding({"trigger":"input","reference":["control","input","trigger"],"matchReferenceWidth":true,"highlight":{"stateKey":"highlightedItem","part":"item"}})],
};
