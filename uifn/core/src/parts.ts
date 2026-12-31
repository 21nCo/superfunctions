import { createUIFnError } from './errors';

export type UIFnAttributeValue = string | number | boolean | null | undefined;
export type UIFnAriaAttributes = Record<string, UIFnAttributeValue>;
export type UIFnDataAttributes = Record<string, UIFnAttributeValue>;
export type UIFnStyleAttributes = Record<string, string | number | null | undefined>;
export type UIFnSafeAttributes = Record<string, UIFnAttributeValue>;

export interface UIFnSvgPathContent {
  readonly kind: 'svg-path';
  readonly d: string;
}

/**
 * One `<option>` of a native select. `value` is the item's serialized form
 * value; `key` is the item's key (absent on the empty option), which adapters
 * render as `data-uifn-key` so a change maps back to the exact item.
 */
export interface UIFnSelectOptionContent {
  readonly kind: 'option';
  readonly key?: string;
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly selected: boolean;
}

/** An `<optgroup>` holding the options of one item group. */
export interface UIFnSelectOptionGroupContent {
  readonly kind: 'optgroup';
  readonly label: string;
  readonly options: readonly UIFnSelectOptionContent[];
}

/** The options a native select renders when the app gives it no children. */
export interface UIFnSelectOptionsContent {
  readonly kind: 'select-options';
  readonly options: readonly (UIFnSelectOptionContent | UIFnSelectOptionGroupContent)[];
}

export type UIFnDefaultPartContent = string | UIFnSvgPathContent | UIFnSelectOptionsContent;

function contentRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? value as Record<string, unknown>
    : null;
}

/**
 * Resolves semantic content supplied by a primitive when the consumer does not
 * provide children. This belongs to the core part contract so framework
 * adapters only translate the descriptor into their native rendering model.
 */
export function resolveUIFnDefaultPartContent(
  primitive: string,
  part: string,
  state: Readonly<Record<string, unknown>>,
): UIFnDefaultPartContent | undefined {
  if (primitive === 'QRCode' && part === 'image' && typeof state.path === 'string') {
    return Object.freeze({ kind: 'svg-path', d: state.path });
  }
  if (primitive === 'Select' && part === 'native') return selectOptionsContent(state);
  if (primitive !== 'Select' || part !== 'valueText') return undefined;
  const selectedKeys = Array.isArray(state.selectedKeys)
    ? state.selectedKeys.filter((value): value is string => typeof value === 'string')
    : [];
  const items = Array.isArray(state.items) ? state.items : [];
  const labels = selectedKeys.map((key) => {
    const item = items.map(contentRecord).find((candidate) => candidate?.id === key);
    const label = item?.textValue ?? item?.label ?? item?.value;
    return typeof label === 'string' && label.length > 0 ? label : key;
  });
  return labels.length > 0 ? labels.join(', ') : undefined;
}

