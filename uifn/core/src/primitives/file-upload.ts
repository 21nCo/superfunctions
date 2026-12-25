import { createUIFnController, type UIFnController } from '../controller';
import { createUIFnError, isUIFnError } from '../errors';
import { createUIFnEnvironment, createUIFnIdAllocator, normalizeUIFnIdToken, type UIFnEnvironment } from '../environment';
import { createStateChannel } from '../internal/runtime/state-channel';
import { mergePartProps, type UIFnPartProps } from '../parts';

export interface UIFnFileDescriptor { readonly name: string; readonly size: number; readonly type: string; readonly lastModified?: number; readonly native?: unknown }
/** `pick` rejects with an `AbortError` when the person cancels; every other rejection is an error. */
export interface UIFnFilePickerCapability { pick(options: { readonly accept?: string; readonly multiple: boolean }): Promise<readonly UIFnFileDescriptor[]> }
export interface FileUploadProps {
  /**
   * The shown files, when the app keeps them. Setting them does not call `onFilesChange`. Files over a limit are
   * refused as a selection of them would be: the earlier files stay, the state is `rejected` and `onReject` is called
   * (files refused at creation only set the state).
   */
  readonly files?: readonly UIFnFileDescriptor[];
  readonly capability?: UIFnFilePickerCapability;
  readonly accept?: string;
  readonly multiple?: boolean;
  readonly maxFiles?: number;
  readonly maxSize?: number;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly name?: string;
  readonly onFilesChange?: (files: readonly UIFnFileDescriptor[]) => void;
  readonly onReject?: (code: 'type' | 'size' | 'count') => void;
}
export interface FileUploadState {
  readonly status: 'idle' | 'picking' | 'accepted' | 'rejected' | 'error';
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly rejectedCount: number;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly multiple: boolean;
  readonly accept?: string;
  readonly valid: boolean;
  readonly invalid: boolean;
  readonly lastErrorCode: string | null;
  readonly ids: Readonly<Record<string, string>>;
}
export interface FileUploadActions {
  openPicker(): Promise<void>;
  selectFiles(files: readonly UIFnFileDescriptor[]): void;
  remove(index: number): void;
  clear(): void;
  reset(): void;
  getFiles(): readonly UIFnFileDescriptor[];
  setFieldsetDisabled(disabled: boolean): void;
}
export interface FileUploadPart { readonly name: string; getProps(indexOrProps?: number | UIFnPartProps, userProps?: UIFnPartProps): UIFnPartProps }
export interface FileUploadParts { root: FileUploadPart; label: FileUploadPart; dropzone: FileUploadPart; trigger: FileUploadPart; input: FileUploadPart; itemGroup: FileUploadPart; item: FileUploadPart; itemName: FileUploadPart; itemSize: FileUploadPart; itemDelete: FileUploadPart; error: FileUploadPart; status: FileUploadPart }
export type FileUploadController = UIFnController<FileUploadState, FileUploadActions, FileUploadParts, FileUploadProps>;

function accepted(file: UIFnFileDescriptor, accept?: string): boolean {
  if (!accept) return true;
  return accept.split(',').map((value) => value.trim().toLowerCase()).some((rule) => {
    if (rule.startsWith('.')) return file.name.toLowerCase().endsWith(rule);
    if (rule.endsWith('/*')) return file.type.toLowerCase().startsWith(rule.slice(0, -1));
    return file.type.toLowerCase() === rule;
  });
}

// An app's reactive state can hand the same file back in a wrapper, so files are compared by what they describe.
function sameFile(left: UIFnFileDescriptor, right: UIFnFileDescriptor): boolean {
  return left.native === right.native && left.name === right.name && left.size === right.size
    && left.type === right.type && left.lastModified === right.lastModified;
}

