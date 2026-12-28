import { createFileUploadController, type FileUploadProps } from '@uifn/core/primitives/file-upload';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { svelteFileUploadBinding } from '../../internal/file-upload-binding.js';

export const FileUploadDefinition: SvelteGeneratedDefinition<FileUploadProps> = {
  name: 'FileUpload',
  family: 'forms-input',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["files","defaultFiles","accept","multiple","maxFiles","maxSize","name","disabled","required"],
  contextKey: Symbol('uifn.FileUpload'),
  createController: createFileUploadController as never,
  domMount: svelteDomMount,
  domBindings: [svelteFileUploadBinding],
};
