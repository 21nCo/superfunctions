import {
  advanceTypeahead,
  createListCollection,
  createLocaleMatcher,
  findTypeaheadMatch,
  getNextCollectionKey,
  isUIFnPrintableKey,
  reconcileCollectionKey,
} from '../algorithms';
import { createUIFnController, type UIFnController, type UIFnInputModality } from '../controller';
import { createUIFnError } from '../errors';
import {
  createUIFnEnvironment,
  createUIFnIdAllocator,
  normalizeUIFnIdToken,
  type UIFnEnvironment,
} from '../environment';
import { focusUIFnItem, getUIFnNativeDisabledItems, type UIFnItemFocus } from '../internal/runtime/focus';
import { createStateChannel } from '../internal/runtime/state-channel';
import { EMPTY_UIFN_TYPEAHEAD } from './navigation';
import {
  mergePartProps,
  resolveUIFnNativeOptionKeys,
  holdUIFnNativeSelectSync,
  syncUIFnNativeSelectOptions,
  type UIFnNativeOptionLike,
  type UIFnPartEvent,
  type UIFnPartProps,
} from '../parts';

export type UIFnSelectionKey = string;
/** The parts of a native <select> element the selection controller reads and corrects. */
interface NativeSelectLike {
  readonly options?: ArrayLike<UIFnNativeOptionLike>;
}

export type UIFnSelectionValue = UIFnSelectionKey | readonly UIFnSelectionKey[] | null;
export type UIFnSelectionMode = 'single' | 'multiple';

export interface UIFnSelectionItem<TValue = unknown> {
  readonly id?: string;
  readonly value?: TValue;
  readonly label?: string;
  readonly textValue?: string;
  readonly disabled?: boolean;
  readonly serializedValue?: string;
  readonly group?: string;
}

/** What an update can carry beside new items that decides whether its value stands. */
type SuppliedSelection = Pick<UIFnSelectionInputs, 'value' | 'syncSequence' | 'nullable'>;

export type UIFnSelectionItemInput = string | number | UIFnSelectionItem;

export interface UIFnSelectionItemAdapter<TItem> {
  getKey(item: TItem): string | number;
  getTextValue(item: TItem): string;
  isDisabled?(item: TItem): boolean;
  serialize?(item: TItem): string;
  getGroup?(item: TItem): string | undefined;
}

export interface UIFnNormalizedSelectionItem {
  readonly id: string;
  readonly value: string;
  readonly label: string;
  readonly textValue: string;
  readonly disabled: boolean;
  readonly serializedValue: string;
  readonly group?: string;
}

/** Decides whether an item stays visible for a non-empty query in an editable primitive (Combobox). */
export type UIFnSelectionFilter = (item: UIFnNormalizedSelectionItem, query: string) => boolean;

export interface UIFnSelectionInputs<TItem = UIFnSelectionItemInput> {
  readonly items?: readonly TItem[];
  readonly itemAdapter?: UIFnSelectionItemAdapter<TItem>;
  readonly value?: UIFnSelectionValue;
  readonly defaultValue?: UIFnSelectionValue;
  readonly multiple?: boolean;
  readonly nullable?: boolean;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly name?: string;
  readonly form?: string;
  readonly orientation?: 'horizontal' | 'vertical';
  readonly direction?: 'ltr' | 'rtl';
  readonly locale?: string;
  readonly loop?: boolean;
  readonly open?: boolean;
  readonly defaultOpen?: boolean;
  readonly inputValue?: string;
  readonly defaultInputValue?: string;
  readonly placeholder?: string;
  readonly descriptionId?: string;
  readonly errorId?: string;
  readonly validityMessage?: string;
  readonly syncSequence?: number;
  readonly checked?: boolean | 'indeterminate';
  readonly defaultChecked?: boolean | 'indeterminate';
  readonly pressed?: boolean;
  readonly defaultPressed?: boolean;
  readonly onValueChange?: (value: UIFnSelectionValue) => void;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onInputValueChange?: (value: string) => void;
  readonly onAnnouncement?: (message: string) => void;
  readonly onCheckedChange?: (checked: boolean | 'indeterminate') => void;
  readonly onPressedChange?: (pressed: boolean) => void;
}

export interface UIFnSelectionIds {
  readonly rootId: string;
  readonly ids: Readonly<Record<string, string>>;
  item(part: string, key: string): string;
}

export interface UIFnSelectionState {
  readonly primitive: string;
  readonly mode: UIFnSelectionMode;
  readonly controlled: boolean;
  readonly openControlled: boolean;
  readonly inputControlled: boolean;
  readonly value: UIFnSelectionValue;
  readonly selectedKeys: readonly string[];
  readonly checked: boolean | 'indeterminate';
  readonly pressed: boolean;
  readonly indeterminate: boolean;
  readonly requestedValue: UIFnSelectionValue | undefined;
  readonly pendingSequence: number;
  readonly settledSequence: number;
  readonly staleSyncCount: number;
  readonly items: readonly UIFnNormalizedSelectionItem[];
  readonly options: readonly UIFnNormalizedSelectionItem[];
  readonly visibleItems: readonly string[];
  readonly groups: readonly { readonly label: string }[];
  readonly focusedItem: string | null;
  readonly highlightedItem: string | null;
  readonly open: boolean;
  readonly inputValue: string;
  readonly placeholder?: string;
  readonly draftValue: string;
  readonly composing: boolean;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly name?: string;
  readonly form?: string;
  readonly orientation: 'horizontal' | 'vertical';
  readonly direction: 'ltr' | 'rtl';
  readonly locale: string;
  readonly valid: boolean;
  readonly invalid: boolean;
  readonly validityMessage: string;
  readonly formValues: readonly string[];
  readonly formValue: Readonly<Record<string, string | readonly string[]>>;
  readonly announcement: string | null;
  readonly emptyStateShown: boolean;
  readonly ids: Readonly<Record<string, string>>;
  readonly lastErrorCode: string | null;
  readonly lastError: Readonly<{ code: string; recoverable: boolean }> | null;
}

export interface UIFnSelectionActions<TItem = UIFnSelectionItemInput> {
  select(key: string, modality?: UIFnInputModality): void;
  toggle(key?: string, modality?: UIFnInputModality): void;
  toggleItem(key: string, modality?: UIFnInputModality): void;
  setChecked(checked: boolean | 'indeterminate'): void;
  syncChecked(checked: boolean | 'indeterminate'): void;
  setPressed(pressed: boolean): void;
  syncPressed(pressed: boolean): void;
  clear(modality?: UIFnInputModality): void;
  focusItem(key: string | null): void;
  highlightItem(key: string | null): void;
  handleKeyDown(key: string, currentKey?: string | null): string | null;
  setItems(items: readonly TItem[]): void;
  setOptions(items: readonly TItem[]): void;
  registerItem(item: TItem): () => void;
  registerOption(item: TItem): () => void;
  unregisterItem(key: string): void;
  unregisterOption(key: string): void;
  addValue(value: string): void;
  removeValue(value: string): void;
  paste(value: string): void;
  setItemDisabled(key: string, disabled: boolean): void;
  setValue(value: UIFnSelectionValue): void;
  syncValue(value: UIFnSelectionValue, sequence?: number): void;
  setOpen(open: boolean): void;
  syncOpen(open: boolean): void;
  setInputValue(value: string, caret?: { start: number | null; end: number | null }): void;
  syncInputValue(value: string, sequence?: number): void;
  compositionStart(): void;
  compositionUpdate(value: string): void;
  compositionEnd(value: string): void;
  reset(): void;
  setFieldsetDisabled(disabled: boolean): void;
  getFormValues(): readonly string[];
  getFormValue(): Readonly<Record<string, string | readonly string[]>>;
  getHiddenInput(): Readonly<{ name: string; value: string; disabled: boolean; required: boolean; form?: string }> | null;
}

export interface UIFnSelectionPart {
  readonly name: string;
  getProps(itemOrProps?: string | UIFnPartProps, userProps?: UIFnPartProps): UIFnPartProps;
}

export interface UIFnSelectionPrimitiveConfig {
  readonly primitive: string;
  readonly slug: string;
  readonly anatomy: readonly string[];
  readonly mode?: UIFnSelectionMode;
  readonly editable?: boolean;
  readonly itemPart?: string;
  readonly rootRole?: string;
  readonly itemRole?: 'option' | 'radio' | 'checkbox' | 'button';
  readonly inputRole?: 'combobox' | 'textbox';
  readonly contentRole?: 'listbox' | 'group';
  readonly contentPart?: string;
  readonly selectionAria?: 'selected' | 'checked' | 'pressed';
  readonly activation?: 'select' | 'toggle';
  readonly booleanAlias?: 'checked' | 'pressed';
  readonly closeOnSelect?: boolean;
  readonly triggerRole?: 'button' | 'combobox';
  readonly inputCommitKeys?: readonly string[];
  /** Typing characters moves the highlight to the item whose text starts with them (Select, Listbox). */
  readonly typeahead?: boolean;
}

export type UIFnSelectionController<TItem = UIFnSelectionItemInput> = UIFnController<
  UIFnSelectionState,
  UIFnSelectionActions<TItem>,
  Readonly<Record<string, UIFnSelectionPart>>,
  UIFnSelectionInputs<TItem>
