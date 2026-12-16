import { observeUIFnNativeSelectOptions, syncUIFnNativeSelectOptions } from '@uifn/core/parts';
import type { SveltePartBehavior } from './compound.js';
import NativeSelectOptions from './NativeSelectOptions.svelte';

/**
 * The native select part's option rendering and option sync. Only
 * `Select.Native` passes it, so other parts don't bundle this code.
 */
export const svelteNativeSelectBehavior: SveltePartBehavior = {
  // Options added or removed later (the app's own) follow the selection too.
  attach(node, bridge) {
    if (!(node instanceof HTMLSelectElement)) return undefined;
    return observeUIFnNativeSelectOptions(node, () => syncUIFnNativeSelectOptions(node, bridge.getSnapshot().state));
  },
  // A native select's options (generated or the app's own) follow the
  // selection: live selectedness and the form-reset default, matched by item.
  update(node, bridge) {
    if (node instanceof HTMLSelectElement) syncUIFnNativeSelectOptions(node, bridge.getSnapshot().state);
  },
  contentKind: 'select-options',
  Content: NativeSelectOptions as SveltePartBehavior['Content'],
};
