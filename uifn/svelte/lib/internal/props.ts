import {
  normalizeAriaAttributes,
  normalizeDataAttributes,
  toCssStyleEntries,
  toCssStyleString,
  toUIFnPartEvent,
  type UIFnNativePartEvent,
} from '@uifn/adapter-kit';
import type { UIFnPartProps, UIFnPartRef } from '@uifn/core/parts';
import type { SvelteEarlyEditReader } from './early-edits.js';
import type { SvelteTypedText } from './typed-text.js';

type DomEventHandler = (event: Event) => void;

const RESERVED = new Set([
  'children', 'render', 'value', 'forceMount', 'container', 'environment', 'ref',
]);

const VALUE_IS_ATTRIBUTE = /^(?:checkbox|radio|submit|button|reset|image|file|hidden)$/i;

/** Whether an input of this type is ticked: without a value it sends `on`. */
export function isTicked(type: unknown): boolean {
  return /^(?:checkbox|radio)$/i.test(String(type));
}

function assignRef<TElement>(ref: UIFnPartRef<TElement>, value: TElement | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref && typeof ref === 'object') ref.current = value;
}

/**
 * Whether the field already holds this value, so writing it would only move the caret, drop the undo history or clear
 * a partly typed date or number. A number field typed as `1.0` holds the number 1, but not the text `1`.
 */
function holdsValue(node: HTMLInputElement, value: unknown): boolean {
  if (node.value === String(value)) return true;
  return typeof value === 'number' && node.type === 'number' && node.value !== '' && Number(node.value) === value;
}

/** Whether the control's live value is text. In other inputs the value is the attribute, which would be sent or shown. */
function holdsText(node: HTMLElement, type: unknown = (node as HTMLInputElement).type): boolean {
  return node.localName === 'textarea' || (node.localName === 'input' && !VALUE_IS_ATTRIBUTE.test(String(type)));
}

/** The fields that report '' only when they show nothing; a partly typed date or a space in an email field reports it too. */
const SHOWS_ITS_VALUE = /^(?:text|search|tel|password|textarea)$/;

/** Empties a text field. One that is empty is left alone; a date field that reports '' may show a partly typed date. */
export function emptyTextField(node: HTMLElement, typedText?: SvelteTypedText): void {
  if (!holdsText(node)) return;
  const field = node as HTMLInputElement;
  // The input handler can apply this clear before the action updates. Only a clear on this element proves that an
  // empty getter also means an empty editor for types such as date and number.
  if (field.value === '' && (SHOWS_ITS_VALUE.test(field.type) || typedText?.wasClearedOn(field))) return;
  field.value = '';
  typedText?.noteClearApplied(field);
}

/**
 * Calls the app's input handler, in any spelling the props accept (`oninput`, `on:input`, `on`). The root listens itself,
 * so the handler in its props would not be called.
 */
export function callInputHandler(event: Event, props: Record<string, unknown>): void {
  toSvelteUserPartProps(props).on?.input?.(toUIFnPartEvent('input', event));
}

function setAttribute(node: HTMLElement, name: string, value: unknown): void {
  if (value === null || value === undefined || (value === false && !name.startsWith('aria-'))) {
    node.removeAttribute(name);
    if (['checked', 'disabled', 'required', 'readonly', 'multiple', 'selected'].includes(name)) {
      (node as unknown as Record<string, unknown>)[name === 'readonly' ? 'readOnly' : name] = false;
    }
    return;
  }
  if (['checked', 'disabled', 'required', 'readonly', 'multiple', 'selected'].includes(name)) {
    (node as unknown as Record<string, unknown>)[name === 'readonly' ? 'readOnly' : name] = Boolean(value);
  } else if (name === 'value' && 'value' in node && !holdsValue(node as HTMLInputElement, value)) {
    (node as HTMLInputElement).value = String(value);
  }
  node.setAttribute(name, value === true && !name.startsWith('aria-') ? '' : String(value));
}

function applyStyle(node: HTMLElement, style: UIFnPartProps['style']): string[] {
  const applied: string[] = [];
  toCssStyleEntries(style).forEach(([name, value]) => {
    node.style.setProperty(name, value);
    applied.push(name);
  });
  return applied;
}

