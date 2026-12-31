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
  readonly key: string;
  owned(): boolean;
  blurred(event: UIFnPartEvent | undefined): void;
  /** Whether the item now has focus, or there is no DOM focus to read. */
  restore(): boolean;
}

interface UIFnFocusableCurrentTarget extends UIFnFocusableTarget {
  ownerDocument?: UIFnFocusableRoot & {
    readonly body?: unknown;
    defaultView?: {
      requestAnimationFrame?: (callback: () => void) => unknown;
    } | null;
  };
  getRootNode?: () => UIFnFocusableRoot;
}

function eventRoots(event: UIFnPartEvent | undefined) {
  const currentTarget = event?.currentTarget as UIFnFocusableCurrentTarget | null | undefined;
  const ownerDocument = currentTarget?.ownerDocument;
  return { ownerDocument, root: currentTarget?.getRootNode?.() ?? ownerDocument };
}

function resolveTarget(
  event: UIFnPartEvent | undefined,
  ids: string | readonly string[],
): UIFnFocusableTarget | undefined {
  const { ownerDocument, root } = eventRoots(event);
  for (const id of typeof ids === 'string' ? [ids] : ids) {
    const target = root?.getElementById?.(id) ?? ownerDocument?.getElementById?.(id);
    if (target) return target;
  }
  return undefined;
}

/** The item parts around an event's own part. */
export function getUIFnItemTargets(event: UIFnPartEvent | undefined) {
  const { ownerDocument, root } = eventRoots(event);
  const query = (selector: string) => Array.from(root?.querySelectorAll?.(selector) ?? []);
  /**
   * Ids drop every character but Latin letters and digits, so items can share one; the key each item part carries in
   * `data-value` tells them apart. An app can replace that attribute; the id alone then finds the item.
   */
  const find = (id: string, key: string): UIFnFocusableTarget | undefined =>
    query('[data-value]').find((item) => item.id === id && item.getAttribute?.('data-value') === key)
      ?? root?.getElementById?.(id) ?? ownerDocument?.getElementById?.(id) ?? undefined;
  const track = (id: string, key: string, item: UIFnFocusableTarget | undefined): UIFnItemFocus => {
    const taken = () => root?.activeElement === undefined || root.activeElement === item;
    const onBody = () => !ownerDocument?.activeElement || ownerDocument.activeElement === ownerDocument.body;
    // With no DOM focus to read, the headless request still owns its logical focus.
    const owned = () => taken() || (item?.isConnected === false && onBody());
    return {
      key,
      owned,
      blurred(event) {
        // Removing the item can fire blur before the node disconnects. Check after the DOM update to distinguish that
        // from an ordinary blur that leaves the original item in the group.
        if (event?.focusDeparture || event?.relatedTarget || item?.isConnected === false) item = undefined;
        else queueMicrotask(() => { if (!owned()) item = undefined; });
      },
      restore() {
        if (item?.isConnected === false) {
          // A missing replacement ends ownership when this render finishes.
          item = onBody() ? find(id, key) : undefined;
          item?.focus?.();
        }
        return taken();
      },
    };
  };
  return {
    /** The ids of natively disabled controls are read once, so a list without any looks up no item. */
    nativeDisabled(): (id: string, key: string) => boolean {
      const disabled = query(':disabled');
      return (id, key) => disabled.some((item) => item.id === id) && find(id, key)?.matches?.(':disabled') === true;
    },
    track(id: string, key: string): UIFnItemFocus {
      return track(id, key, event?.currentTarget as UIFnFocusableCurrentTarget | undefined);
    },
    /** Moves native focus to the item part with this id and key. */
    focus(id: string, key: string): UIFnItemFocus {
      const item = find(id, key);
      item?.focus?.();
      return track(id, key, item);
    },
  };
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