>;

function failSerialization(details: Record<string, unknown>): never {
  throw createUIFnError({
    code: 'UIFN_FORM_VALUE_SERIALIZATION',
    component: 'Selection',
    details,
  });
}

function primitiveSerializedValue(value: unknown, key: string): string {
  if (value === undefined) return key;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return failSerialization({ key, valueType: value === null ? 'null' : typeof value });
}

export function normalizeUIFnSelectionItems<TItem>(
  items: readonly TItem[],
  adapter?: UIFnSelectionItemAdapter<TItem>,
): readonly UIFnNormalizedSelectionItem[] {
  const normalized = items.map((item, index): UIFnNormalizedSelectionItem => {
    if (adapter) {
      const key = String(adapter.getKey(item));
      if (!key) return failSerialization({ reason: 'empty-key', index });
      const serialized = adapter.serialize?.(item);
      if (serialized === undefined) return failSerialization({ reason: 'object-adapter-missing-serialize', key, index });
      return Object.freeze({
        id: key,
        value: key,
        label: adapter.getTextValue(item),
        textValue: adapter.getTextValue(item),
        disabled: adapter.isDisabled?.(item) ?? false,
        serializedValue: serialized,
        group: adapter.getGroup?.(item),
      });
    }
    if (typeof item === 'string' || typeof item === 'number') {
      const key = String(item);
      return Object.freeze({ id: key, value: key, label: key, textValue: key, disabled: false, serializedValue: key });
    }
    if (!item || typeof item !== 'object') return failSerialization({ reason: 'invalid-item', index });
    const candidate = item as UIFnSelectionItem;
    const primitiveValue = typeof candidate.value === 'string' || typeof candidate.value === 'number'
      ? String(candidate.value)
      : undefined;
    const key = String(candidate.id ?? primitiveValue ?? '');
    if (!key) return failSerialization({ reason: 'empty-key', index });
    return Object.freeze({
      id: key,
      value: key,
      label: candidate.label ?? candidate.textValue ?? key,
      textValue: candidate.textValue ?? candidate.label ?? key,
      disabled: candidate.disabled ?? false,
      serializedValue: candidate.serializedValue ?? primitiveSerializedValue(candidate.value, key),
      group: candidate.group,
    });
  });
  createListCollection({
    items: normalized,
    getKey: (item) => item.id,
    getTextValue: (item) => item.textValue,
    isDisabled: (item) => item.disabled,
  });
  return Object.freeze(normalized);
}

function normalizeSelectionValue(value: UIFnSelectionValue | undefined, mode: UIFnSelectionMode): readonly string[] {
  const keys = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  const unique = [...new Set(keys.map(String))];
  return Object.freeze(mode === 'single' ? unique.slice(0, 1) : unique);
}

function selectionValue(keys: readonly string[], mode: UIFnSelectionMode): UIFnSelectionValue {
  return mode === 'multiple' ? Object.freeze([...keys]) : keys[0] ?? null;
}

function equalKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function createIds(
  config: UIFnSelectionPrimitiveConfig,
  resolved: ReturnType<typeof createUIFnEnvironment>,
): UIFnSelectionIds {
  const allocator = createUIFnIdAllocator(resolved, config.primitive);
  const token = resolved.generateId(config.slug);
  const ids = Object.fromEntries(config.anatomy.map((part) => [
    part,
    allocator.fromToken(`${config.slug}-${part}`, token, part),
  ]));
  const rootId = ids.root ?? allocator.fromToken(`${config.slug}-root`, token, 'root');
  ids.baseId = rootId;
  return Object.freeze({
    rootId,
    ids: Object.freeze(ids),
    item(part: string, key: string) {
      return `${rootId}-${part}-${normalizeUIFnIdToken(key) || 'item'}`;
    },
  });
}

// The filter a torn-down controller matches with.
const matchNothing: UIFnSelectionFilter = () => false;

function visibleKeys(
  items: readonly UIFnNormalizedSelectionItem[],
  query: string,
  filter: UIFnSelectionFilter | undefined,
  locale: string,
): string[] {
  if (filter) return items.filter((item) => filter(item, query)).map((item) => item.id);
  const matcher = createLocaleMatcher(locale);
  return items.filter((item) => matcher.includes(item.textValue, query)).map((item) => item.id);
}

// A key that belongs to an IME composition. WebKit sends the Enter that confirms a composition after compositionend,
// with isComposing false and keyCode 229.
function imeKey(event?: UIFnPartEvent): boolean {
  return Boolean(event?.isComposing || event?.keyCode === 229);
}

// A key pressed with Control, Alt or Meta is a shortcut, not text typed at the list. Firefox on Windows reports AltGr as
// Control and Alt, and a Control and Alt shortcut as AltGr: a character no shortcut names (ł, not k) is text there.
function modifiedKey(event?: UIFnPartEvent): boolean {
  if (event?.altGraph && event.ctrlKey && event.altKey && !event.metaKey && !/^[a-z0-9]$/i.test(event.key ?? '')) return false;
  return Boolean(event?.ctrlKey || event?.altKey || event?.metaKey);
}

function eventValue(event?: UIFnPartEvent): string {
  if (typeof event?.value === 'string') return event.value;
  const target = event?.currentTarget as { value?: unknown } | null | undefined;
  return typeof target?.value === 'string' ? target.value : '';
}

function itemArgument(
  itemOrProps?: string | UIFnPartProps,
  userProps?: UIFnPartProps,
): { key: string | null; userProps?: UIFnPartProps } {
  return typeof itemOrProps === 'string'
    ? { key: itemOrProps, userProps }
    : { key: null, userProps: itemOrProps };
}

