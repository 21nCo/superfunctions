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

type DomEventHandler = (event: Event) => void;

const RESERVED = new Set([
  'children', 'render', 'value', 'forceMount', 'container', 'environment', 'ref',
]);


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
 * The props the renderer spreads in the browser. `value`, `checked` and `defaultValue` stay readable but are not
 * spread: the part action is the only writer of a control's live value and of its default. The renderer would set a
 * default that goes away to the text "null". On the server they are spread, because no action runs there.
 */
export function toSvelteElementProps(partProps: UIFnPartProps): Record<string, unknown> {
  const props = toSvelteSpreadProps(partProps);
  if (typeof globalThis.document === 'undefined') return props;
  for (const name of ['value', 'checked', 'defaultValue']) {
    if (name in props) Object.defineProperty(props, name, { enumerable: false });
  }
  // While it hydrates an `<input {...props}>` that an app draws, Svelte takes the default away unless it sees one of the
  // two default props. This one changes nothing on a text field.
  if ('defaultValue' in props && !('defaultChecked' in props)) props.defaultChecked = undefined;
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
) {
  return (node: HTMLElement, initial: UIFnPartProps = {}) => {
    let currentRef: UIFnPartRef<unknown> | undefined;
    let appliedAttributes = new Set<string>();
    let appliedStyles = new Set<string>();
    let inlineStyleParser: CSSStyleDeclaration | undefined;
    let inlineStyle: { original: string | null; applied: string } | undefined;
    let eventCleanups: Array<() => void> = [];
    let appliedValue: unknown;
    let hadDefault = false;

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
      // The app took the value away: the text is no longer its own, so the field starts empty.
      const { value: nextValue = null } = attributes;
      if (appliedValue != null && nextValue === null && ['input', 'textarea'].includes(node.localName)) (node as HTMLInputElement).value = '';
      appliedValue = nextValue;
      const nextAttributes = new Set(
        Object.keys(attributes).filter((name) => name !== 'style'),
      );
      for (const name of appliedAttributes) {
        if (!nextAttributes.has(name)) setAttribute(node, name, undefined);
      }
      for (const [name, value] of Object.entries(attributes)) {
        if (name !== 'style') setAttribute(node, name, value);
      }
      appliedAttributes = nextAttributes;

      // The value attribute of an input is its default, so a value the app gives has just set it. A textarea's default is
      // its text, and the renderer sets that only once, to the text it shows first.
      const hasDefault = defaultValue !== undefined;
      if (node.localName === 'textarea' || (node.localName === 'input' && nextValue === null && (hasDefault || hadDefault))) {
        const field = node as HTMLInputElement | HTMLTextAreaElement;
        const nextDefault = String(defaultValue ?? '');
        if (field.defaultValue !== nextDefault) {
          // An untouched field shows its default. Setting the text it has keeps it, and the caret, where they are.
          if (nextValue !== null && field.value === field.defaultValue) field.value = field.defaultValue;
          field.defaultValue = nextDefault;
        }
      }
      hadDefault = hasDefault;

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
    apply(edit ? edit.keep(initial) : initial);
    afterCommit();
    edit?.report();
    return {
      update(next: UIFnPartProps = {}) {
        apply(next);
        afterCommit();
      },
      destroy() {
        eventCleanups.forEach((cleanup) => cleanup());
        appliedAttributes.forEach((name) => setAttribute(node, name, undefined));
        clearAppliedStyles();
        assignRef(currentRef, null);
        register(null);
      },
    };
  };
}