export function createFileUploadController(props: FileUploadProps = {}, env: UIFnEnvironment = {}): FileUploadController {
  const anatomy = ['root', 'label', 'dropzone', 'trigger', 'input', 'itemGroup', 'item', 'itemName', 'itemSize', 'itemDelete', 'error', 'status'] as const;
  const resolved = createUIFnEnvironment(env);
  const allocator = createUIFnIdAllocator(resolved, 'FileUpload');
  const token = resolved.generateId('file-upload');
  const ids = Object.freeze(Object.fromEntries(anatomy.map((part) => [part, allocator.fromToken(`file-upload-${part}`, token, part)])));
  let currentProps = props;
  const setFiles = (next: readonly UIFnFileDescriptor[]) => {
    files = Object.freeze([...next]);
    filesVersion += 1;
  };
  const refusal = (next: readonly UIFnFileDescriptor[]): 'type' | 'size' | 'count' | null => {
    if (next.length > (currentProps.multiple ? currentProps.maxFiles ?? Number.POSITIVE_INFINITY : 1)) return 'count';
    if (next.some((file) => !accepted(file, currentProps.accept))) return 'type';
    return next.some((file) => file.size > (currentProps.maxSize ?? Number.POSITIVE_INFINITY)) ? 'size' : null;
  };
  let givenFiles = props.files;
  // Counts the lists of files, unseen in the state, so a change to files of the same count and size is published too.
  const FILES = Symbol('files');
  let filesVersion = 0;
  const initialRefused = refusal(givenFiles ?? []) !== null;
  let files: readonly UIFnFileDescriptor[] = Object.freeze(initialRefused ? [] : [...givenFiles ?? []]);
  let active = true;
  let intrinsicDisabled = props.disabled ?? false;
  let fieldsetDisabled = false;
  const stateFor = (base: Omit<FileUploadState, 'fileCount' | 'totalBytes' | 'valid' | 'invalid'>): FileUploadState => {
    const valid = !base.required || files.length > 0;
    const state = { ...base, fileCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0), valid, invalid: !valid };
    return Object.freeze(Object.defineProperty(state, FILES, { value: filesVersion }));
  };
  const store = createStateChannel<FileUploadState>(stateFor({ status: initialRefused ? 'rejected' : files.length > 0 ? 'accepted' : 'idle', rejectedCount: initialRefused ? 1 : 0, required: props.required ?? false, disabled: intrinsicDisabled, multiple: props.multiple ?? false, accept: props.accept, lastErrorCode: initialRefused ? 'UIFN_FILE_REJECTED' : null, ids }));
  const patch = (partial: Partial<FileUploadState>) => store.setState(stateFor({ ...store.getState(), ...partial }));
  const rejection = (code: 'type' | 'size' | 'count') => {
    patch({ status: 'rejected', rejectedCount: store.getState().rejectedCount + 1, lastErrorCode: 'UIFN_FILE_REJECTED' });
    currentProps.onReject?.(code);
  };
  // The app's own change: shown, never reported back through onFilesChange.
  const showFiles = (next: readonly UIFnFileDescriptor[]) => {
    if (next.length === files.length && next.every((file, index) => sameFile(file, files[index]!))) return;
    const refused = refusal(next);
    if (refused) return rejection(refused);
    setFiles(next);
    patch({ status: files.length > 0 ? 'accepted' : 'idle', lastErrorCode: null });
  };
  const clearFiles = () => {
    setFiles([]);
    patch({ status: 'idle', lastErrorCode: null });
    currentProps.onFilesChange?.(files);
  };
  // What a cancelled pick goes back to. A newer pick takes over from one that is still open.
  let beforePicking: Pick<FileUploadState, 'status' | 'lastErrorCode'> = { status: 'idle', lastErrorCode: null };
  let latestPick = 0;
  const actions: FileUploadActions = {
    async openPicker() {
      if (store.getState().disabled) return;
      if (!currentProps.capability) throw createUIFnError({ code: 'UIFN_INPUT_CAPABILITY_UNAVAILABLE', component: 'FileUpload' });
      const { status, lastErrorCode } = store.getState();
      if (status !== 'picking') beforePicking = { status, lastErrorCode };
      const pick = latestPick += 1;
      patch({ status: 'picking', lastErrorCode: null });
      try {
        const selected = await currentProps.capability.pick({ accept: currentProps.accept, multiple: currentProps.multiple ?? false });
        if (active && pick === latestPick) this.selectFiles(selected);
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'AbortError') {
          if (active && pick === latestPick && store.getState().status === 'picking') patch(beforePicking);
          return;
        }
        const stable = isUIFnError(error) ? error : createUIFnError({ code: 'UIFN_FILE_REJECTED', component: 'FileUpload', cause: error, recoverable: true });
        if (active && pick === latestPick) patch({ status: 'error', lastErrorCode: stable.code });
        throw stable;
      }
    },
    selectFiles(nextFiles) {
      if (store.getState().disabled) return;
      const refused = refusal(nextFiles);
      if (refused) return rejection(refused);
      setFiles(nextFiles);
      patch({ status: 'accepted', lastErrorCode: null });
      currentProps.onFilesChange?.(files);
    },
    remove(index) {
      if (store.getState().disabled || index < 0 || index >= files.length) return;
      setFiles(files.filter((_, candidate) => candidate !== index));
      patch({ status: files.length ? 'accepted' : 'idle' });
      currentProps.onFilesChange?.(files);
    },
    clear() {
      if (store.getState().disabled) return;
      clearFiles();
    },
    reset() { clearFiles(); },
    getFiles() { return files; },
    setFieldsetDisabled(disabled) { fieldsetDisabled = disabled; patch({ disabled: intrinsicDisabled || fieldsetDisabled }); },
  };
  // A trigger or delete button inside the dropzone handles its own click, which then reaches the dropzone.
  let handledClick: unknown;
  const nativeClick = (event: unknown) => (event as { nativeEvent?: unknown } | undefined)?.nativeEvent;
  const generated = (part: string, index: number | null): UIFnPartProps => {
    const state = store.getState();
    const id = index === null ? state.ids[part] : `${state.ids[part]}-${normalizeUIFnIdToken(String(index))}`;
    const common: UIFnPartProps = { id, data: { state: state.status, disabled: state.disabled, index: index ?? undefined } };
    if (part === 'root') return common;
    if (part === 'dropzone') return { ...common, role: 'button', tabIndex: state.disabled ? -1 : 0, aria: { label: 'Drop files', disabled: state.disabled }, on: { click: (event) => { if (!nativeClick(event) || nativeClick(event) !== handledClick) void actions.openPicker().catch(() => undefined); } } };
    if (part === 'trigger') return { ...common, role: 'button', disabled: state.disabled, attributes: { type: 'button' }, on: { click: (event) => { handledClick = nativeClick(event); void actions.openPicker().catch(() => undefined); } } };
    if (part === 'input') return { ...common, hidden: true, disabled: state.disabled, attributes: { type: 'file', name: currentProps.name, accept: currentProps.accept, multiple: state.multiple, required: state.required && state.invalid }, aria: { labelledby: state.ids.label, invalid: state.invalid } };
    if (part === 'itemGroup') return { ...common, role: 'list', aria: { label: 'Selected files' } };
    if (part === 'item') return { ...common, role: 'listitem' };
    if (part === 'itemDelete') return { ...common, role: 'button', disabled: state.disabled, attributes: { type: 'button' }, aria: { label: 'Remove file' }, on: { click: (event) => { handledClick = nativeClick(event); if (index !== null) actions.remove(index); } } };
    if (part === 'error') return { ...common, role: state.invalid || state.status === 'rejected' ? 'alert' : undefined, hidden: state.valid && state.status !== 'rejected' };
    if (part === 'status') return { ...common, role: 'status', aria: { live: 'polite', atomic: true }, data: { state: state.status, count: state.fileCount } };
    return common;
  };
  const parts = Object.fromEntries(anatomy.map((part) => [part, { name: part, getProps(indexOrProps?: number | UIFnPartProps, userProps?: UIFnPartProps) { const index = typeof indexOrProps === 'number' ? indexOrProps : null; return mergePartProps(generated(part, index), typeof indexOrProps === 'number' ? userProps : indexOrProps, { component: 'FileUpload', part, required: { id: true } }); } }])) as unknown as FileUploadParts;
  return createUIFnController({
    actions,
    parts,
    getState: store.getState,
    subscribe: store.subscribe,
    getPartVersion: () => String(filesVersion),
    // Subscribers get the chosen files without their native File, which cannot be copied into a change.
    normalizeMeta: (_meta, operation) => (Array.isArray(operation.requestedValue)
      ? { ...operation, requestedValue: (operation.requestedValue as readonly UIFnFileDescriptor[]).map(({ native: _native, ...described }) => described) }
      : operation),
    update(next) {
      currentProps = { ...currentProps, ...next };
      if ('disabled' in next) intrinsicDisabled = currentProps.disabled ?? false;
      patch({
        disabled: intrinsicDisabled || fieldsetDisabled,
        required: currentProps.required ?? false,
        multiple: currentProps.multiple ?? false,
        accept: currentProps.accept,
      });
      if (!('files' in next) || next.files === givenFiles) return;
      givenFiles = next.files;
      showFiles(givenFiles ?? []);
    },
    destroy() { active = false; files = Object.freeze([]); store.destroy(); },
  });
}
