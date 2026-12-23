import {
  normalizeAriaAttributes,
  normalizeDataAttributes,
  toCssStyleEntries,
  toCssStyleString,
  toUIFnPartEvent,
  type UIFnNativePartEvent,
} from '@uifn/adapter-kit';
import type { UIFnPartProps, UIFnPartRef } from '@uifn/core/parts';

type DomEventHandler = (event: Event) => void;

const RESERVED = new Set([
  'children', 'render', 'value', 'forceMount', 'container', 'environment', 'ref',
]);


function assignRef<TElement>(ref: UIFnPartRef<TElement>, value: TElement | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref && typeof ref === 'object') ref.current = value;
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
  } else if (name === 'value' && 'value' in node) {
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

function declaredNames(style: CSSStyleDeclaration): string[] {
  return Array.from({ length: style.length }, (_, index) => style.item(index));
}

/** The presence, value and priority of each named property in `style`. */
function readDeclarations(style: CSSStyleDeclaration, names: string[]): string {
  const present = new Set(declaredNames(style));
  return JSON.stringify(names.map((name) => (
    [present.has(name), style.getPropertyValue(name), style.getPropertyPriority(name)]
  )));
}

/**
 * The declarations of `text`, or null when CSSOM cannot show whether they still hold. Browsers list a shorthand that
 * uses var() as longhands with empty values. Its text is readable only through the shorthand's own name, and not even
 * there once another declaration overrides one of its longhands. Leaves `parser` changed.
 */
function trackDeclarations(parser: CSSStyleDeclaration, text: string): { names: string[]; expected: string } | null {
  parser.cssText = text;
  // Matches inside values are harmless: only names the parser reports a value for are kept.
  const written = (text.match(/[-\w]+(?=\s*:)/g) ?? []).filter((name) => parser.getPropertyValue(name) !== '');
  const names = [...new Set([...declaredNames(parser), ...written])];
  const expected = readDeclarations(parser, names);
  written.forEach((name) => parser.removeProperty(name));
  const unreadable = declaredNames(parser).some((name) => !name.startsWith('--') && parser.getPropertyValue(name) === '');
  return unreadable ? null : { names, expected };
}

/** The logical or physical side, axis or corner a property names, or null when it names none. */
function flowSide(name: string): { group: string; axis: 'x' | 'y' | 'inline' | 'block' | 'corner' } | null {
  if (/^border-(?:top|bottom)-(?:left|right)-radius$/.test(name)) return { group: 'radius', axis: 'corner' };
  if (/^border-(?:start|end)-(?:start|end)-radius$/.test(name)) return { group: 'radius', axis: 'inline' };
  const match = /^((?:[a-z]+-)*?)(?:(inline|block)(?:-start|-end|(-size))?|(left|right|x)|(top|bottom|y)|(width)|(height))(?=-|$)(.*)$/.exec(name);
  if (!match) return null;
  const [, before = '', logical, logicalSize, left, top, width, height, after = ''] = match;
  return {
    group: `${before === 'inset-' ? '' : before}|${logicalSize || width || height ? 'size' : 'side'}|${after}`,
    axis: logical ? logical as 'inline' | 'block' : left || width ? 'x' : 'y',
  };
}

/**
 * Whether a later declaration on `node` takes over one of `names` (in the order the part wrote them) under its other
 * name: `padding-inline-start` after `padding-left`. Values stay the same then, and only the order decides.
 */
function losesToLaterDeclaration(node: HTMLElement, names: string[]): boolean {
  const sides = declaredNames(node.style).flatMap((name) => {
    const side = flowSide(name);
    return side ? [{ ...side, logical: side.axis === 'inline' || side.axis === 'block', written: names.indexOf(name) }] : [];
  });
  let vertical: boolean | undefined;
  return sides.some((own, index) => own.written >= 0 && sides.slice(index + 1).some((later) => {
    if (own.group !== later.group || own.logical === later.logical || later.written > own.written) return false;
    const [logical, physical] = own.logical ? [own.axis, later.axis] : [later.axis, own.axis];
    if (physical === 'corner') return true;
    vertical ??= /^(?:vertical|sideways)/.test(node.ownerDocument.defaultView?.getComputedStyle(node).writingMode ?? '');
    return (logical === 'inline') === ((physical === 'x') !== vertical);
  }));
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
) {
  return (node: HTMLElement, initial: UIFnPartProps = {}) => {
    let currentRef: UIFnPartRef<unknown> | undefined;
    let appliedAttributes = new Set<string>();
    let appliedStyles = new Set<string>();
    let inlineStyleParser: CSSStyleDeclaration | undefined;
    let inlineStyle: {
      text: string;
      original: string | null;
      applied: string;
      tracked: ReturnType<typeof trackDeclarations>;
    } | undefined;
    let eventCleanups: Array<() => void> = [];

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
      const attributes = toSvelteSpreadProps(next);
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

      if (typeof next.attributes?.style === 'string' && typeof attributes.style === 'string') {
        const parser = inlineStyleParser ??= node.ownerDocument.createElement('span').style;
        // Rewriting the attribute rounds values other code set through CSSOM (a popup's measured
        // position and width), so leave it alone while the string's declarations still hold.
        const tracked = inlineStyle?.text === attributes.style ? inlineStyle.tracked : null;
        if (!tracked || readDeclarations(node.style, tracked.names) !== tracked.expected
          || losesToLaterDeclaration(node, tracked.names)) {
          // Preserve the declaration list. CSSOM may report an empty value for the
          // longhands of a shorthand that uses var(). Track names only for cleanup.
          parser.cssText = attributes.style;
          clearAppliedStyles();
          appliedStyles = new Set(declaredNames(parser).filter((name) => (
            node.style.getPropertyPriority(name) !== 'important' || parser.getPropertyPriority(name) === 'important'
          )));
          // Reading CSSOM's cssText can lose pending longhands from an existing
          // shorthand with var(). Retain the attribute text supplied by the renderer.
          const original = node.getAttribute('style');
          const applied = original === attributes.style ? original : [original, attributes.style].filter(Boolean).join(';');
          if (applied !== original) node.setAttribute('style', applied);
          inlineStyle = {
            text: attributes.style, original, applied, tracked: trackDeclarations(parser, attributes.style),
          };
        }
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

    register(node);
    apply(initial);
    afterCommit();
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