function eventNameFromProp(key: string): string | null {
  if (!/^on(?::)?[a-zA-Z]/.test(key)) return null;
  return key.replace(/^on:?/, '').toLowerCase();
}

export function toSvelteUserPartProps(input: Record<string, unknown>): UIFnPartProps {
  const attributes: Record<string, string | number | boolean | null | undefined> = {};
  const aria: Record<string, string | number | boolean | null | undefined> = {};
  const data: Record<string, string | number | boolean | null | undefined> = {};
  const on: NonNullable<UIFnPartProps['on']> = {};
  const result: UIFnPartProps = {};

  for (const [key, value] of Object.entries(input)) {
    if (RESERVED.has(key) || value === undefined) continue;
    const eventName = eventNameFromProp(key);
    if (eventName && typeof value === 'function') {
      on[eventName] = (event) => {
        const native = (event as UIFnNativePartEvent | undefined)?.nativeEvent;
        (value as DomEventHandler)(native ?? event as unknown as Event);
      };
    } else if (key === 'on' && value && typeof value === 'object') {
      Object.assign(on, value);
    } else if (key === 'aria' && value && typeof value === 'object') {
      Object.assign(aria, value);
    } else if (key === 'data' && value && typeof value === 'object') {
      Object.assign(data, value);
    } else if (key.startsWith('aria-')) aria[key.slice(5)] = value as never;
    else if (key.startsWith('data-')) data[key.slice(5)] = value as never;
    else if (key === 'class' || key === 'className') result[key] = String(value);
    else if (key === 'style' && value && typeof value === 'object') result.style = value as UIFnPartProps['style'];
    else if (key === 'style') attributes.style = String(value);
    else if (key === 'role') result.role = String(value);
    else if (key === 'id') result.id = String(value);
    else if (key === 'tabindex' || key === 'tabIndex') result.tabIndex = Number(value);
    else if (key === 'hidden') result.hidden = Boolean(value);
    else if (key === 'disabled') result.disabled = Boolean(value);
    else attributes[key === 'readOnly' ? 'readonly' : key] = value as never;
  }
  if (Object.keys(attributes).length) result.attributes = attributes;
  if (Object.keys(aria).length) result.aria = aria;
  if (Object.keys(data).length) result.data = data;
  if (Object.keys(on).length) result.on = on;
  return result;
}

export function toSvelteSpreadProps(partProps: UIFnPartProps): Record<string, unknown> {
  const generatedStyle = toCssStyleString(partProps.style);
  const inlineStyle = partProps.attributes?.style;
  const result: Record<string, unknown> = {
    ...(partProps.attributes ?? {}),
    role: partProps.role,
    id: partProps.id,
    tabindex: partProps.tabIndex,
    hidden: partProps.hidden,
    disabled: partProps.disabled,
    class: partProps.class ?? partProps.className,
    style: typeof inlineStyle === 'string'
      ? [generatedStyle, inlineStyle].filter(Boolean).join(';')
      : generatedStyle ?? inlineStyle,
    ...normalizeAriaAttributes(partProps.aria),
    ...normalizeDataAttributes(partProps.data),
  };
  for (const key of Object.keys(result)) if (result[key] === undefined) delete result[key];
  return result;
}

/**
 * The props the renderer spreads in the browser. `value` and `checked` stay readable but are not spread: the part
 * action is the only writer of a control's live value. On the server they are spread, because no action runs there.
 */
export function toSvelteElementProps(partProps: UIFnPartProps): Record<string, unknown> {
  const props = toSvelteSpreadProps(partProps);
  if (typeof globalThis.document === 'undefined') return props;
  for (const name of ['value', 'checked']) {
    if (name in props) Object.defineProperty(props, name, { enumerable: false });
  }
  return props;
}