export interface UIFnPartEvent<TCurrentTarget = unknown> {
  readonly type: string;
  readonly key?: string;
  readonly pointerType?: string;
  readonly button?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  /** AltGr is held. Some browsers report it as Control and Alt as well, for a real Control and Alt press too. */
  readonly altGraph?: boolean;
  readonly relatedTarget?: unknown;
  /** The adapter can identify this blur as an explicit focus departure. */
  readonly focusDeparture?: boolean;
  readonly currentTarget?: TCurrentTarget | null;
  readonly isComposing?: boolean;
  /** The legacy key code; 229 marks a key the IME is handling. */
  readonly keyCode?: number;
  readonly data?: string | null;
  readonly inputType?: string;
  readonly value?: string;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
  readonly propagationStopped?: boolean;
  readonly defaultPrevented?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export type UIFnPartEventHandler<TEvent extends UIFnPartEvent = UIFnPartEvent> = (
  event?: TEvent,
) => void;
export type UIFnPartEventHandlers<TEvent extends UIFnPartEvent = UIFnPartEvent> = Record<
  string,
  UIFnPartEventHandler<TEvent> | undefined
>;

export type UIFnPartRef<TElement = unknown> =
  | ((element: TElement | null) => void)
  | { current: TElement | null }
  | null
  | undefined;

export interface UIFnSemanticPartProps<
  TElement = unknown,
  TEvent extends UIFnPartEvent<TElement> = UIFnPartEvent<TElement>,
> {
  role?: string;
  id?: string;
  tabIndex?: number;
  aria?: UIFnAriaAttributes;
  data?: UIFnDataAttributes;
  attributes?: UIFnSafeAttributes;
  class?: string;
  className?: string;
  style?: UIFnStyleAttributes;
  on?: UIFnPartEventHandlers<TEvent>;
  ref?: UIFnPartRef<TElement>;
  hidden?: boolean;
  disabled?: boolean;
  warnings?: string[];
}

export type UIFnPartProps<
  TElement = unknown,
  TEvent extends UIFnPartEvent<TElement> = UIFnPartEvent<TElement>,
  TNativeProps extends object = object,
> = Omit<TNativeProps, keyof UIFnSemanticPartProps<TElement, TEvent>>
  & UIFnSemanticPartProps<TElement, TEvent>;

export interface UIFnPartController<
  TElement = unknown,
  TProps extends UIFnPartProps<any, any> = UIFnPartProps<TElement>,
> {
  readonly name: string;
  getProps(userProps?: TProps): TProps;
}

export interface UIFnRequiredPartProps {
  role?: boolean;
  id?: boolean;
  tabIndex?: boolean;
  aria?: readonly string[];
  data?: readonly string[];
  attributes?: readonly string[];
}

export interface UIFnPartInvariants extends UIFnRequiredPartProps {
  readonly hidden?: boolean;
  readonly disabled?: boolean;
}

export interface UIFnMergePartPropsOptions {
  readonly component?: string;
  readonly part?: string;
  readonly required?: UIFnRequiredPartProps;
  readonly invariants?: UIFnPartInvariants;
  readonly nonCancelableHandlers?: readonly string[];
}

/**
 * The catalog's kebab-case name of a primitive or part: `QRCode` is `qr-code`,
 * `hiddenInput` is `hidden-input`.
 */
export function toUIFnStylingName(name: string): string {
  return name.replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2-').toLowerCase();
}

/**
 * The data attributes every rendered part carries so an app can style it from
 * any CSS approach: `data-scope` names the primitive and `data-part` the part.
 */
export function createUIFnStylingHooks(primitive: string, part: string): { readonly scope: string; readonly part: string } {
  return { scope: toUIFnStylingName(primitive), part: toUIFnStylingName(part) };
}

const OVERRIDE_WARNING = 'UIFN_PART_INVARIANT_OVERRIDDEN';

function cleanAttributes<T extends Record<string, UIFnAttributeValue>>(
  attributes: T | undefined,
): Record<string, Exclude<UIFnAttributeValue, null | undefined>> {
  return Object.fromEntries(
    Object.entries(attributes ?? {}).filter(([, value]) => value !== null && value !== undefined),
  ) as Record<string, Exclude<UIFnAttributeValue, null | undefined>>;
}

function cleanStyle(style: UIFnStyleAttributes | undefined): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(style ?? {}).filter(([, value]) => value !== null && value !== undefined),
  ) as Record<string, string | number>;
}

function joinClassNames(...values: (string | undefined)[]): string | undefined {
  const tokens = values.flatMap((value) => value?.split(/\s+/).filter(Boolean) ?? []);
  return tokens.length > 0 ? Array.from(new Set(tokens)).join(' ') : undefined;
}

function addWarning(warnings: string[], code: string): void {
  if (!warnings.includes(code)) warnings.push(code);
}

function assignRef<TElement>(ref: UIFnPartRef<TElement>, value: TElement | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref && typeof ref === 'object') ref.current = value;
}