export function createUIFnSelectionPrimitiveController<TItem = UIFnSelectionItemInput>(
  config: UIFnSelectionPrimitiveConfig,
  inputs: UIFnSelectionInputs<TItem> & { readonly filter?: UIFnSelectionFilter } = {},
  env: UIFnEnvironment = {},
): UIFnSelectionController<TItem> {
  const contentPart = config.contentPart ?? 'content';
  const mode = config.mode ?? (inputs.multiple ? 'multiple' : 'single');
  const controlled = inputs.value !== undefined
    || (config.booleanAlias === 'checked' && inputs.checked !== undefined)
    || (config.booleanAlias === 'pressed' && inputs.pressed !== undefined);
  const openControlled = inputs.open !== undefined;
  const inputControlled = inputs.inputValue !== undefined;
  const aliasDefault = config.booleanAlias === 'checked'
    ? (inputs.defaultChecked === true || inputs.defaultChecked === 'indeterminate' ? 'on' : null)
    : config.booleanAlias === 'pressed' ? (inputs.defaultPressed ? 'on' : null) : inputs.defaultValue;
  const defaultKeys = normalizeSelectionValue(aliasDefault, mode);
  const runtime = createUIFnEnvironment(env);
  const ids = createIds(config, runtime);
  let adapter = inputs.itemAdapter;
  let items = normalizeUIFnSelectionItems(inputs.items ?? [], adapter);
  let intrinsicDisabled = inputs.disabled ?? false;
  // Read the caller's filter on each recompute: adapters pass a live inputs proxy, and update() can replace it.
  let filterOverride: { readonly filter: UIFnSelectionFilter | undefined } | null = null;
  // Set by destroy(). Work already in flight when a subscriber or the app's filter destroys the controller stops there:
  // the filter is not called again and nothing more is published. A call made after destroy() is still refused by the
  // controller itself.
  let torndown = false;
  let pendingRadio: { key: string; sequence: number; focus?: UIFnItemFocus } | undefined;
  const currentFilter = (): UIFnSelectionFilter | undefined => {
    // Once torn down nothing is shown, without reading the live filter or building a locale matcher.
    if (torndown) return matchNothing;
    const filter = filterOverride ? filterOverride.filter : inputs.filter;
    return filter && ((item, query) => !torndown && filter(item, query));
  };
  let fieldsetDisabled = false;
  const registrationCounts = new Map<string, number>();
  const dynamicallyRegistered = new Set<string>();
  const aliasValue = config.booleanAlias === 'checked'
    ? (inputs.checked !== undefined ? (inputs.checked === true || inputs.checked === 'indeterminate' ? 'on' : null) : aliasDefault)
    : config.booleanAlias === 'pressed'
      ? (inputs.pressed !== undefined ? (inputs.pressed ? 'on' : null) : aliasDefault)
      : controlled ? inputs.value : inputs.defaultValue;
  let initialKeys = normalizeSelectionValue(aliasValue, mode);
  const enabledKeys = () => items.filter((item) => !item.disabled).map((item) => item.id);
  if (!controlled) initialKeys = Object.freeze(initialKeys.filter((key) => items.some((item) => item.id === key && !item.disabled)));
  // An editable primitive (Command, Combobox) with an unset `nullable` selects nothing until an item is chosen, matching
  // the state's `nullable` default below. Other primitives keep starting on the first enabled item unless told otherwise.
  const selectsFirst = inputs.nullable === false || (inputs.nullable === undefined && !config.editable);
  if (selectsFirst && initialKeys.length === 0 && enabledKeys().length > 0) initialKeys = Object.freeze([enabledKeys()[0]!]);
  const materialize = (
    base: Omit<UIFnSelectionState, 'value' | 'checked' | 'pressed' | 'items' | 'formValues' | 'formValue' | 'valid' | 'invalid' | 'emptyStateShown' | 'visibleItems' | 'groups' | 'options'>
      & Partial<Pick<UIFnSelectionState, 'value' | 'formValues' | 'formValue' | 'valid' | 'invalid' | 'emptyStateShown' | 'visibleItems' | 'groups' | 'options'>>,
  ): UIFnSelectionState => {
    const selectedKeys = Object.freeze([...base.selectedKeys]);
    const selected = selectedKeys.map((key) => items.find((item) => item.id === key)).filter(Boolean) as UIFnNormalizedSelectionItem[];
    const formValues = Object.freeze(selected.map((item) => item.serializedValue));
    if (formValues.some((value) => value === '[object Object]')) failSerialization({ reason: 'implicit-object-string' });
    const query = base.inputValue;
    const visible = config.editable && query
      ? visibleKeys(items, query, currentFilter(), base.locale)
      : items.map((item) => item.id);
    const valid = !base.required || selectedKeys.length > 0;
    const value = selectionValue(selectedKeys, mode);
    return Object.freeze({
      ...base,
      value,
      checked: config.booleanAlias === 'checked' && base.indeterminate ? 'indeterminate' : selectedKeys.length > 0,
      pressed: selectedKeys.length > 0,
      selectedKeys,
      items,
      options: items,
      visibleItems: Object.freeze(visible),
      groups: Object.freeze([...new Set(items.map((item) => item.group).filter(Boolean) as string[])].map((label) => Object.freeze({ label }))),
      valid,
      invalid: !valid,
      validityMessage: valid ? '' : (inputs.validityMessage ?? 'A value is required.'),
      formValues,
      formValue: Object.freeze(base.name
        ? { [base.name]: mode === 'multiple' ? formValues : formValues[0] ?? '' }
        : {}),
      emptyStateShown: visible.length === 0,
    });
  };

  const initialInputValue = inputControlled ? inputs.inputValue! : inputs.defaultInputValue ?? '';
  // An editable primitive starts on an option its initial query shows, so the highlight never names a hidden row.
  const initiallyShown = config.editable && config.inputRole === 'combobox' && initialInputValue
    ? new Set(visibleKeys(items, initialInputValue, currentFilter(), inputs.locale ?? 'en'))
    : null;
  const initialFocus = reconcileCollectionKey(createListCollection({
    items: initiallyShown ? items.filter((item) => initiallyShown.has(item.id)) : items,
    getKey: (item) => item.id,
    isDisabled: (item) => item.disabled,
  }), { previousKey: initialKeys[0] ?? null });
  const store = createStateChannel<UIFnSelectionState, UIFnSelectionValue>(materialize({
    primitive: config.primitive,
    mode,
    controlled,
    openControlled,
    inputControlled,
    selectedKeys: initialKeys,
    indeterminate: config.booleanAlias === 'checked' && (inputs.checked ?? inputs.defaultChecked) === 'indeterminate',
    requestedValue: undefined,
    pendingSequence: 0,
    settledSequence: inputs.syncSequence ?? 0,
    staleSyncCount: 0,
    focusedItem: initialFocus,
    // Highlight follows focus, as it does when items arrive later through setItems.
    highlightedItem: initialFocus,
    open: openControlled ? inputs.open! : inputs.defaultOpen ?? false,
    inputValue: initialInputValue,
    placeholder: inputs.placeholder,
    draftValue: initialInputValue,
    composing: false,
    disabled: intrinsicDisabled,
    readOnly: inputs.readOnly ?? false,
    required: inputs.required ?? false,
    nullable: inputs.nullable ?? true,
    name: inputs.name,
    form: inputs.form,
    orientation: inputs.orientation ?? 'vertical',
    direction: inputs.direction ?? 'ltr',
    locale: inputs.locale ?? 'en',
    validityMessage: inputs.validityMessage ?? 'A value is required.',
    announcement: null,
    ids: ids.ids,
    lastErrorCode: null,
    lastError: null,
  }));

  // Merged onto the queued state, so a write made while subscribers are being notified keeps the updates queued before it.
  const patch = (partial: Partial<UIFnSelectionState>) => {
    if (torndown) return;
    const next = materialize({ ...store.getQueuedState(), ...partial });
    // The app's filter can destroy the controller while the next state is computed.
    if (!torndown) store.setState(next);
  };

  const ensureInteractive = (): boolean => {
    const state = store.getState();
    if (!state.disabled && !state.readOnly) return true;
    patch({
      lastErrorCode: state.disabled ? 'UIFN_ERR_DISABLED_INTERACTION' : null,
      lastError: state.disabled ? Object.freeze({ code: 'UIFN_ERR_DISABLED_INTERACTION', recoverable: true }) : null,
    });
    return false;
  };

  const validKeys = (keys: readonly string[]) => Object.freeze(keys.filter((key) => items.some((item) => item.id === key && !item.disabled)));
  // The keys a request settles on: a single control keeps the first, and disabled or unknown keys drop out.
  const requestableKeys = (keys: readonly string[]) => validKeys(mode === 'single' ? keys.slice(0, 1) : keys);
  // A non-nullable control rejects a request that would leave nothing selected.
  const selectionAllowed = (keys: readonly string[]) => store.getState().nullable || keys.length > 0;
  // The keys select and toggle ask for, shared with the Enter check so the two cannot drift apart.
  const selectRequest = (key: string): readonly string[] => mode === 'multiple' ? [...store.getState().selectedKeys, key] : [key];
  const toggleRequest = (key: string): readonly string[] => {
    const selected = store.getState().selectedKeys;
    if (selected.includes(key)) return selected.filter((value) => value !== key);
    return mode === 'single' ? [key] : [...selected, key];
  };

  const requestSelection = (
    requestedKeys: readonly string[],
    reason: string,
    modality?: UIFnInputModality,
    committedInput?: string,
    radioArrow?: { focus?: UIFnItemFocus },
  ) => {
    if (!ensureInteractive()) return false;
    const state = store.getState();
    const nextKeys = requestableKeys(requestedKeys);
    if (!selectionAllowed(nextKeys)) return false;
    const nextValue = selectionValue(nextKeys, mode);
    // A new arrow movement can retry a refused choice or reverse a request back to the committed choice.
    const selectionChanged = !equalKeys(state.selectedKeys, nextKeys)
      || (radioArrow && controlled && state.requestedValue !== undefined && nextValue !== state.requestedValue);
    const inputChanged = committedInput !== undefined
      && (inputControlled ? state.draftValue !== committedInput : state.inputValue !== committedInput);
    if (!selectionChanged && !inputChanged) return false;
    const partial: { -readonly [Key in keyof UIFnSelectionState]?: UIFnSelectionState[Key] } = {
      announcement: `${reason}:${nextKeys.length}`,
      lastErrorCode: null,
      lastError: null,
    };
    let pendingSequence = state.pendingSequence;
    if (selectionChanged) {
      if (controlled) {
        pendingSequence += 1;
        partial.requestedValue = nextValue;
        partial.pendingSequence = pendingSequence;
        pendingRadio = radioArrow && nextKeys[0]
          ? { key: nextKeys[0], sequence: pendingSequence, focus: radioArrow.focus }
          : undefined;
      } else {
        partial.selectedKeys = nextKeys;
        partial.requestedValue = undefined;
      }
    }
    if (committedInput !== undefined) {
      if (inputControlled) {
        pendingSequence = Math.max(pendingSequence, state.pendingSequence + 1);
        partial.draftValue = committedInput;
        partial.pendingSequence = pendingSequence;
      } else {
        partial.inputValue = committedInput;
        partial.draftValue = committedInput;
        // The chosen label becomes the query, so focus moves onto an option it shows in the same update.
        Object.assign(partial, repairedFocus(committedInput, { ...store.getQueuedState(), ...partial }));
        // The app's filter can destroy the controller during that repair; nothing is then chosen or reported.
        if (torndown) return false;
      }
    }
    if (committedInput !== undefined && inputControlled) awaitInputSync();
    patch(partial);
    // A subscriber can destroy the controller on that update; a destroyed controller reports nothing.
    if (torndown) return true;
    // A callback can destroy the controller too; the ones after it are then not called.
    if (selectionChanged) inputs.onValueChange?.(nextValue);
    if (!torndown && selectionChanged && config.booleanAlias === 'checked') inputs.onCheckedChange?.(
      store.getState().indeterminate && nextKeys.length > 0 ? 'indeterminate' : nextKeys.length > 0,
    );
    if (!torndown && selectionChanged && config.booleanAlias === 'pressed') inputs.onPressedChange?.(nextKeys.length > 0);
    if (!torndown && selectionChanged) inputs.onAnnouncement?.(`${reason}:${nextKeys.length}`);
    if (!torndown && committedInput !== undefined) inputs.onInputValueChange?.(committedInput);
    void modality;
    return true;
  };

  // Settles the last radio arrow request with a supplied value. Call it before that value goes out, since publishing can
  // replace the focused radio, and call `restore` after.
  const settleRadio = (nextKeys: readonly string[], sequence: number, syncSequence?: number) => {
    const { requestedValue, settledSequence } = store.getQueuedState();
    const pending = pendingRadio?.sequence === sequence ? pendingRadio : undefined;
    const matchesRequest = pending !== undefined && nextKeys.includes(pending.key);
    const waiting = pending !== undefined && syncSequence === undefined && !matchesRequest;
    const ownsFocus = pending?.focus?.ownsFocus();
    // Even a matching value-only update can belong to an earlier arrow. Keep the anchor while it owns focus.
    if (!waiting && (syncSequence !== undefined || !ownsFocus)) pendingRadio = undefined;
    return {
      stillRequested: waiting ? { requestedValue, settledSequence } : {},
      restore() {
        if (!pending || !ownsFocus || (syncSequence !== undefined && !matchesRequest)) return;
        // The framework can render the accepted value after update() returns. Restore only if that request still owns focus.
        queueMicrotask(() => {
          const current = store.getQueuedState();
          if (reached(pending.key) && current.pendingSequence === sequence
            && (pendingRadio === pending || current.selectedKeys.includes(pending.key))) pending.focus?.restore();
        });
      },
    };
  };

  const syncSelection = (value: UIFnSelectionValue, syncSequence?: number) => {
    const state = store.getState();
    const sequence = syncSequence ?? state.pendingSequence;
    if (sequence < state.pendingSequence) {
      patch({ staleSyncCount: state.staleSyncCount + 1, lastErrorCode: 'UIFN_CONTROLLED_UPDATE_STALE' });
      return;
    }
    const nextKeys = controlled ? normalizeSelectionValue(value, mode) : validKeys(normalizeSelectionValue(value, mode));
    const radio = settleRadio(nextKeys, sequence, syncSequence);
    patch({
      selectedKeys: nextKeys,
      requestedValue: undefined,
      settledSequence: sequence,
      lastErrorCode: null,
      lastError: null,
      ...radio.stillRequested,
    });
    radio.restore();
  };

  // The state for a value supplied in the same update as new items, when it stands as it is: not older than the last
  // request, and either empty where that is allowed or naming an item of the list.
  const suppliedSelection = (supplied: SuppliedSelection | undefined): Partial<UIFnSelectionState> | null => {
    // Read after the app's filter and adapter ran for the new items, since they can make a request of their own.
    const state = store.getQueuedState();
    const sequence = supplied?.syncSequence ?? state.pendingSequence;
    if (!controlled || supplied?.value === undefined || sequence < state.pendingSequence) return null;
    const keys = normalizeSelectionValue(supplied.value, mode);
    const nullable = supplied.nullable ?? state.nullable;
    const stands = keys.length === 0
      ? nullable
      : keys.some((key) => items.some((item) => item.id === key));
    return stands
      ? { selectedKeys: keys, nullable, requestedValue: undefined, settledSequence: sequence, lastErrorCode: null, lastError: null }
      : null;
  };

  // A supplied value that stands goes out together with the items, and the app is asked for no repair. Returns whether
  // it did, so that update() does not sync it a second time.
  const replaceItems = (nextItems: readonly TItem[], supplied?: SuppliedSelection): boolean => {
    const state = store.getQueuedState();
    // An editable combobox keeps its focus among the options its query shows, measured by its place in the list shown
    // before, so removing the focused option moves focus to the next shown one.
    const filtered = Boolean(config.editable && config.inputRole === 'combobox' && state.inputValue);
    const previousOrder = filtered ? state.visibleItems : items.map((item) => item.id);
    const previousIndex = state.focusedItem === null ? 0 : Math.max(0, previousOrder.indexOf(state.focusedItem));
    items = normalizeUIFnSelectionItems(nextItems, adapter);
    const shown = filtered ? new Set(visibleKeys(items, state.inputValue, currentFilter(), state.locale)) : null;
    const repairedFocus = reconcileCollectionKey(createListCollection({ items: shown ? items.filter((item) => shown.has(item.id)) : items, getKey: (item) => item.id, isDisabled: (item) => item.disabled }), {
      previousKey: state.focusedItem,
      previousIndex,
    });
    let repaired = validKeys(state.selectedKeys);
    if (!state.nullable && repaired.length === 0 && enabledKeys().length > 0) repaired = Object.freeze([enabledKeys()[0]!]);
    const selection = suppliedSelection(supplied);
    if (selection) {
      const queued = store.getQueuedState();
      const focus = { focusedItem: repairedFocus, highlightedItem: repairedFocus };
      const radio = settleRadio(selection.selectedKeys!, selection.settledSequence!, supplied?.syncSequence);
      const accepted = materialize({ ...queued, ...selection, ...radio.stillRequested, ...focus });
      if (torndown) return false;
      // The app's filter ran once more for that state. A request it made is newer: it stays, and update() then syncs the
      // value against it.
      if (store.getQueuedState().pendingSequence !== queued.pendingSequence) {
        patch(focus);
        return false;
      }
      store.setState(accepted);
      radio.restore();
      return true;
    }
    if (controlled && !equalKeys(repaired, state.selectedKeys)) {
      const requested = selectionValue(repaired, mode);
      patch({ focusedItem: repairedFocus, highlightedItem: repairedFocus, requestedValue: requested, pendingSequence: state.pendingSequence + 1 });
      if (!torndown) inputs.onValueChange?.(requested);
    } else {
      patch({ selectedKeys: repaired, focusedItem: repairedFocus, highlightedItem: repairedFocus });
    }
    return false;
  };

  // A controlled input shows what was typed until its owner answers, so the caret stays put. An owner that keeps its
  // value (rejecting the edit) never syncs, because adapters pass on changed inputs only: once the task ends without a
  // sync, the field goes back to the owner's value.
  let inputSyncTimer: unknown;
  const clearInputSync = () => {
    if (inputSyncTimer !== undefined) runtime.scheduler.clearTimeout(inputSyncTimer);
    inputSyncTimer = undefined;
  };
  const awaitInputSync = () => {
    clearInputSync();
    if (torndown) return;
    inputSyncTimer = runtime.scheduler.setTimeout(() => {
      inputSyncTimer = undefined;
      if (torndown) return;
      const current = store.getState();
      if (current.draftValue !== current.inputValue && !current.composing) patch({ draftValue: current.inputValue });
    }, 0);
  };

  // A controlled owner commits a requested open state later, so several handlers of one event (a dismissing layer
  // and the input both handling one Escape) would each ask again. The same request is made once until the owner
  // syncs its state or the task ends.
  let requestedOpen: boolean | null = null;
  let requestTimer: unknown;
  const clearOpenRequest = () => {
    if (requestTimer !== undefined) runtime.scheduler.clearTimeout(requestTimer);
    requestTimer = undefined;
    requestedOpen = null;
  };
  const setOpen = (next: boolean, sync = false) => {
    // A subscriber can destroy the controller while an input edit publishes; the edit then opens nothing.
    if (torndown) return;
    if (sync) clearOpenRequest();
    const state = store.getState();
    if (state.open === next) return;
    if (!next) typeahead = EMPTY_UIFN_TYPEAHEAD;
    if (openControlled && !sync) {
      if (requestedOpen === next) return;
      clearOpenRequest();
      requestedOpen = next;
      requestTimer = runtime.scheduler.setTimeout(() => {
        requestTimer = undefined;
        requestedOpen = null;
      }, 0);
      inputs.onOpenChange?.(next);
    } else patch({ open: next });
    if (!sync && !openControlled && !torndown) inputs.onOpenChange?.(next);
  };

  const commitInput = (next: string, sync = false, sequence = store.getState().pendingSequence) => {
    const state = store.getState();
    if (sync && sequence < state.pendingSequence) {
      patch({ staleSyncCount: state.staleSyncCount + 1, lastErrorCode: 'UIFN_CONTROLLED_UPDATE_STALE' });
      return;
    }
    if (inputControlled && !sync) {
      // Armed before the draft is published, so a subscriber that destroys the controller also clears it.
      awaitInputSync();
      patch({ draftValue: next, pendingSequence: state.pendingSequence + 1 });
      if (!torndown) inputs.onInputValueChange?.(next);
      return;
    }
    if (sync) clearInputSync();
    // The focus repair goes out in the same update as the new query, so a subscriber that destroys the controller on
    // that update sees no second write.
    patch({ inputValue: next, draftValue: next, settledSequence: sync ? sequence : state.settledSequence, lastErrorCode: null, ...repairedFocus(next) });
    if (!sync && !torndown) inputs.onInputValueChange?.(next);
  };

  // When the query changes, an editable combobox's focus moves onto an option the list still shows (the first one if
  // its focus had none or is now hidden), so Enter and the highlight follow what the user sees.
  function repairedFocus(
    query: string,
    state: Pick<UIFnSelectionState, 'locale' | 'focusedItem' | 'highlightedItem'> = store.getQueuedState(),
  ): Partial<Pick<UIFnSelectionState, 'focusedItem' | 'highlightedItem'>> {
    if (!config.editable || config.inputRole !== 'combobox') return {};
    const visible = query ? new Set(visibleKeys(items, query, currentFilter(), state.locale)) : null;
    const shown = createListCollection({
      items: visible ? items.filter((item) => visible.has(item.id)) : items,
      getKey: (item) => item.id,
      isDisabled: (item) => item.disabled,
    });
    if (state.focusedItem !== null && shown.enabledKeys.includes(state.focusedItem)) return {};
    const next = reconcileCollectionKey(shown, { previousKey: null });
    return next === state.focusedItem && next === state.highlightedItem ? {} : { focusedItem: next, highlightedItem: next };
  }

  const collection = (isDisabled?: (key: string) => boolean) => createListCollection({
    items: items.filter((item) => store.getState().visibleItems.includes(item.id)),
    getKey: (item) => item.id,
    getTextValue: (item) => item.textValue,
    isDisabled: (item) => item.disabled || (isDisabled?.(item.id) ?? false),
  });

  // What was typed at a list without a text field. Choosing, closing or moving with another key starts it afresh.
  let typeahead = EMPTY_UIFN_TYPEAHEAD;
  // The arguments of a search. It leaves `loop` out, which limits the arrow keys only: typing always searches the whole
  // list, as a native select does.
  const searchOptions = () => ({ collection: collection(), locale: store.getState().locale, now: runtime.now() });
  // The item that typing this character moves to, or null when no enabled item starts with what was typed.
  const typeaheadMatch = (key: string, currentKey: string | null): string | null => {
    const options = searchOptions();
    const lower = key.toLocaleLowerCase(options.locale);
    // Some letters (İ) become two characters in lower case; those stay as typed, so a repeat is still seen as one.
    const typed = Array.from(lower).length === 1 ? lower : key;
    const next = advanceTypeahead(typeahead, typed, options);
    // The same character typed again after the timeout still cycles; what follows it starts from that one character.
    const repeated = next.query === typed && typeahead.query !== ''
      && Array.from(typeahead.query).every((character) => character === typed);
    typeahead = next;
    const query = repeated ? typed + typed : next.query;
    // With no current item, a search that finds nothing is told apart from one the current item already matches.
    if (findTypeaheadMatch({ ...options, query, currentKey: null }) === null) return null;
    return findTypeaheadMatch({ ...options, query, currentKey });
  };
  // Space chooses the item, unless it continues a search under way that an item matches ("new y" for New York).
  const continuesSearch = (): boolean => {
    if (typeahead.query === '') return false;
    const options = searchOptions();
    const { query } = advanceTypeahead(typeahead, ' ', options);
    return query !== ' ' && findTypeaheadMatch({ ...options, query, currentKey: null }) !== null;
  };
  const typesAhead = (key: string): boolean => Boolean(config.typeahead) && !store.getState().disabled
    && (key === ' ' ? continuesSearch() : isUIFnPrintableKey(key));
  const moveByTyping = (key: string, currentKey: string | null): string | null => {
    const match = typeaheadMatch(key, currentKey);
    if (match === null) return currentKey;
    // Compared with the highlight, not with the current item: a click or an arrow key can leave it on another item than
    // the one that has focus and receives the key.
    if (match !== store.getQueuedState().highlightedItem) patch({ focusedItem: match, highlightedItem: match });
    return match;
  };
  // A subscriber can disable or destroy the list, or disable or remove the item, as the item is highlighted. Focus then
  // stays where it is.
  const reached = (key: string): boolean => {
    const state = store.getQueuedState();
    return !torndown && !state.disabled && state.highlightedItem === key;
  };
  // A keydown on the trigger or an item that searches the list. Handling it cancels it, so page shortcuts bound to the
  // same character do not run as well. Typed at an item (named by its part), focus moves to the match at once, so the
  // next key reaches it.
  const typeaheadEvent = (event: UIFnPartEvent | undefined, currentKey: string | null, itemPart?: string): boolean => {
    const key = event?.key ?? '';
    if (!typesAhead(key)) return false;
    if (imeKey(event) || modifiedKey(event)) return true;
    event?.preventDefault?.();
    const next = moveByTyping(key, currentKey);
    if (itemPart && next && next !== currentKey && reached(next)) focusUIFnItem(event, ids.item(itemPart, next), next);
    return true;
  };

  // Checkbox and RadioGroup keep a native input in their label: a click on the label text, the box, Space and a form
  // reset all go through the controller, and each change is reported once.
  const labelledChoice = config.primitive === 'Checkbox' || config.primitive === 'RadioGroup';
  const blurRadio = (event: UIFnPartEvent | undefined) => {
    const pending = pendingRadio;
    if (!pending?.focus) return;
    const { focus } = pending;
    if (focus.blurredToAnotherElement(event)) {
      pending.focus = undefined;
      return;
    }
    // Removing the radio can fire blur before the node disconnects. Check after the DOM update to distinguish that
    // from an ordinary blur that leaves the original radio in the group.
    queueMicrotask(() => {
      if (pendingRadio === pending && !focus.ownsFocus()) pending.focus = undefined;
    });
  };

  const moveHighlight = (key: string, currentKey: string | null, isDisabled?: (key: string) => boolean) => {
    const { orientation, direction } = store.getState();
    const next = getNextCollectionKey({
      collection: collection(isDisabled), key, currentKey, orientation, direction, loop: inputs.loop ?? true,
    });
    if (next !== currentKey) {
      typeahead = EMPTY_UIFN_TYPEAHEAD;
      patch({ focusedItem: next, highlightedItem: next });
    }
    return next;
  };

  const actions: UIFnSelectionActions<TItem> = {
    select(key, modality) {
      const committedInput = config.editable && mode === 'single'
        ? items.find((item) => item.id === key)?.textValue
        : undefined;
      requestSelection(
        selectRequest(key),
        'select',
        modality,
        committedInput,
      );
    },
    toggle(key = 'on', modality) {
      requestSelection(toggleRequest(key), 'toggle', modality);
      if (config.booleanAlias === 'checked') patch({ indeterminate: false });
    },
    toggleItem(key, modality) {
      this.toggle(key, modality);
    },
    setChecked(checked) {
      patch({ indeterminate: checked === 'indeterminate' });
      requestSelection(checked === false ? [] : ['on'], 'set-checked');
    },
    syncChecked(checked) {
      patch({ indeterminate: checked === 'indeterminate' });
      syncSelection(checked === false ? null : 'on');
    },
    setPressed(pressed) {
      requestSelection(pressed ? ['on'] : [], 'set-pressed');
    },
    syncPressed(pressed) {
      syncSelection(pressed ? 'on' : null);
    },
    clear(modality) {
      requestSelection([], 'clear', modality);
      if (config.editable) commitInput('');
    },
    focusItem(key) {
      const next = key === null ? null : collection().enabledKeys.includes(key) ? key : store.getState().focusedItem;
      patch({ focusedItem: next, highlightedItem: next });
    },
    highlightItem(key) {
      this.focusItem(key);
    },
    handleKeyDown(key, currentKey = store.getState().focusedItem) {
      const state = store.getState();
      if (state.composing) return currentKey ?? null;
      if (typesAhead(key)) return moveByTyping(key, currentKey ?? null);
      if (key === 'Enter' || key === ' ') {
        typeahead = EMPTY_UIFN_TYPEAHEAD;
        if (currentKey) {
          (config.activation ?? (mode === 'multiple' ? 'toggle' : 'select')) === 'toggle'
            ? this.toggle(currentKey, 'keyboard')
            : this.select(currentKey, 'keyboard');
          if (config.closeOnSelect && mode === 'single') setOpen(false);
        }
        return currentKey ?? null;
      }
      if (key === 'Escape') {
        setOpen(false);
        return currentKey ?? null;
      }
      return moveHighlight(key, currentKey ?? null);
    },
    setItems(nextItems) {
      replaceItems(nextItems);
    },
    setOptions(nextItems) {
      this.setItems(nextItems);
    },
    registerItem(item) {
      const normalized = normalizeUIFnSelectionItems([item], adapter)[0]!;
      const key = normalized.id;
      registrationCounts.set(key, (registrationCounts.get(key) ?? 0) + 1);
      if (!items.some((entry) => entry.id === key)) {
        dynamicallyRegistered.add(key);
        const normalizedAdapter = adapter;
        adapter = undefined;
        this.setItems([...items, normalized] as unknown as readonly TItem[]);
        adapter = normalizedAdapter;
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const remaining = Math.max(0, (registrationCounts.get(key) ?? 1) - 1);
        if (remaining > 0) {
          registrationCounts.set(key, remaining);
          return;
        }
        registrationCounts.delete(key);
        if (!dynamicallyRegistered.delete(key)) return;
        const normalizedAdapter = adapter;
        adapter = undefined;
        this.setItems(items.filter((entry) => entry.id !== key) as unknown as readonly TItem[]);
        adapter = normalizedAdapter;
      };
    },
    registerOption(item) {
      return this.registerItem(item);
    },
    unregisterItem(key) {
      registrationCounts.delete(key);
      dynamicallyRegistered.delete(key);
      const retained = items.filter((item) => item.id !== key) as unknown as readonly TItem[];
      const normalizedAdapter = adapter;
      adapter = undefined;
      this.setItems(retained);
      adapter = normalizedAdapter;
    },
    unregisterOption(key) {
      this.unregisterItem(key);
    },
    addValue(value) {
      const key = value.trim();
      if (!key || items.some((item) => item.id === key)) return;
      const normalizedAdapter = adapter;
      adapter = undefined;
      this.setItems([...items, { id: key, value: key, label: key, textValue: key, disabled: false, serializedValue: key }] as unknown as readonly TItem[]);
      adapter = normalizedAdapter;
      requestSelection([...store.getState().selectedKeys, key], 'add-value');
      commitInput('');
    },
    removeValue(value) {
      requestSelection(store.getState().selectedKeys.filter((key) => key !== value), 'remove-value');
      this.unregisterItem(value);
    },
    paste(value) {
      if (store.getState().composing) {
        patch({ draftValue: value });
        return;
      }
      for (const token of value.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean)) this.addValue(token);
    },
    setItemDisabled(key, disabled) {
      const retained = items.map((item) => item.id === key ? { ...item, disabled } : item) as unknown as readonly TItem[];
      const normalizedAdapter = adapter;
      adapter = undefined;
      this.setItems(retained);
      adapter = normalizedAdapter;
    },
    setValue(value) {
      requestSelection(normalizeSelectionValue(value, mode), 'set-value');
    },
    syncValue(value, sequence) {
      syncSelection(value, sequence);
    },
    setOpen(open) {
      setOpen(open);
    },
    syncOpen(open) {
      setOpen(open, true);
    },
    setInputValue(value) {
      if (!ensureInteractive()) return;
      if (store.getState().composing) patch({ draftValue: value });
      else commitInput(value);
      setOpen(true);
    },
    syncInputValue(value, sequence) {
      commitInput(value, true, sequence);
    },
    compositionStart() {
      if (!ensureInteractive()) return;
      patch({ composing: true, draftValue: store.getState().inputValue });
    },
    compositionUpdate(value) {
      if (!store.getState().composing) {
        throw createUIFnError({ code: 'UIFN_IME_COMMIT_EARLY', component: config.primitive });
      }
      patch({ draftValue: value });
    },
    compositionEnd(value) {
      if (!store.getState().composing) return;
      patch({ composing: false });
      commitInput(value);
      setOpen(true);
    },
    reset() {
      const state = store.getState();
      let resetKeys = validKeys(defaultKeys);
      if (!state.nullable && resetKeys.length === 0 && enabledKeys().length > 0) {
        resetKeys = Object.freeze([enabledKeys()[0]!]);
      }
      const indeterminate = config.booleanAlias === 'checked' && inputs.defaultChecked === 'indeterminate';
      const changed = !equalKeys(state.selectedKeys, resetKeys) || state.indeterminate !== indeterminate;
      if (controlled) {
        const requested = selectionValue(resetKeys, mode);
        patch({ requestedValue: requested, pendingSequence: state.pendingSequence + 1 });
        // A subscriber can destroy the controller on that request; the reset then stops.
        if (torndown) return;
        inputs.onValueChange?.(requested);
      } else {
        patch({ selectedKeys: resetKeys, requestedValue: undefined, indeterminate });
        if (labelledChoice && changed && !torndown) inputs.onValueChange?.(selectionValue(resetKeys, mode));
      }
      if (labelledChoice && changed && !torndown && config.booleanAlias === 'checked') {
        inputs.onCheckedChange?.(indeterminate ? 'indeterminate' : resetKeys.length > 0);
      }
      // The app's filter or onValueChange can destroy the controller on that step; the reset then stops.
      if (torndown) return;
      if (!inputControlled) {
        const query = inputs.defaultInputValue ?? '';
        patch({ inputValue: query, draftValue: query, composing: false, ...repairedFocus(query) });
      }
      setOpen(false, !openControlled);
    },
    setFieldsetDisabled(disabled) {
      fieldsetDisabled = disabled;
      patch({ disabled: intrinsicDisabled || fieldsetDisabled });
    },
    getFormValues() {
      return store.getState().formValues;
    },
    getFormValue() {
      return store.getState().formValue;
    },
    getHiddenInput() {
      const state = store.getState();
      return state.name ? Object.freeze({ name: state.name, value: state.formValues[0] ?? '', disabled: state.disabled, required: state.required, form: state.form }) : null;
    },
  };

  // An arrow key, Home or End pressed at an item that is a Tab stop. Focus moves with the highlight, which also scrolls
  // the item into view. As in a native radio group, all four arrow keys work in a group of radios and choose the item
  // they reach; Home and End only move there.
  const movesDOMFocus = ['Listbox', 'RadioGroup', 'SegmentGroup', 'CheckboxGroup', 'ToggleGroup'].includes(config.primitive);
  const moveEvent = (event: UIFnPartEvent | undefined, currentKey: string | null, itemPart: string): boolean => {
    const key = event?.key ?? '';
    const state = store.getState();
    const arrow = /^Arrow(?:Up|Down|Left|Right)$/.test(key);
    if (!movesDOMFocus || !currentKey || state.disabled) return false;
    if (!arrow && key !== 'Home' && key !== 'End') return false;
    const radio = config.itemRole === 'radio';
    const horizontal = state.orientation === 'horizontal';
    const crossAxis = arrow && (key === 'ArrowLeft' || key === 'ArrowRight') !== horizontal;
    if (crossAxis && !radio && !(config.primitive === 'Listbox' && horizontal)) return false;
    // With a modifier these are browser shortcuts, such as Alt and ArrowLeft to go back.
    if (event?.ctrlKey || event?.altKey || event?.metaKey) return true;
    event?.preventDefault?.();
    let move = key;
    if (crossAxis) {
      const forward = key === 'ArrowDown' || key === (state.direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
      if (horizontal) move = forward === (state.direction === 'rtl') ? 'ArrowLeft' : 'ArrowRight';
      else move = forward ? 'ArrowDown' : 'ArrowUp';
    }
    if (state.composing) return true;
    const isNativeDisabled = getUIFnNativeDisabledItems(event);
    const next = moveHighlight(move, currentKey, (key) => isNativeDisabled(ids.item(itemPart, key), key));
    if (!next || next === currentKey || !reached(next)) return true;
    focusUIFnItem(event, ids.item(itemPart, next), next, radio && arrow ? (focus) => {
      // A focus handler of the app can disable or destroy the group too.
      const current = store.getQueuedState();
      if (!reached(next) || current.readOnly) return false;
      return requestSelection(selectRequest(next), 'select', 'keyboard', undefined, { focus }) && reached(next);
    } : undefined);
    return true;
  };

  // Whether Enter in the input chooses an option the user can see: the list is shown (a Command's always is), the control
  // is writable and the focused option is visible and enabled. Only then is the key cancelled.
  const enterReachesOption = (event: UIFnPartEvent | undefined): boolean => {
    const state = store.getState();
    const focused = state.focusedItem;
    if (!focused || state.composing || imeKey(event)) return false;
    if (state.disabled || state.readOnly || config.inputRole !== 'combobox') return false;
    if (!state.open && config.primitive !== 'Command') return false;
    // While a controlled edit waits for its owner, the list still filters on the previous query: Enter chooses nothing.
    if (inputControlled && state.draftValue !== state.inputValue) return false;
    const item = state.items.find((entry) => entry.id === focused);
    return Boolean(item && !item.disabled && state.visibleItems.includes(focused));
  };
  const choosesFromShownList = (event: UIFnPartEvent | undefined): boolean => {
    if (!enterReachesOption(event)) return false;
    const state = store.getState();
    const focused = state.focusedItem!;
    const item = state.items.find((entry) => entry.id === focused)!;
    const closes = Boolean(config.closeOnSelect && state.open && mode === 'single');
    // Enter asks for what select or toggle would; a non-nullable control that rejects it (the last selected option of a
    // multi-select toggled off) changes nothing, so the key stays with the form and enclosing shortcuts.
    const activation = config.activation ?? (mode === 'multiple' ? 'toggle' : 'select');
    const requested = requestableKeys(activation === 'toggle' ? toggleRequest(focused) : selectRequest(focused));
    if (!closes && !selectionAllowed(requested)) return false;
    // Choosing the option already chosen, with its label already in the field and no popup to close, does nothing.
    if (mode === 'single' && state.selectedKeys.includes(focused)) {
      const text = inputControlled ? state.draftValue : state.inputValue;
      if (text === item.textValue && !closes) return false;
    }
    return true;
  };

  // The options of an editable combobox (Command, Combobox, Autocomplete). TagsInput chips keep their roving tab stop.
  const listOptions = Boolean(config.editable && config.inputRole === 'combobox');

  const generatedFor = (part: string, key: string | null): UIFnPartProps => {
    const state = store.getState();
    const item = key ? state.items.find((entry) => entry.id === key) : undefined;
    const selected = key ? state.selectedKeys.includes(key) : false;
    const itemId = key ? ids.item(part, key) : ids.ids[part] ?? `${ids.rootId}-${part}`;
    const describedby = [inputs.descriptionId, state.invalid ? (inputs.errorId ?? ids.ids.error) : undefined].filter(Boolean).join(' ') || undefined;
    const dataState = config.booleanAlias === 'checked'
      ? state.indeterminate ? 'indeterminate' : selected ? 'checked' : 'unchecked'
      : config.booleanAlias === 'pressed' ? selected ? 'on' : 'off'
        : selected ? 'checked' : state.open ? 'open' : 'idle';
    const common: UIFnPartProps = {
      id: itemId,
      data: {
        state: dataState,
        disabled: state.disabled || (item?.disabled ?? false),
        readonly: state.readOnly,
        invalid: state.invalid,
        value: key ?? undefined,
      },
    };
    if (part === 'root') return {
      ...common,
      role: config.rootRole,
      tabIndex: config.itemPart === 'root' ? (state.disabled ? -1 : 0) : undefined,
      disabled: config.itemPart === 'root' ? state.disabled : undefined,
      attributes: config.itemPart === 'root' ? { type: 'button' } : undefined,
      aria: config.rootRole || config.itemPart === 'root' ? {
        labelledby: ids.ids.label,
        describedby,
        disabled: state.disabled,
        required: config.rootRole === 'radiogroup' ? state.required : undefined,
        invalid: state.invalid,
        pressed: config.itemPart === 'root' ? state.pressed : undefined,
      } : undefined,
      on: config.itemPart === 'root'
        ? { click: () => actions.toggle('on', 'pointer'), keydown: (event) => actions.handleKeyDown(event?.key ?? '', 'on') }
        : config.primitive === 'Checkbox' && (state.disabled || state.readOnly)
          ? { click: () => actions.toggle('on', 'pointer') }
          : undefined,
    };
    if (part === 'label') return common;
    if (part === 'control' && config.itemPart !== 'control') return common;
    if (part === 'input') return {
      ...common,
      role: config.inputRole,
      tabIndex: state.disabled ? -1 : 0,
      disabled: state.disabled,
      aria: {
        labelledby: ids.ids.label,
        describedby,
        expanded: config.inputRole === 'combobox' ? state.open : undefined,
        controls: config.inputRole === 'combobox' ? ids.ids[contentPart] : undefined,
        // Only an option the user can see: the list is shown (a Command's always is) and the option is not filtered out.
        activedescendant: config.inputRole === 'combobox' && state.highlightedItem
          && (state.open || config.primitive === 'Command') && state.visibleItems.includes(state.highlightedItem)
          ? ids.item(config.itemPart ?? 'item', state.highlightedItem)
          : undefined,
        autocomplete: config.inputRole === 'combobox' ? 'list' : undefined,
        invalid: state.invalid,
        required: state.required,
      },
      attributes: {
        // While composing, or while a controlled owner has yet to sync what was typed, the field keeps the typed
        // text: writing the last synced value back would move the caret to the end.
        value: state.composing || inputControlled ? state.draftValue : state.inputValue,
        placeholder: state.placeholder,
        autocomplete: 'off',
        readonly: state.readOnly,
      },
      on: {
        input: (event) => actions.setInputValue(eventValue(event)),
        keydown: (event) => {
          const key = event?.key ?? '';
          // A key that is part of an IME composition belongs to the IME: no tag commit, removal or choice.
          if (config.editable && (imeKey(event) || store.getState().composing)) return;
          // The text the field shows: a controlled draft its owner has yet to sync counts.
          const shownText = () => {
            const current = store.getState();
            return inputControlled ? current.draftValue : current.inputValue;
          };
          if (
            config.inputCommitKeys?.includes(key)
            && shownText().trim().length > 0
          ) {
            event?.preventDefault?.();
            actions.addValue(shownText());
            return;
          }
          if (
            config.inputCommitKeys
            && key === 'Backspace'
            && shownText().length === 0
          ) {
            const lastValue = store.getState().selectedKeys.at(-1);
            if (lastValue) actions.removeValue(lastValue);
            return;
          }
          // Space types a space in an editable field; it never chooses the highlighted item.
          if (config.editable && key === ' ') return;
          // Enter that chooses the highlighted item is handled here, so a form does not submit and a keyboard
          // shortcut bound to the same keys (which skips cancelled events) does not run as well.
          if (key === 'Enter' && choosesFromShownList(event)) event?.preventDefault?.();
          // In an editable combobox, Enter chooses only an option the user can see; otherwise it is left to the form.
          if (key === 'Enter' && listOptions && !enterReachesOption(event)) return;
          actions.handleKeyDown(key);
        },
        compositionstart: () => actions.compositionStart(),
        compositionupdate: (event) => actions.compositionUpdate(event?.data ?? eventValue(event)),
        compositionend: (event) => actions.compositionEnd(event?.data ?? eventValue(event)),
      },
    };
    if (part === 'trigger') return {
      ...common,
      data: { ...common.data, state: state.open ? 'open' : 'closed' },
      role: config.triggerRole ?? 'button',
      tabIndex: state.disabled ? -1 : 0,
      disabled: state.disabled,
      attributes: { type: 'button' },
      aria: {
        labelledby: config.primitive === 'Select' ? ids.ids.label : undefined,
        expanded: state.open,
        controls: ids.ids[contentPart],
        disabled: state.disabled,
        activedescendant: config.triggerRole === 'combobox' && state.open && state.highlightedItem
          ? ids.item(config.itemPart ?? 'item', state.highlightedItem)
          : undefined,
      },
      on: {
        click: () => actions.setOpen(!store.getState().open),
        keydown: (event) => {
          const key = event?.key ?? '';
          const current = store.getState();
          if (key === 'Escape') {
            if (current.open) {
              event?.preventDefault?.();
              actions.setOpen(false);
            }
            return;
          }
          if (key === 'Tab') {
            if (current.open) actions.setOpen(false);
            return;
          }
          if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
            event?.preventDefault?.();
            if (!current.open) actions.setOpen(true);
            actions.handleKeyDown(key, current.highlightedItem);
            return;
          }
          if (typeaheadEvent(event, current.highlightedItem)) return;
          if (current.open && (key === 'Enter' || key === ' ')) {
            event?.preventDefault?.();
            actions.handleKeyDown(key, current.highlightedItem);
          }
        },
      },
    };
    if (part === 'clear') return { ...common, role: 'button', disabled: state.disabled || state.readOnly, attributes: { type: 'button' }, aria: { label: 'Clear' }, on: { click: () => actions.clear('pointer') } };
    if (part === contentPart) return {
      ...common,
      role: config.contentRole,
      hidden: !state.open && config.primitive !== 'Listbox' && config.primitive !== 'Command',
      aria: { labelledby: ids.ids.label, multiselectable: mode === 'multiple' },
    };
    if (part === 'group') return { ...common, role: 'group' };
    if (part === 'groupHeading') return { ...common, role: 'presentation' };
    if (part === 'separator') return {
      ...common,
      role: config.primitive === 'Command' ? 'presentation' : 'separator',
      aria: config.primitive === 'Command' ? { hidden: true } : undefined,
    };
    if (part === 'empty' || part === 'loading') return {
      ...common,
      role: config.primitive === 'Command' ? undefined : 'status',
      aria: { live: 'polite' },
      hidden: part === 'empty' ? !state.emptyStateShown : undefined,
    };
    if ((config.primitive === 'CheckboxGroup' || config.primitive === 'RadioGroup') && part === 'item') {
      return common;
    }
    if (part === config.itemPart || part === 'item' || part === 'itemControl') return {
      ...common,
      hidden: key ? !state.visibleItems.includes(key) : undefined,
      attributes: (
        (config.primitive === 'Checkbox' && part === 'control')
        || (config.primitive === 'Toggle' && part === 'root')
        || (['CheckboxGroup', 'RadioGroup'].includes(config.primitive) && part === 'itemControl')
        || (['SegmentGroup', 'ToggleGroup'].includes(config.primitive) && part === 'item')
      ) ? { type: 'button' } : common.attributes,
      // An editable primitive keeps focus in its input and names the active option through aria-activedescendant,
      // so its options stay out of the Tab order and the highlighted one is marked with data-highlighted.
      data: listOptions ? { ...common.data, highlighted: key !== null && state.highlightedItem === key } : common.data,
      role: part === 'itemControl' ? (config.itemRole === 'checkbox' ? 'checkbox' : 'radio') : config.itemRole,
      tabIndex: !listOptions && state.focusedItem === key ? 0 : -1,
      disabled: state.disabled || (item?.disabled ?? false),
      aria: {
        selected: config.selectionAria === 'selected' ? selected : undefined,
        checked: config.selectionAria === 'checked'
          ? (config.booleanAlias === 'checked' && state.indeterminate ? 'mixed' : selected)
          : undefined,
        pressed: config.selectionAria === 'pressed' ? selected : undefined,
        disabled: state.disabled || (item?.disabled ?? false),
      },
      on: {
        blur: config.itemRole === 'radio' ? blurRadio : undefined,
        click: (event) => {
          // Checkbox.Control is a button inside its label root. Cancelling the
          // label's native activation prevents the visually hidden form input
          // from toggling a second time after the controller has committed.
          if (config.primitive === 'Checkbox') event?.preventDefault?.();
          if (!key) return;
          typeahead = EMPTY_UIFN_TYPEAHEAD;
          (config.activation ?? (mode === 'multiple' ? 'toggle' : 'select')) === 'toggle'
            ? actions.toggle(key, 'pointer')
            : actions.select(key, 'pointer');
          if (config.closeOnSelect && mode === 'single') actions.setOpen(false);
        },
        keydown: (event) => {
          // The box is a button: without this, the click the browser makes of the key would change it a second time.
          if (labelledChoice && (event?.key === ' ' || event?.key === 'Enter')) event.preventDefault?.();
          if (!typeaheadEvent(event, key, part) && !moveEvent(event, key, part)) actions.handleKeyDown(event?.key ?? '', key);
        },
      },
    };
    if (part === 'indicator' || part === 'itemIndicator') {
      return { ...common, hidden: !selected, aria: { hidden: !selected } };
    }
    if (part === 'hiddenInput') {
      const nativeChoice = config.primitive === 'Checkbox'
        || config.primitive === 'CheckboxGroup'
        || config.primitive === 'RadioGroup';
      const nativeItem = nativeChoice || mode === 'multiple'
        ? (item ?? (config.primitive === 'Checkbox' ? state.items[0] : undefined))
        : undefined;
      const value = nativeItem?.serializedValue ?? state.formValues[0] ?? '';
      const nativeChecked = config.primitive === 'Checkbox'
        ? state.selectedKeys.includes('on')
        : selected;
      const disabledItem = config.primitive === 'RadioGroup' && (item?.disabled ?? false);
      return {
        ...common,
        hidden: true,
        disabled: state.disabled || disabledItem,
        attributes: {
          type: nativeChoice
            ? (config.primitive === 'RadioGroup' ? 'radio' : 'checkbox')
            : 'hidden',
          name: state.name,
          value,
          form: state.form,
          checked: nativeChoice ? nativeChecked : undefined,
          required: nativeChoice ? state.required : undefined,
        },
        on: labelledChoice ? {
          // Cancelling the click of a read-only control makes the browser put the earlier choice back.
          click: (event) => {
            if (disabledItem || store.getState().disabled || store.getState().readOnly) event?.preventDefault?.();
          },
          // The browser has already changed the native input for a click on the label text. When a controlled app keeps
          // its value, the next projection of `checked` puts the input back.
          change: (event) => {
            const { checked } = (event?.currentTarget ?? {}) as { checked?: boolean };
            const choice = config.primitive === 'Checkbox' ? 'on' : key;
            if (choice === null || disabledItem || checked === store.getState().selectedKeys.includes(choice)) return;
            if (config.primitive === 'Checkbox') actions.toggle(choice, 'pointer');
            else actions.select(choice, 'pointer');
          },
        } : undefined,
      };
    }
    if (part === 'native') {
      // A native <select> (Select.Native): the platform picker takes part in
      // the form itself, so options carry serialized values and a change maps
      // them back to item keys.
      return {
        ...common,
        data: { ...common.data, state: undefined },
        disabled: state.disabled,
        attributes: {
          name: state.name,
          form: state.form,
          required: state.required,
          // The root's mode decides: a select the controller treats as single
          // must not let the element take several choices.
          multiple: mode === 'multiple',
        },
        aria: { labelledby: ids.ids.label, describedby, invalid: state.invalid, readonly: state.readOnly ? true : undefined },
        on: {
          change: (event) => {
            const target = event?.currentTarget as NativeSelectLike | null | undefined;
            const current = store.getState();
            const writable = !current.readOnly && !current.disabled;
            // A controlled change becomes a request the app may take later:
            // hold the element's option sync while it is published (a
            // framework may sync right then), so handlers further up, such
            // as a form that submits on change, read the user's choice.
            const release = holdUIFnNativeSelectSync(writable && current.controlled ? target : undefined);
            try {
              if (writable) {
                const chosen: UIFnNativeOptionLike[] = target?.options
                  ? Array.from(target.options).filter((option) => option.selected)
                  : event?.value !== undefined ? [{ value: event.value, selected: true }] : [];
                const keys = resolveUIFnNativeOptionKeys(chosen, current as unknown as Readonly<Record<string, unknown>>);
                actions.setValue(mode === 'multiple' ? keys : keys[0] ?? null);
              }
            } finally {
              // Then put the element on the committed selection (also when
              // an app callback threw): after the event while a controlled
              // request waits on the app, otherwise (an uncontrolled commit,
              // read-only, disabled, a refused change) at once.
              release(
                () => syncUIFnNativeSelectOptions(target, store.getState() as unknown as Readonly<Record<string, unknown>>),
                store.getState().pendingSequence !== current.pendingSequence,
              );
            }
          },
        },
      };
    }
    if (part === 'error') return { ...common, role: state.invalid ? 'alert' : undefined, hidden: !state.invalid, aria: { live: 'assertive' } };
    if (part === 'itemDelete') return { ...common, role: 'button', disabled: state.disabled || state.readOnly, attributes: { type: 'button' }, aria: { label: 'Remove' }, on: { click: () => key && actions.toggle(key, 'pointer') } };
    if (part === 'positioner') return { ...common, hidden: !state.open };
    return common;
  };

  const parts = Object.fromEntries(config.anatomy.map((part): [string, UIFnSelectionPart] => [part, {
    name: part,
    getProps(itemOrProps?: string | UIFnPartProps, userProps?: UIFnPartProps) {
      const argument = itemArgument(itemOrProps, userProps);
      const booleanPartKey = config.booleanAlias && (part === config.itemPart || part === 'indicator')
        ? 'on'
        : null;
      const key = argument.key ?? booleanPartKey;
      return mergePartProps(generatedFor(part, key), argument.userProps, {
        component: config.primitive,
        part,
        required: { id: true },
        invariants: part === 'native' ? { attributes: ['multiple'] } : undefined,
      });
    },
  }]));

  return createUIFnController({
    actions,
    parts,
    getState: store.getState,
    subscribe: store.subscribe,
    update(next) {
      // Install a replacement filter first, so a recompute triggered by the same update never runs the old one.
      const filterChanged = 'filter' in next;
      if (filterChanged) filterOverride = { filter: (next as { readonly filter?: UIFnSelectionFilter }).filter };
      if (next.itemAdapter !== undefined) adapter = next.itemAdapter;
      // Each step publishes, and a subscriber can destroy the controller on any of them; the rest of the update then
      // stops, so no later step writes to or reports from a destroyed controller.
      const steps: (() => void)[] = [];
      let valueSettled = false;
      if (next.items !== undefined) steps.push(() => { valueSettled = replaceItems(next.items!, next); });
      if (next.value !== undefined) steps.push(() => { if (!valueSettled) actions.syncValue(next.value!, next.syncSequence); });
      if (next.checked !== undefined) steps.push(() => actions.syncChecked(next.checked!));
      if (next.pressed !== undefined) steps.push(() => actions.syncPressed(next.pressed!));
      if (next.open !== undefined) steps.push(() => actions.syncOpen(next.open!));
      if (next.inputValue !== undefined) steps.push(() => actions.syncInputValue(next.inputValue!, next.syncSequence));
      for (const step of steps) {
        step();
        if (torndown) return;
      }
      if (next.disabled !== undefined) intrinsicDisabled = next.disabled;
      const patchable: Partial<UIFnSelectionState> = {
        ...(next.disabled !== undefined ? { disabled: intrinsicDisabled || fieldsetDisabled } : {}),
        ...(next.readOnly !== undefined ? { readOnly: next.readOnly } : {}),
        ...(next.required !== undefined ? { required: next.required } : {}),
        // A settled value went out with its `nullable`; a second write would undo what a subscriber set in answer.
        ...(next.nullable !== undefined && !valueSettled ? { nullable: next.nullable } : {}),
        ...(next.orientation !== undefined ? { orientation: next.orientation } : {}),
        ...(next.direction !== undefined ? { direction: next.direction } : {}),
        ...(next.locale !== undefined ? { locale: next.locale } : {}),
        ...(next.name !== undefined ? { name: next.name } : {}),
        ...(next.form !== undefined ? { form: next.form } : {}),
        ...(next.placeholder !== undefined ? { placeholder: next.placeholder } : {}),
      };
      // Reading this update's inputs can itself destroy the controller (a getter that disposes its owner).
      if (torndown) return;
      // A new filter or locale can hide the focused option; focus moves to one the list still shows, in the same update.
      const moved = filterChanged || next.locale !== undefined
        ? repairedFocus(store.getQueuedState().inputValue, { ...store.getQueuedState(), ...patchable })
        : {};
      // The app's filter can itself destroy the controller during that repair; it is not called again after that.
      if (torndown) return;
      if (Object.keys(patchable).length > 0 || moved.focusedItem !== undefined) patch({ ...patchable, ...moved });
      else if (filterChanged) {
        // A filter with a new identity but the same result (an inline function re-created on each render) emits nothing.
        // Compare against the queued tail: a subscriber can swap filters while an earlier update is still queued.
        const current = store.getQueuedState();
        const recomputed = materialize(current);
        if (torndown) return;
        if (!equalKeys(recomputed.visibleItems, current.visibleItems)) store.setState(recomputed);
      }
    },
    destroy() {
      torndown = true;
      pendingRadio = undefined;
      clearOpenRequest();
      clearInputSync();
      store.destroy();
    },
  });
}