export function applySveltePartProps(
  node: HTMLElement,
  partProps: UIFnPartProps,
  options: { afterEvent?: () => void } = {},
): () => void {
  const attributes = toSvelteSpreadProps(partProps);
  const appliedAttributes = Object.keys(attributes).filter((name) => name !== 'style');
  const appliedStyles = applyStyle(node, partProps.style);
  const cleanups: Array<() => void> = [];
  Object.entries(attributes).forEach(([name, value]) => {
    if (name !== 'style') setAttribute(node, name, value);
  });
  Object.entries(partProps.on ?? {}).forEach(([name, handler]) => {
    if (!handler) return;
    const listener: DomEventHandler = (event) => {
      handler(toUIFnPartEvent(name, event));
      options.afterEvent?.();
    };
    node.addEventListener(name, listener);
    cleanups.push(() => node.removeEventListener(name, listener));
  });
  assignRef(partProps.ref, node);
  return () => {
    cleanups.forEach((cleanup) => cleanup());
    appliedAttributes.forEach((name) => node.removeAttribute(name));
    appliedStyles.forEach((name) => node.style.removeProperty(name));
    assignRef(partProps.ref, null);
  };
}

export function createSveltePartAction(
  register: (node: HTMLElement | null) => void,
  afterCommit: () => void = () => undefined,
  readEarlyEdit?: SvelteEarlyEditReader,
  typedText?: SvelteTypedText,
) {
  return (node: HTMLElement, initial: UIFnPartProps = {}) => {
    let currentRef: UIFnPartRef<unknown> | undefined;
    let appliedAttributes = new Set<string>();
    let appliedStyles = new Set<string>();
    let inlineStyleParser: CSSStyleDeclaration | undefined;
    let inlineStyle: { original: string | null; applied: string } | undefined;
    let eventCleanups: Array<() => void> = [];
    let appliedValue = typedText?.applied;
    let isNew = true;
    let repairedReset: Event | undefined;
    let repair: ReturnType<typeof setTimeout> | undefined;

    // On a real click the page renders between the reset listeners, before the browser resets the fields. What the app
    // did there wins, as it does after form.reset(), so it is put back once the browser is done.
    const repairAfterReset = () => {
      const reset = typedText?.resetEvent;
      if (!reset || reset.eventPhase === Event.NONE || reset === repairedReset) return;
      repairedReset = reset;
      repair = setTimeout(() => {
        // Text typed since then is newer than what the app did, and another reset has its own repair.
        if (typedText?.lastReset !== reset) return;
        if (appliedValue == null) {
          // The reset itself emptied a field without a default.
          if (typedText.isCleared && (node as HTMLInputElement).value !== '') emptyTextField(node);
        } else if (holdsText(node) && !typedText.isOwn(appliedValue) && !holdsValue(node as HTMLInputElement, appliedValue)) {
          (node as HTMLInputElement).value = String(appliedValue);
        }
      });
    };
    const noteReset = (event: Event) => {
      if (event.target === (node as HTMLInputElement).form) typedText?.reset(event);
    };

    const clearAppliedStyles = () => {
      if (inlineStyle && node.getAttribute('style') === inlineStyle.applied) {
        setAttribute(node, 'style', inlineStyle.original);
      } else {
        appliedStyles.forEach((name) => node.style.removeProperty(name));
      }
      inlineStyle = undefined;
      appliedStyles.clear();
    };

    const apply = (next: UIFnPartProps) => {
      const { defaultValue, ...attributes } = toSvelteSpreadProps(next);
      // The renderer sets the default of an input. A textarea's default is its text, and the renderer sets that only once,
      // to the text it shows first.
      const textarea = node.localName === 'textarea' ? node as HTMLTextAreaElement : undefined;
      const nextDefault = String(defaultValue ?? '');
      const { value: nextValue = null } = attributes;
      if (textarea && textarea.defaultValue !== nextDefault) {
        // A reset made the textarea pristine again. Let it follow the new default when it owns the old text.
        const followsResetDefault = typedText?.wasReset && typedText.isOwn(nextValue);
        if (nextValue === null || followsResetDefault) {
          textarea.defaultValue = nextDefault;
        } else {
          const { value, selectionStart, selectionEnd, selectionDirection } = textarea;
          textarea.defaultValue = nextDefault;
          if (textarea.value !== value) {
            textarea.value = value;
            textarea.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
          }
        }
      }
      if (holdsText(node, attributes.type)) {
        const field = node as HTMLInputElement;
        // An untouched field follows its default, which the renderer sets after this. Once the app took the text away it
        // must not, so the write counts even when the field is empty.
        const followsDefault = typedText?.isCleared && !typedText.isEdited(node) && field.value === field.defaultValue
          && (field.value !== '' || nextDefault !== '');
        if (nextValue === null && followsDefault) field.value = '';
        else if (nextValue === null && appliedValue != null) {
          emptyTextField(node, typedText);
        } else if (typedText && (nextValue === null ? isNew : typedText.isOwn(nextValue))) {
          // The field's own text is not its default, so it is no attribute. An element the app swapped in gets it here.
          // Even an empty edit must make the replacement textarea stop following its default.
          const restoresEmptyEdit = isNew && textarea?.defaultValue === '' && typedText.text === '';
          if (typedText.text !== undefined && (restoresEmptyEdit || !holdsValue(field, nextValue ?? typedText.text))) field.value = typedText.text;
          delete attributes.value;
        }
      }
      isNew = false;
      appliedValue = nextValue;
      if (typedText) typedText.applied = nextValue;
      repairAfterReset();
      const nextAttributes = new Set(
        Object.keys(attributes).filter((name) => name !== 'style'),
      );
      for (const name of appliedAttributes) {
        // An input's value attribute is its default, which the renderer has set to the defaultValue.
        if (!nextAttributes.has(name) && !(name === 'value' && defaultValue !== undefined)) setAttribute(node, name, undefined);
      }
      for (const [name, value] of Object.entries(attributes)) {
        if (name !== 'style') setAttribute(node, name, value);
      }
      appliedAttributes = nextAttributes;

      if (typeof next.attributes?.style === 'string' && typeof attributes.style === 'string') {
        // Preserve the declaration list. CSSOM may report an empty value for the
        // longhands of a shorthand that uses var(). Track names only for cleanup.
        const parser = inlineStyleParser ??= node.ownerDocument.createElement('span').style;
        parser.cssText = attributes.style;
        clearAppliedStyles();
        const names = Array.from({ length: parser.length }, (_, index) => parser.item(index));
        appliedStyles = new Set(names.filter((name) => (
          node.style.getPropertyPriority(name) !== 'important' || parser.getPropertyPriority(name) === 'important'
        )));
        // Reading CSSOM's cssText can lose pending longhands from an existing
        // shorthand with var(). Retain the attribute text supplied by the renderer.
        const original = node.getAttribute('style');
        const applied = original === attributes.style ? original : [original, attributes.style].filter(Boolean).join(';');
        if (applied !== original) node.setAttribute('style', applied);
        inlineStyle = { original, applied };
      } else {
        if (inlineStyle) clearAppliedStyles();
        const styleEntries = toCssStyleEntries(next.style);
        const nextStyles = new Set(styleEntries.map(([name]) => name));
        for (const name of appliedStyles) {
          if (!nextStyles.has(name)) node.style.removeProperty(name);
        }
        for (const [name, value] of styleEntries) {
          node.style.setProperty(name, value);
        }
        appliedStyles = nextStyles;
      }

      eventCleanups.forEach((cleanup) => cleanup());
      eventCleanups = [];
      for (const [name, handler] of Object.entries(next.on ?? {})) {
        if (!handler) continue;
        const listener: DomEventHandler = (event) => {
          handler(toUIFnPartEvent(name, event));
          afterCommit();
        };
        node.addEventListener(name, listener);
        eventCleanups.push(() => node.removeEventListener(name, listener));
      }

      if (currentRef !== next.ref) {
        assignRef(currentRef, null);
        currentRef = next.ref;
        assignRef(currentRef, node);
      }
    };

    // Read before anything writes to the node.
    const edit = readEarlyEdit?.(node);
    register(node);
    const root = typedText && node.getRootNode();
    root?.addEventListener('reset', noteReset, true);
    apply(edit ? edit.keep(initial) : initial);
    afterCommit();
    edit?.report();
    return {
      update(next: UIFnPartProps = {}) {
        apply(next);
        afterCommit();
      },
      destroy() {
        clearTimeout(repair);
        root?.removeEventListener('reset', noteReset, true);
        eventCleanups.forEach((cleanup) => cleanup());
        appliedAttributes.forEach((name) => setAttribute(node, name, undefined));
        clearAppliedStyles();
        assignRef(currentRef, null);
        register(null);
      },
    };
  };
}