export function composeUIFnRefs<TElement>(
  ...refs: readonly UIFnPartRef<TElement>[]
): (element: TElement | null) => void {
  let previous: TElement | null | symbol = Symbol('unassigned');
  return (element) => {
    if (Object.is(previous, element)) return;
    previous = element;
    refs.forEach((ref) => assignRef(ref, element));
  };
}

function invariantKeys(
  options: UIFnMergePartPropsOptions,
): UIFnPartInvariants {
  const required = options.required ?? {};
  const declared = options.invariants ?? {};
  return {
    role: declared.role ?? required.role,
    id: declared.id ?? required.id,
    tabIndex: declared.tabIndex ?? required.tabIndex,
    hidden: declared.hidden,
    disabled: declared.disabled,
    aria: Array.from(new Set([...(required.aria ?? []), ...(declared.aria ?? [])])),
    data: Array.from(new Set([...(required.data ?? []), ...(declared.data ?? [])])),
    attributes: Array.from(
      new Set([...(required.attributes ?? []), ...(declared.attributes ?? [])]),
    ),
  };
}

function protectScalar<T>(
  generated: T | undefined,
  user: T | undefined,
  invariant: boolean | undefined,
  warnings: string[],
): T | undefined {
  if (!invariant || generated === undefined) return user ?? generated;
  if (user !== undefined && !Object.is(user, generated)) addWarning(warnings, OVERRIDE_WARNING);
  return generated;
}

function mergeAttributeGroup(
  generated: Record<string, UIFnAttributeValue> | undefined,
  user: Record<string, UIFnAttributeValue> | undefined,
  protectedKeys: readonly string[],
  warnings: string[],
): Record<string, Exclude<UIFnAttributeValue, null | undefined>> {
  const generatedClean = cleanAttributes(generated);
  const userClean = cleanAttributes(user);
  const merged = { ...generatedClean, ...userClean };
  for (const key of protectedKeys) {
    if (!(key in generatedClean)) continue;
    if (user && key in user && !Object.is(user[key], generatedClean[key])) {
      addWarning(warnings, OVERRIDE_WARNING);
    }
    merged[key] = generatedClean[key];
  }
  return merged;
}

function mergeHandlers<TEvent extends UIFnPartEvent>(
  generated: UIFnPartEventHandlers<TEvent> | undefined,
  user: UIFnPartEventHandlers<TEvent> | undefined,
  nonCancelableHandlers: readonly string[],
): UIFnPartEventHandlers<TEvent> | undefined {
  const handlerNames = Array.from(new Set([...Object.keys(generated ?? {}), ...Object.keys(user ?? {})]));
  if (handlerNames.length === 0) return undefined;

  return Object.fromEntries(
    handlerNames.map((name) => {
      const generatedHandler = generated?.[name];
      const userHandler = user?.[name];
      if (!generatedHandler || !userHandler) return [name, generatedHandler ?? userHandler];
      return [
        name,
        (event?: TEvent) => {
          userHandler(event);
          if (event?.defaultPrevented && !nonCancelableHandlers.includes(name)) return;
          generatedHandler(event);
        },
      ];
    }),
  );
}

function assertRequired(
  props: UIFnPartProps<any, any>,
  options: UIFnMergePartPropsOptions,
): void {
  const required = options.required;
  if (!required) return;
  const missingRole = required.role && !props.role;
  const missingId = required.id && !props.id;
  const missingTabIndex = required.tabIndex && props.tabIndex === undefined;
  const missingAria = (required.aria ?? []).find((key) => props.aria?.[key] === undefined);
  const missingData = (required.data ?? []).find((key) => props.data?.[key] === undefined);
  const missingAttribute = (required.attributes ?? []).find(
    (key) => props.attributes?.[key] === undefined,
  );
  if (missingRole || missingId || missingTabIndex || missingAria || missingData || missingAttribute) {
    throw createUIFnError({
      code: 'UIFN_REQUIRED_A11Y_PROP_MISSING',
      package: '@uifn/core',
      component: options.component,
      message: 'Generated part props MUST preserve required accessibility metadata.',
      details: {
        part: options.part,
        missingRole,
        missingId,
        missingTabIndex,
        missingAria,
        missingData,
        missingAttribute,
      },
    });
  }
}

