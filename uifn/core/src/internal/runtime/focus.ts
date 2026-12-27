import type { UIFnPartEvent } from '../../parts';

interface UIFnFocusableTarget {
  readonly isConnected?: boolean;
  focus?: () => void;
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

/**
 * Moves native focus to the item part with this id and key. An app can give two items the same id; the key each item
 * part carries in `data-value` tells them apart. An app can replace that attribute too; the id alone then finds the item.
 */
export function focusUIFnItem(
  event: UIFnPartEvent | undefined,
  id: string,
  key: string,
  afterFocus?: () => boolean,
): void {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const ownerDocument = currentTarget?.ownerDocument;
  const root = currentTarget?.getRootNode?.() ?? ownerDocument;
  const findItem = () => Array.from(root?.querySelectorAll?.('[data-value]') ?? [])
    .find((entry) => entry.id === id && entry.getAttribute?.('data-value') === key)
    ?? root?.getElementById?.(id)
    ?? ownerDocument?.getElementById?.(id);
  const item = findItem();
  item?.focus?.();
  const tookFocus = item != null && item === root?.activeElement;
  if (!afterFocus?.() || !tookFocus || item.isConnected !== false) return;
  // A controlled selection can synchronously replace the focused node. Use the original root to find its replacement,
  // leaving focus alone when an app handler moved it elsewhere.
  if (!ownerDocument?.activeElement || ownerDocument.activeElement === ownerDocument.body) findItem()?.focus?.();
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
