import { createTagsInputController, type TagsInputProps } from '@uifn/core/primitives/tags-input';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';

export const TagsInputDefinition: SvelteGeneratedDefinition<TagsInputProps> = {
  name: 'TagsInput',
  family: 'selection-collection',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["value","defaultValue","allowDuplicates","max","delimiter","name","disabled","readOnly","required"],
  contextKey: Symbol('uifn.TagsInput'),
  createController: createTagsInputController as never,
  domMount: svelteDomMount,
};