export function mergePartProps<
  TElement = unknown,
  TEvent extends UIFnPartEvent<TElement> = UIFnPartEvent<TElement>,
  TProps extends UIFnPartProps<TElement, TEvent> = UIFnPartProps<TElement, TEvent>,
>(
  generated: TProps,
  userProps: TProps = {} as TProps,
  options: UIFnMergePartPropsOptions = {},
): TProps {
  const warnings = [...(generated.warnings ?? []), ...(userProps.warnings ?? [])];
  const invariants = invariantKeys(options);
  const hooks = options.component && options.part ? createUIFnStylingHooks(options.component, options.part) : undefined;
  const merged = {
    ...generated,
    ...userProps,
    role: protectScalar(generated.role, userProps.role, invariants.role, warnings),
    id: protectScalar(generated.id, userProps.id, invariants.id, warnings),
    tabIndex: protectScalar(generated.tabIndex, userProps.tabIndex, invariants.tabIndex, warnings),
    aria: mergeAttributeGroup(generated.aria, userProps.aria, invariants.aria ?? [], warnings),
    data: mergeAttributeGroup({ ...hooks, ...generated.data }, userProps.data, invariants.data ?? [], warnings),
    attributes: mergeAttributeGroup(
      generated.attributes,
      userProps.attributes,
      invariants.attributes ?? [],
      warnings,
    ),
    class: joinClassNames(generated.class, userProps.class),
    className: joinClassNames(generated.className, userProps.className),
    style: { ...cleanStyle(generated.style), ...cleanStyle(userProps.style) },
    on: mergeHandlers(generated.on, userProps.on, options.nonCancelableHandlers ?? []),
    ref:
      generated.ref || userProps.ref
        ? composeUIFnRefs(generated.ref, userProps.ref)
        : undefined,
    hidden: protectScalar(generated.hidden, userProps.hidden, invariants.hidden, warnings),
    disabled: protectScalar(generated.disabled, userProps.disabled, invariants.disabled, warnings),
  } as TProps;

  if (warnings.length > 0) merged.warnings = warnings;
  else delete merged.warnings;
  assertRequired(merged, options);
  return merged;
}

export function createPartController<
  TElement = unknown,
  TProps extends UIFnPartProps<any, any> = UIFnPartProps<TElement>,
>(
  name: string,
  getGeneratedProps: () => TProps,
  options: UIFnMergePartPropsOptions = {},
): UIFnPartController<TElement, TProps> {
  return {
    name,
    getProps(userProps) {
      return mergePartProps<any, any, TProps>(getGeneratedProps(), userProps, {
        ...options,
        part: options.part ?? name,
      });
    },
  };
}

function selectOptionsContent(state: Readonly<Record<string, unknown>>): UIFnSelectOptionsContent {
  const selectedKeys = new Set(Array.isArray(state.selectedKeys)
    ? state.selectedKeys.filter((value): value is string => typeof value === 'string')
    : []);
  const items = (Array.isArray(state.items) ? state.items : [])
    .map(contentRecord)
    .filter((item): item is Record<string, unknown> => item !== null && typeof item.id === 'string');
  const options: Array<UIFnSelectOptionContent | { kind: 'optgroup'; label: string; options: UIFnSelectOptionContent[] }> = [];
  const groups = new Map<string, UIFnSelectOptionContent[]>();
  // A single select leads with an empty option while no listed item is
  // chosen (or while it can be cleared), so the element never picks the first
  // item on its own.
  const itemChosen = items.some((item) => selectedKeys.has(item.id as string));
  if (state.mode !== 'multiple' && (!itemChosen || state.nullable === true)) {
    const placeholder = typeof state.placeholder === 'string' ? state.placeholder : '';
    options.push(Object.freeze({ kind: 'option', value: '', label: placeholder, disabled: false, selected: !itemChosen }));
  }
  for (const item of items) {
    const id = item.id as string;
    const label = [item.label, item.textValue, item.value, id].find((value): value is string => typeof value === 'string' && value.length > 0) ?? id;
    const option: UIFnSelectOptionContent = Object.freeze({
      kind: 'option',
      key: id,
      value: typeof item.serializedValue === 'string' ? item.serializedValue : id,
      label,
      disabled: item.disabled === true,
      selected: selectedKeys.has(id),
    });
    const group = typeof item.group === 'string' && item.group.length > 0 ? item.group : undefined;
    if (!group) {
      options.push(option);
      continue;
    }
    let members = groups.get(group);
    if (!members) {
      members = [];
      groups.set(group, members);
      options.push({ kind: 'optgroup', label: group, options: members });
    }
    members.push(option);
  }
  return Object.freeze({
    kind: 'select-options',
    options: Object.freeze(options.map((entry) => entry.kind === 'optgroup'
      ? Object.freeze({ ...entry, options: Object.freeze([...entry.options]) })
      : entry)),
  });
}

