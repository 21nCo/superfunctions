import type { UIFnPartEvent } from '../../parts';

interface UIFnFocusableTarget {
  focus?: () => void;
}

interface UIFnFocusableRoot {
  getElementById?: (id: string) => UIFnFocusableTarget | null;
  querySelectorAll?: (selector: string) => ArrayLike<UIFnFocusableItem>;
}

interface UIFnFocusableItem extends UIFnFocusableTarget {
  readonly id?: string;
  getAttribute?: (name: string) => string | null;
}

interface UIFnFocusableCurrentTarget {
  ownerDocument?: UIFnFocusableRoot & {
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
 * Moves native focus to the item part with this id and key. Ids drop every character but Latin letters and digits, so
 * items can share one; the key each item part carries in `data-value` tells them apart. An app can replace that
 * attribute; the id alone then finds the item.
 */
export function focusUIFnItem(event: UIFnPartEvent | undefined, id: string, key: string): void {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const root = currentTarget?.getRootNode?.() ?? currentTarget?.ownerDocument;
  const item = Array.from(root?.querySelectorAll?.('[data-value]') ?? [])
    .find((entry) => entry.id === id && entry.getAttribute?.('data-value') === key);
  (item ?? resolveTarget(event, id))?.focus?.();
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
