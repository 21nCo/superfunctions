import type { UIFnPartEvent } from '../../parts';

interface UIFnFocusableTarget {
  readonly isConnected?: boolean;
  focus?: () => void;
  matches?: (selector: string) => boolean;
}

interface UIFnFocusableRoot {
  readonly activeElement?: unknown;
  getElementById?: (id: string) => UIFnFocusableTarget | null;
  querySelectorAll?: (selector: string) => ArrayLike<UIFnFocusableItem>;
}

interface UIFnFocusableItem extends UIFnFocusableTarget {
  readonly id?: string;
  getAttribute?: (name: string) => string | null;
}

export interface UIFnItemFocus {
  ownsFocus(): boolean;
  blurredToAnotherElement(event: UIFnPartEvent | undefined): boolean;
  restore(): void;
}

interface UIFnFocusableCurrentTarget {
  ownerDocument?: UIFnFocusableRoot & {
    readonly body?: unknown;
    defaultView?: {
      requestAnimationFrame?: (callback: () => void) => unknown;
    } | null;
  };
  getRootNode?: () => UIFnFocusableRoot;
}

function resolveTarget(
  event: UIFnPartEvent | undefined,
  ids: string | readonly string[],
): UIFnFocusableTarget | null {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const root = currentTarget?.getRootNode?.();
  const ownerDocument = currentTarget?.ownerDocument;
  for (const id of typeof ids === 'string' ? [ids] : ids) {
    const target = root?.getElementById?.(id) ?? ownerDocument?.getElementById?.(id);
    if (target) return target;
  }
  return null;
}

export function getUIFnNativeDisabledItems(event: UIFnPartEvent | undefined) {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const ownerDocument = currentTarget?.ownerDocument;
  const root = currentTarget?.getRootNode?.() ?? ownerDocument;
  const byId = new Map<string | undefined, UIFnFocusableItem[]>();
  for (const item of Array.from(root?.querySelectorAll?.('[data-value]') ?? [])) {
    const entries = byId.get(item.id);
    if (entries) entries.push(item);
    else byId.set(item.id, [item]);
  }
  return (id: string, key: string) => resolveItem(root, ownerDocument, byId.get(id) ?? [], id, key)?.matches?.(':disabled') === true;
}

function resolveItem(root: UIFnFocusableRoot | undefined, ownerDocument: UIFnFocusableRoot | undefined, items: UIFnFocusableItem[], id: string, key: string) {
  return items.find((item) => item.id === id && item.getAttribute?.('data-value') === key)
    ?? root?.getElementById?.(id) ?? ownerDocument?.getElementById?.(id);
}

/**
 * Moves native focus to the item part with this id and key. Ids drop every character but Latin letters and digits, so
 * items can share one; the key each item part carries in `data-value` tells them apart. An app can replace that
 * attribute; the id alone then finds the item.
 */
export function focusUIFnItem(
  event: UIFnPartEvent | undefined,
  id: string,
  key: string,
  afterFocus?: (focus: UIFnItemFocus | undefined) => boolean,
): void {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const ownerDocument = currentTarget?.ownerDocument;
  const root = currentTarget?.getRootNode?.() ?? ownerDocument;
  const findItem = () => resolveItem(root, ownerDocument, Array.from(root?.querySelectorAll?.('[data-value]') ?? []), id, key);
  const item = findItem();
  item?.focus?.();
  if (!afterFocus) return;
  // Headless bindings need no DOM focus repair. In a browser, choose only an item that actually took focus.
  if (!root || !('activeElement' in root)) {
    afterFocus(undefined);
    return;
  }
  if (!item || item !== root.activeElement) return;
  let focusedItem = item;
  const replaced = () => focusedItem.isConnected === false
    && (!ownerDocument?.activeElement || ownerDocument.activeElement === ownerDocument.body);
  const focus = {
    ownsFocus: () => root.activeElement === focusedItem || replaced(),
    blurredToAnotherElement: (event: UIFnPartEvent | undefined) => event?.currentTarget === focusedItem
      && event.relatedTarget != null && event.relatedTarget !== ownerDocument?.body,
    restore() {
      // Use the original root after a replacement, leaving focus alone when an app handler moved it elsewhere.
      if (!replaced()) return;
      const replacement = findItem();
      replacement?.focus?.();
      if (replacement && root.activeElement === replacement) focusedItem = replacement;
    },
  };
  if (afterFocus(focus)) focus.restore();
}

/**
 * Moves native focus after a headless roving-focus action. The implementation
 * only relies on structural event/element capabilities, keeping core safe for
 * SSR and non-DOM adapters while giving browser adapters complete keyboard
 * behavior.
 */
export function focusUIFnPart(
  event: UIFnPartEvent | undefined,
  ids: string | readonly string[],
  options: { readonly deferred?: boolean } = {},
): void {
  const focus = () => resolveTarget(event, ids)?.focus?.();
  if (!options.deferred) {
    focus();
    return;
  }
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const requestAnimationFrame = currentTarget?.ownerDocument?.defaultView?.requestAnimationFrame;
  if (requestAnimationFrame) {
    requestAnimationFrame(focus);
    return;
  }
  Promise.resolve().then(focus);
}