/** The parts of a native `<option>` the selection helpers read and set. */
export interface UIFnNativeOptionLike {
  readonly value: string;
  selected: boolean;
  defaultSelected?: boolean;
  getAttribute?(name: string): string | null;
}

interface UIFnNativeOptionLookup {
  readonly keys: ReadonlySet<string>;
  readonly bySerializedValue: ReadonlyMap<string, string>;
}

function nativeOptionLookup(state: Readonly<Record<string, unknown>>): UIFnNativeOptionLookup {
  const keys = new Set<string>();
  const bySerializedValue = new Map<string, string>();
  for (const entry of Array.isArray(state.items) ? state.items : []) {
    const item = contentRecord(entry);
    if (!item || typeof item.id !== 'string') continue;
    keys.add(item.id);
    const serialized = typeof item.serializedValue === 'string' ? item.serializedValue : item.id;
    if (!bySerializedValue.has(serialized)) bySerializedValue.set(serialized, item.id);
  }
  return { keys, bySerializedValue };
}

function resolveNativeOptionKey(option: UIFnNativeOptionLike, lookup: UIFnNativeOptionLookup): string | undefined {
  const key = option.getAttribute?.('data-uifn-key');
  if (key) return lookup.keys.has(key) ? key : undefined;
  if (option.value === '') return undefined;
  return lookup.bySerializedValue.get(option.value);
}

/**
 * The item keys the given options stand for: an option's `data-uifn-key`
 * (generated options), else the item with its serialized value (options the
 * app renders itself). The empty option stands for no item and is skipped.
 */
export function resolveUIFnNativeOptionKeys(
  options: ReadonlyArray<UIFnNativeOptionLike>,
  state: Readonly<Record<string, unknown>>,
): string[] {
  const lookup = nativeOptionLookup(state);
  return options
    .map((option) => resolveNativeOptionKey(option, lookup))
    .filter((key): key is string => key !== undefined);
}

// The selection each native select first showed: what a form reset returns
// it to, so a later change does not move the reset baseline. Kept on the
// element under a registered symbol (looked up on use, so importing this
// module has no side effects), so every bundle of this module (each entry
// point carries its own copy) shares one baseline per select.
const nativeSelectResetBaseline = (): symbol => Symbol.for('uifn.nativeSelect.resetKeys');

function nativeSelectedFlags(
  options: ReadonlyArray<{ option: UIFnNativeOptionLike; key: string | undefined }>,
  keys: ReadonlySet<string>,
  multiple: boolean,
): { flags: boolean[]; itemChosen: boolean; emptyChosen: boolean } {
  const itemChosen = options.some(({ key }) => key !== undefined && keys.has(key));
  let emptyChosen = false;
  const flags = options.map(({ option, key }) => {
    // Only the first empty option stands for "nothing chosen".
    if (key === undefined && option.value === '' && !multiple && !itemChosen && !emptyChosen) {
      emptyChosen = true;
      return true;
    }
    return key !== undefined && keys.has(key);
  });
  return { flags, itemChosen, emptyChosen };
}

