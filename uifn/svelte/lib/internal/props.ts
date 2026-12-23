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

interface WrittenDeclaration { name: string; value: string; priority: string; longhands: string[] }

/** The valid declarations of `text` as written, so CSSOM can set them again without rounding a value. */
function parseDeclarations(parser: CSSStyleDeclaration, text: string): WrittenDeclaration[] {
  const chunks = [''];
  let depth = 0;
  // Comments, strings, unquoted URLs and escapes are single tokens: a semicolon inside them separates nothing.
  for (const [token] of text.matchAll(/\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|url\(\s*[^\s"')](?:\\[\s\S]|[^)\\])*\)?|\\[\s\S]|[\s\S]/gi)) {
    if (token === ';' && depth === 0) {
      chunks.push('');
      continue;
    }
    if (/^[([{]$/.test(token)) depth += 1;
    else if (/^[)\]}]$/.test(token)) depth = Math.max(0, depth - 1);
    chunks[chunks.length - 1] += token.startsWith('/*') ? ' ' : token;
  }
  return chunks.flatMap((chunk) => {
    parser.cssText = chunk;
    const longhands = declaredNames(parser);
    const colon = chunk.indexOf(':');
    if (colon < 0 || longhands.length === 0) return [];
    const priority = parser.getPropertyPriority(longhands[0] ?? '');
    const value = chunk.slice(colon + 1).trim();
    return [{
      name: chunk.slice(0, colon).trim(),
      // An empty custom property is valid, but setProperty() takes an empty value as a removal.
      value: (priority ? value.replace(/\s*!\s*important$/i, '') : value) || ' ',
      priority,
      longhands,
    }];
  });
}

/**
 * Sets `declarations` again, after everything else on the node, as appending their text would. Going through CSSOM
 * keeps the exact values other code set there; `owned` names the properties the part's earlier text supplied.
 */
function redeclare(style: CSSStyleDeclaration, declarations: WrittenDeclaration[], owned: Set<string>): void {
  declarations.forEach(({ longhands }) => longhands.forEach((name) => {
    if (owned.has(name)) style.removeProperty(name);
  }));
  for (const { name, value, priority, longhands } of declarations) {
    const important = priority ? [] : longhands
      .filter((longhand) => style.getPropertyPriority(longhand) === 'important')
      .map((longhand) => [longhand, style.getPropertyValue(longhand)] as const);
    if (important.length === longhands.length) continue;
    // Setting a property that is still declared may keep its old place in the order.
    longhands.forEach((longhand) => style.removeProperty(longhand));
    style.setProperty(name, value, priority);
    important.forEach(([longhand, kept]) => style.setProperty(longhand, kept, 'important'));
  }
}

/**
 * The declarations to set again on an update. Setting `all` again would also reset what a popup positioner wrote, so
 * while it holds only the declarations it does not reset are returned.
 */
function declarationsToRestore(style: CSSStyleDeclaration, declarations: WrittenDeclaration[]): WrittenDeclaration[] {
  const last = declarations.map(({ name }) => name.toLowerCase()).lastIndexOf('all');
  const reset = declarations[last];
  if (!reset) return declarations;
  const rest = declarations.filter(({ name, priority }, index) => index > last || (priority && !reset.priority)
    || /^(?:--|direction$|unicode-bidi$)/i.test(name));
  const restNames = new Set(rest.flatMap(({ longhands }) => longhands));
  const present = new Set(declaredNames(style));
  const holds = reset.longhands.every((name) => {
    if (restNames.has(name)) return true;
    const value = style.getPropertyValue(name);
    // Another value is a later declaration of that one property; another keyword is another reset.
    return present.has(name) && (value === reset.value.toLowerCase() || !/^(?:initial|inherit|unset|revert.*)$/.test(value));
  });
  return holds ? rest : declarations;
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
      declarations: WrittenDeclaration[];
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
        if (inlineStyle?.text === attributes.style) {
          // Rewriting the attribute rounds values other code set through CSSOM (a popup's measured
          // position and width), so put the string's declarations back through CSSOM instead.
          if (node.getAttribute('style') !== inlineStyle.applied) {
            redeclare(node.style, declarationsToRestore(node.style, inlineStyle.declarations), appliedStyles);
          }
        } else {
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
            text: attributes.style, original, applied, declarations: parseDeclarations(parser, attributes.style),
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
