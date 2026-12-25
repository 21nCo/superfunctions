import { createUIFnError, isUIFnError } from '@uifn/core/errors';
import type { FileUploadController, FileUploadProps } from '@uifn/core/primitives/file-upload';
import { createUIFnFileInputBinding, createUIFnNativeFilePickerCapability } from '@uifn/dom';
import type { SvelteDomBindingInstaller } from './compound.js';

const cancelled = () => new DOMException('The file picker was closed without a choice.', 'AbortError');

/** Also true for a file from another window, whose `File` is another class. */
const isFile = (value: unknown): value is File => Object.prototype.toString.call(value) === '[object File]';

/**
 * Connects FileUpload to its native input: the trigger opens the device's picker, the choice reaches the controller,
 * and the input always holds the files on screen, so the form sends those.
 */
export const svelteFileUploadBinding: SvelteDomBindingInstaller = ({ bridge, controller: current, platform, root, add }) => {
  const controller = current as unknown as FileUploadController | null;
  const input = bridge.getElement('input') as HTMLInputElement | null;
  if (!controller || !input) return;
  let destroyed = false;
  /** The device's picker is open: its input is empty until the person chooses or cancels. */
  let open = false;
  /** Ends the pick the controller waits for, as cancelled. */
  let abandonPick: AbortController | null = null;

  const filesOnScreen = () => controller.actions.getFiles().map(({ native }) => native).filter(isFile);
  const holdFilesOnScreen = () => {
    if (open || destroyed) return;
    const files = filesOnScreen();
    const held = Array.from(input.files ?? []);
    if (held.length === files.length && held.every((file, index) => file === files[index])) return;
    if (files.length === 0) input.value = '';
    else if (typeof DataTransfer === 'function') {
      const transfer = new DataTransfer();
      files.forEach((file) => transfer.items.add(file));
      input.files = transfer.files;
    }
  };
  const onClick = (event: Event) => {
    // The click that opens the picker must not reach a dropzone around the input, which would open it again.
    if (abandonPick) event.stopPropagation();
    open = true;
    // Otherwise choosing the same file again is no change to the browser.
    input.value = '';
    // Any handler of this click can still prevent it; then no picker opens and nothing else reports that.
    setTimeout(() => {
      if (!event.defaultPrevented || !open) return;
      onCancel();
      abandonPick?.abort(cancelled());
    });
  };
  const onChange = () => { open = false; };
  const onCancel = () => {
    open = false;
    holdFilesOnScreen();
  };
  // While the picker is open, or was refused by the browser without a word, the input is empty: the form sends the files
  // on screen in its place.
  const onFormData = (event: Event) => {
    const { formData, target } = event as FormDataEvent;
    const entries = formData.getAll(input.name);
    const empty = entries.findIndex((entry) => isFile(entry) && !entry.name && !entry.size);
    if (!open || input.matches(':disabled') || target !== input.form || empty < 0 || !filesOnScreen().length) return;
    entries.splice(empty, 1, ...filesOnScreen());
    formData.delete(input.name);
    entries.forEach((entry) => formData.append(input.name, entry));
  };
  const tree = input.getRootNode();
  tree.addEventListener('formdata', onFormData, true);
  // Before the binding below, whose own change listener hands the files over.
  input.addEventListener('click', onClick);
  input.addEventListener('change', onChange);
  input.addEventListener('cancel', onCancel);

  const binding = createUIFnFileInputBinding(platform, Object.create(controller, {
    actions: {
      value: {
        ...controller.actions,
        // The controller takes the result of its own pick.
        selectFiles: (files) => { if (!abandonPick) controller.actions.selectFiles(files); },
      } satisfies FileUploadController['actions'],
    },
  }), root, input);

  const native = createUIFnNativeFilePickerCapability(platform, input);
  const devicePicker: NonNullable<FileUploadProps['capability']> = {
    async pick(options) {
      if (destroyed) throw createUIFnError({ code: 'UIFN_INPUT_CAPABILITY_UNAVAILABLE', package: '@uifn/svelte', component: 'FileUpload' });
      abandonPick?.abort(cancelled());
      const abandon = new AbortController();
      abandonPick = abandon;
      try {
        return await native.pick({ ...options, signal: abandon.signal });
      } catch (error) {
        // The native picker reports a cancel as a refused file.
        throw isUIFnError(error) && error.code === 'UIFN_FILE_REJECTED' ? cancelled() : error;
      } finally {
        if (abandonPick === abandon) abandonPick = null;
      }
    },
  };
  const ownPicker = () => (bridge.getInputs() as FileUploadProps).capability;
  let given = ownPicker();
  const provideDevicePicker = () => { if (!given) controller.update({ capability: devicePicker }); };
  provideDevicePicker();

  const early = Array.from(input.files ?? []);
  // A file chosen before the scripts loaded, or while the parts were being connected again.
  if (early.length > 0 && controller.actions.getFiles().length === 0) input.dispatchEvent(new Event('change', { bubbles: true }));
  holdFilesOnScreen();
  const unsubscribe = controller.subscribe(holdFilesOnScreen, { emitInitial: false });

  const handle = {
    /** The app can pass its own picker, or take it away, at any time. */
    update() {
      const next = ownPicker();
      if (next === given) return;
      given = next;
      provideDevicePicker();
    },
    destroy() {
      destroyed = true;
      unsubscribe();
      binding.destroy();
      input.removeEventListener('click', onClick);
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      tree.removeEventListener('formdata', onFormData, true);
      // Still open: the next binding takes the choice from the input itself.
      if (open) abandonPick?.abort(cancelled());
    },
  };
  add(handle);
};