/**
 * Put a native select's options on the selection in `state`: each option's
 * live `selected`, and its `defaultSelected` (what a form reset returns to)
 * on the selection the select first showed. Options are matched to items by
 * key, so items that share or omit a serialized value are told apart; a
 * single select with no listed item chosen shows its empty option, or no
 * option when it has none.
 */
export function syncUIFnNativeSelectOptions(
  element: unknown,
  state: Readonly<Record<string, unknown>>,
): void {
  const select = element as { options?: ArrayLike<UIFnNativeOptionLike>; selectedIndex?: number } | null;
  const list = select?.options;
  if (!select || !list) return;
  // A change still being dispatched keeps the user's choice on the element.
  if ((select as Record<symbol, unknown>)[nativeSelectInChange()]) return;
  const lookup = nativeOptionLookup(state);
  const selectedKeys = new Set(Array.isArray(state.selectedKeys)
    ? state.selectedKeys.filter((value): value is string => typeof value === 'string')
    : []);
  const options = Array.from(list).map((option) => ({ option, key: resolveNativeOptionKey(option, lookup) }));
  const multiple = state.mode === 'multiple';
  const baselineHolder = select as Record<symbol, ReadonlySet<string> | undefined>;
  let resetKeys = baselineHolder[nativeSelectResetBaseline()];
  if (!resetKeys) {
    resetKeys = selectedKeys;
    baselineHolder[nativeSelectResetBaseline()] = resetKeys;
  }
  const live = nativeSelectedFlags(options, selectedKeys, multiple);
  const reset = resetKeys === selectedKeys ? live : nativeSelectedFlags(options, resetKeys, multiple);
  const { itemChosen, emptyChosen } = live;
  // Every reset default first, then every live flag: setting defaultSelected
  // on an option never set through script also selects it (deselecting the
  // others in a single select), so the live selection must be applied last.
  options.forEach(({ option }, index) => {
    if (option.defaultSelected !== undefined) option.defaultSelected = reset.flags[index]!;
  });
  options.forEach(({ option }, index) => {
    option.selected = live.flags[index]!;
  });
  // A single select falls back to its first option when none is selected;
  // with nothing chosen and no empty option, show no option instead.
  if (state.mode !== 'multiple' && !itemChosen && !emptyChosen && select.selectedIndex !== undefined) {
    select.selectedIndex = -1;
  }
}

// Marks a native select whose change event is still being dispatched. A
// registered symbol on the element, so every bundle of this module (each
// entry point carries its own copy) sees the same mark.
// Looked up on use, so importing this module has no side effects.
const nativeSelectInChange = (): symbol => Symbol.for('uifn.nativeSelect.inChange');

/**
 * Hold a native select's option sync while its change event is dispatched,
 * so every sync in between (a framework effect that runs as the controller
 * publishes the request) leaves the user's choice on the element. The
 * returned release ends the hold and runs `sync`: after the event when
 * `afterEvent` is true (handlers further up, such as a form that submits on
 * change, then read the choice), otherwise at once.
 */
export function holdUIFnNativeSelectSync(element: unknown): (sync: () => void, afterEvent: boolean) => void {
  const held = element && typeof element === 'object' ? element as Record<symbol, unknown> : undefined;
  if (held) held[nativeSelectInChange()] = true;
  return (sync, afterEvent) => {
    const finish = (): void => {
      if (held) delete held[nativeSelectInChange()];
      sync();
    };
    if (afterEvent && held) setTimeout(finish, 0);
    else finish();
  };
}

/**
 * Call `onChange` whenever a native select's options change: options added or
 * removed (for example options the app renders later), an option's `value` or
 * `data-uifn-key` edited, or its form reset. While it runs, the `<label>` that
 * names the select (through `aria-labelledby`) points at it with `for`, so
 * clicking or tapping the label focuses the select and opens the picker as it
 * would for a plain labelled `<select>`. Returns a stop function.
 */
