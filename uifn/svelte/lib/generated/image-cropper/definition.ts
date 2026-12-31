import { createImageCropperController, type ImageCropperProps } from '@uifn/core/primitives/image-cropper';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnRangeGestureAdapterBinding, uifnImageCropperGestureDriver } from '@uifn/dom';

export const ImageCropperDefinition: SvelteGeneratedDefinition<ImageCropperProps> = {
  name: 'ImageCropper',
  family: 'range-gesture',
  kind: 'interactive-controller',
  rootPart: 'root',
  inputNames: ["src","crop","defaultCrop","aspectRatio","minSize","maxSize","disabled"],
  contextKey: Symbol('uifn.ImageCropper'),
  createController: createImageCropperController as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnRangeGestureAdapterBinding(uifnImageCropperGestureDriver, {"parts":["cropArea"],"entries":["handle"]})],
};