export function observeUIFnNativeSelectOptions(element: unknown, onChange: () => void): () => void {
  interface OptionObserver {
    observe(target: unknown, options: { childList: boolean; subtree: boolean; characterData: boolean; attributes: boolean; attributeFilter: string[] }): void;
    disconnect(): void;
  }
  interface ListenerTarget {
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  }
  const Observer = (globalThis as { MutationObserver?: new (callback: () => void) => OptionObserver }).MutationObserver;
  if (!Observer || !element || typeof (element as { nodeType?: unknown }).nodeType !== 'number') return () => {};
  interface LabelLike { tagName?: string; htmlFor?: string; control?: unknown; removeAttribute?(name: string): void }
  const select = element as ListenerTarget & {
    form?: ListenerTarget | null;
    id?: string;
    getAttribute?(name: string): string | null;
    getRootNode?(): { getElementById?(id: string): unknown } | null;
  };
  let active = true;
  // A label the app pointed elsewhere keeps its own `for`.
  let linkedLabel: LabelLike | null = null;
  let linkedId = '';
  const linkLabel = (): void => {
    const id = select.id ?? '';
    const labelIds = (select.getAttribute?.('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const root = select.getRootNode?.();
    const label = active && id ? labelIds
      .map((labelId) => root?.getElementById?.(labelId) as LabelLike | null | undefined)
      .find((candidate): candidate is LabelLike => candidate?.tagName === 'LABEL') ?? null : null;
    if (linkedLabel === label && label?.htmlFor === id) return;
    // Clear only a `for` this set, and only while it still names the select.
    // Removing the attribute (not leaving for="") keeps a wrapping label's
    // implicit association with whatever control it holds next.
    if (linkedLabel && linkedLabel.htmlFor === linkedId) {
      if (linkedLabel.removeAttribute) linkedLabel.removeAttribute('for');
      else linkedLabel.htmlFor = '';
    }
    linkedLabel = null;
    // A label that already labels another control (a nested input) keeps it.
    if (label && label.htmlFor === '' && (label.control == null || label.control === select)) {
      label.htmlFor = id;
      linkedLabel = label;
      linkedId = id;
    }
  };
  const run = (): void => {
    if (active) onChange();
  };
  // The reset event fires on the form before the browser resets the options;
  // apply the selection once that is done. The listener sits on the select's
  // current form (wherever it lives: document, shadow root or a fragment
  // inserted later) and moves whenever the form owner may have changed.
  let form: ListenerTarget | null = null;
  const onReset = (): void => {
    setTimeout(run, 0);
  };
  // After every change, once all handlers have run: an app handler that
  // cancels the change keeps Select from committing it, and the element must
  // go back to the committed selection rather than show the rejected choice.
  const onChangeSettled = (): void => {
    setTimeout(run, 0);
  };
  const bindForm = (): void => {
    linkLabel();
    const next = active ? select.form ?? null : null;
    if (next === form) return;
    form?.removeEventListener('reset', onReset);
    form = next;
    form?.addEventListener('reset', onReset);
  };
  // Run after any other observer of the same mutations (frameworks re-apply
  // their own select value there), so this selection is the one that stays.
  const observer = new Observer(() => queueMicrotask(() => {
    bindForm();
    run();
  }));
  // `id` and `aria-labelledby` keep the label link current, and `form` the
  // reset listener, when any of them changes. Text changes count too: an
  // option without a `value` attribute submits its text.
  observer.observe(element, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['value', 'data-uifn-key', 'id', 'aria-labelledby', 'form'] });
  const rebindEvents = ['change', 'focusin', 'pointerdown'] as const;
  for (const type of rebindEvents) select.addEventListener(type, bindForm);
  select.addEventListener('change', onChangeSettled);
  bindForm();
  // A template-built select joins its tree after this runs.
  queueMicrotask(bindForm);
  return () => {
    active = false;
    observer.disconnect();
    for (const type of rebindEvents) select.removeEventListener(type, bindForm);
    select.removeEventListener('change', onChangeSettled);
    bindForm();
  };
}
